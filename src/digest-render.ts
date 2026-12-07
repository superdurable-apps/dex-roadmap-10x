// The weekly digest, the weekly agenda with the three signals, and the monthly
// reminder, as plain functions of the item summaries the schedule holds.
import { plain, type Decision, type ItemSummary } from "./roadmap-types.ts";

const DAY_MS = 86_400_000;
/** Gate decisions: what ends an item's wait at the gate. */
const GATE_ACTIONS = new Set(["approve", "not-now", "kill"]);
/** What the digest lists as the decisions since the last digest. */
const DIGEST_ACTIONS = new Set(["approve", "change-scope", "not-now", "kill", "veto", "confirmed", "keep", "extend", "revisit", "skip-deep-research"]);

/** A board field whose value differs from what Dex holds: someone edited it by hand. */
export interface BoardDifference {
  readonly issueNumber: number;
  readonly field: string;
  readonly board: string;
  readonly dex: string;
}

function link(item: ItemSummary): string {
  return item.issueUrl ? `<${item.issueUrl}|#${item.issueNumber}>` : `#${item.issueNumber}`;
}

function who(decision: Decision): string {
  return decision.who === "engine" ? "the engine" : decision.who === "github" ? "GitHub" : `<@${decision.who}>`;
}

function days(fromIso: string, now: Date): number {
  return Math.floor((now.getTime() - Date.parse(fromIso)) / DAY_MS);
}

function section(title: string, lines: readonly string[]): string[] {
  return lines.length === 0 ? [] : [`*${title}*`, ...lines, ""];
}

/** The weekly digest (Mondays): what changed since the last digest and what needs a decider. */
export function renderDailyDigest(input: {
  readonly date: string;
  readonly now: Date;
  readonly since: string;
  readonly items: readonly ItemSummary[];
  readonly boardDifferences: readonly BoardDifference[];
  readonly boardChecked: boolean;
  /** Why the board could not be read for this digest. */
  readonly boardError?: string;
}): string {
  const { now, since, items } = input;
  const sinceMs = Date.parse(since);
  const byNumber = [...items].sort((left, right) => left.issueNumber - right.issueNumber);
  const isNew = (item: ItemSummary) => item.decisions.some((decision) => decision.action === "intake" && Date.parse(decision.at) > sinceMs);
  const newItems = byNumber.filter(isNew).map((item) => `• ${link(item)} ${plain(item.title)} (${item.stage})`);
  const signals = byNumber.flatMap((item) =>
    item.decisions
      .filter((decision) => decision.action === "research-requested" && Date.parse(decision.at) > sinceMs)
      .map(() => `• ${link(item)} ${plain(item.title)}: research requested`),
  );
  const stuck = byNumber
    .filter((item) => item.stage === "Decide" && now.getTime() - Date.parse(item.stageSince) > 3 * DAY_MS)
    .map((item) => `• ${link(item)} ${plain(item.title)}: at the gate for ${days(item.stageSince, now)} days`);
  const today = input.date;
  const inAWeek = new Date(Date.parse(`${today}T00:00:00Z`) + 7 * DAY_MS).toISOString().slice(0, 10);
  const killDates = byNumber
    .filter((item) => item.stage === "Learn" && item.killDate !== undefined && item.killDate >= today && item.killDate <= inAWeek)
    .map((item) => `• ${link(item)} ${plain(item.title)}: kill date ${item.killDate}. Keep metric: ${plain(item.keepMetric ?? "not set")}`);
  const decided = byNumber.flatMap((item) =>
    item.decisions
      .filter((decision) => DIGEST_ACTIONS.has(decision.action) && Date.parse(decision.at) > sinceMs)
      .map((decision) =>
        decision.action === "kill" && decision.who === "engine"
          ? `• ${link(item)} ${plain(item.title)}: *killed by default*, no review decision within 7 days`
          : `• ${link(item)} ${plain(item.title)}: ${decision.action} by ${who(decision)}`,
      ),
  );
  const edited = input.boardDifferences.map(
    (difference) => `• #${difference.issueNumber} ${difference.field}: the board shows "${plain(difference.board)}", Dex holds "${plain(difference.dex)}"; the next change overwrites the board`,
  );
  const boardProblems = byNumber.flatMap((item) =>
    item.decisions
      .filter((decision) => decision.action === "board" && Date.parse(decision.at) > sinceMs)
      .map((decision) => `• ${link(item)} ${plain(item.title)}: ${plain(decision.note)}`),
  );
  const body = [
    ...section("New items and signals", [...newItems, ...signals]),
    ...section("Waiting at the gate for more than 3 days", stuck),
    ...section("Kill dates within 7 days", killDates),
    ...section("Decisions since the last digest", decided),
    ...section("Board fields edited by hand", edited),
    ...section("Board sync problems", boardProblems),
  ];
  const active = items.filter((item) => item.stage !== "Killed" && item.stage !== "Scale").length;
  return [
    `*Roadmap weekly digest, ${input.date}* (${active} active ${active === 1 ? "item" : "items"})`,
    "",
    ...(body.length > 0 ? body : ["Nothing new and nothing waiting.", ""]),
    ...(input.boardError ? [`_The board was not compared: ${plain(input.boardError)}._`] : input.boardChecked ? [] : ["_The board is not compared: project sync is off._"]),
  ]
    .join("\n")
    .trim();
}

/** The three signals of design section 7, computed from the decision logs. */
export interface Signals {
  /** Median days from the research result to the gate decision over the last 30 days; null without data. */
  readonly evidenceToDecisionDays: number | null;
  readonly evidenceToDecisionCount: number;
  /** Share of the items whose review ended in kill (or should have) killed within 7 days of the kill date; null without data. */
  readonly killedOnTimeShare: number | null;
  readonly killedOnTimeCount: number;
  readonly killedOnTimeOf: number;
}

export function computeSignals(items: readonly ItemSummary[], now: Date): Signals {
  const windowStart = now.getTime() - 30 * DAY_MS;
  const durations: number[] = [];
  for (const item of items) {
    let evidenceAt: number | undefined;
    for (const decision of item.decisions) {
      const at = Date.parse(decision.at);
      if (decision.action === "research-result" || decision.action === "skip-deep-research") {
        evidenceAt = at;
      } else if (GATE_ACTIONS.has(decision.action) && decision.who !== "engine" && evidenceAt !== undefined) {
        if (at >= windowStart) {
          durations.push((at - evidenceAt) / DAY_MS);
        }
        evidenceAt = undefined;
      }
    }
  }
  let due = 0;
  let onTime = 0;
  for (const item of items) {
    const reviewStart = item.decisions.findLastIndex((decision) => decision.action === "review-started");
    if (reviewStart < 0 || item.killDate === undefined) {
      continue;
    }
    const after = item.decisions.slice(reviewStart + 1);
    if (after.some((decision) => decision.action === "keep" || decision.action === "extend")) {
      continue;
    }
    const deadline = Date.parse(`${item.killDate}T00:00:00Z`) + 8 * DAY_MS;
    const kill = after.find((decision) => decision.action === "kill");
    if (kill !== undefined) {
      due++;
      if (Date.parse(kill.at) <= deadline) {
        onTime++;
      }
    } else if (now.getTime() > deadline) {
      // Still not killed a week after its kill date: it should have been.
      due++;
    }
  }
  return {
    evidenceToDecisionDays: median(durations),
    evidenceToDecisionCount: durations.length,
    killedOnTimeShare: due === 0 ? null : onTime / due,
    killedOnTimeCount: onTime,
    killedOnTimeOf: due,
  };
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) {
    return null;
  }
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

export function renderSignals(signals: Signals): string[] {
  const evidence =
    signals.evidenceToDecisionDays === null
      ? "no gate decisions in the last 30 days"
      : `${signals.evidenceToDecisionDays.toFixed(1)} days median (${signals.evidenceToDecisionCount} ${signals.evidenceToDecisionCount === 1 ? "decision" : "decisions"}, last 30 days)`;
  const killed =
    signals.killedOnTimeShare === null
      ? "no reviews that ended in kill yet"
      : `${Math.round(signals.killedOnTimeShare * 100)}% (${signals.killedOnTimeCount} of ${signals.killedOnTimeOf} killed within 7 days of the kill date)`;
  return [`• *Evidence to decision:* ${evidence}`, `• *Killed on time:* ${killed}`, "• *Revert rate:* not measured yet (needs the github connector to list PRs and reverts)"];
}

/** The weekly agenda for the 30-minute meeting: every item at the gate or in review, then the signals. */
export function renderWeeklyAgenda(date: string, items: readonly ItemSummary[], now: Date): string {
  const sorted = [...items].sort((left, right) => left.issueNumber - right.issueNumber);
  const atGate = sorted.filter((item) => item.stage === "Decide").map((item) => `• ${link(item)} ${plain(item.title)}${item.phase === "veto" ? " (in the veto window)" : ""}: ${item.verdict ? plain(item.verdict).slice(0, 160) : "no research verdict"}`);
  const inReview = sorted.filter((item) => item.stage === "Review").map((item) => `• ${link(item)} ${plain(item.title)}: keep metric ${plain(item.keepMetric ?? "not set")}`);
  const active = sorted.filter((item) => ["Learn", "Validate", "Idea"].includes(item.stage)).map((item) => `• ${link(item)} ${plain(item.title)} (${item.stage}${item.health ? `, ${item.health}` : ", health not set"})`);
  return [
    `*Weekly roadmap agenda, ${date}* (30 minutes)`,
    "",
    ...section("Clear the gate", atGate.length > 0 ? atGate : ["• Nothing at the gate."]),
    ...section("Review due evidence", inReview.length > 0 ? inReview : ["• Nothing in review."]),
    ...section("Set Health on every active item", active.length > 0 ? active : ["• No active items."]),
    "*Three signals*",
    ...renderSignals(computeSignals(items, now)),
  ].join("\n");
}

/** The monthly reminder, on the first Monday. */
export function renderMonthlyReminder(date: string): string {
  return [
    `*Monthly roadmap check, ${date}*`,
    "• Rerun `IMPOSSIBLE.md` against current models: many impossible tasks were only underspecified.",
    "• Review `NOT-DOING.md`: is every line still true?",
    "The rerun itself is a research task for the research worker (not automated yet).",
  ].join("\n");
}
