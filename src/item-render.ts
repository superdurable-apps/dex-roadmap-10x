// What the item's Flow writes to Slack and GitHub, as plain functions of its state.
import type { BriefProposal } from "./brief-contract.ts";
import { plain, type Decision, type GateFields, type ItemState } from "./roadmap-types.ts";
import type { RoadmapLanguage } from "./settings.ts";
import { TEXTS } from "./texts.ts";

const FIELD_LABELS: readonly [keyof GateFields, string][] = [
  ["appetite", "Appetite"],
  ["mvp", "MVP"],
  ["keepMetric", "Keep metric"],
  ["killDate", "Kill date"],
  ["scaleCondition", "Scale condition"],
  ["horizon", "Horizon"],
  ["health", "Health"],
  ["buildRepository", "Build repo"],
];

/** The gate fields as Slack lines; a missing field says so. */
export function fieldLines(state: GateFields, only?: readonly (keyof GateFields)[]): string {
  return FIELD_LABELS.filter(([key]) => only === undefined || only.includes(key))
    .map(([key, label]) => `• *${label}:* ${state[key] ? plain(String(state[key])) : "_not set_"}`)
    .join("\n");
}

function link(state: ItemState): string {
  return state.issueUrl ? `<${state.issueUrl}|#${state.issueNumber}>` : `#${state.issueNumber}`;
}

export function mention(userId: string): string {
  return userId === "engine" ? "the engine" : `<@${userId}>`;
}

export function rootText(state: ItemState): string {
  return [
    `*${link(state)} ${plain(state.title)}* is a new bet (Idea).`,
    "This thread is its record: the quick scan, the research, the gate and every decision land here.",
    "Reply `research` to validate it, `kill` to drop it, or `help` for every command.",
  ].join("\n");
}

export function scanText(state: ItemState, finished: boolean): string {
  const summary = finished ? state.quickScan ?? "" : "The quick scan did not finish in time; deep research starts without it.";
  return [`*Quick scan* of ${link(state)}`, summary.slice(0, 2_400), "", "Deep research is queued on the research worker. Reply `skip` to go straight to the gate."].join("\n");
}

export function gateText(state: ItemState, deciders: readonly string[], language: RoadmapLanguage): string {
  const research =
    state.researchOutcome === "unknown"
      ? "*Research: outcome unknown.* The research worker stopped without a result; it was not run again. Check the research PRs before deciding."
      : state.verdict
        ? `*Verdict:* ${plain(state.verdict).slice(0, 1_200)}${state.researchUrl ? `\n*Report:* <${state.researchUrl}|research>` : ""}${state.researchPrUrl ? ` · <${state.researchPrUrl}|PR>` : ""}`
        : "*Research:* skipped; the quick scan is in the item's thread.";
  return [
    `*Decision gate:* ${link(state)} ${plain(state.title)}`,
    ...(state.researchSummary ? [`${TEXTS[language].summaryLabel}\n${plain(state.researchSummary)}`] : []),
    research,
    fieldLines(state),
    "",
    `${deciders.map(mention).join(" ")}: any of you decides; any other decider can veto within 24 hours. Decide by replying in this thread with \`approve\`, \`change scope\`, \`not now\` or \`kill\`; add why after a dash, such as \`change scope - Reddit first\`, and it is posted on the issue as typed. Edit a field by replying, such as \`kill date: 2027-02-15\`. Approve needs a keep metric and a kill date.`,
  ].join("\n");
}

export function vetoText(state: ItemState, action: string, by: string, until: string, deciders: readonly string[]): string {
  const others = deciders.filter((id) => id !== by);
  return [
    `${mention(by)} chose *${action}* for ${link(state)} ${plain(state.title)}.`,
    `${others.map(mention).join(" ") || "Nobody else"} can reply \`veto\` until ${until}; after that it stands.`,
  ].join("\n");
}

/** Whether a thread reply asks what can be typed. */
export function isHelpRequest(text: string): boolean {
  const words = text.replace(/<@[A-Z0-9]+>/g, " ").trim().toLowerCase();
  return words === "?" || /^(help|commands)[.!?]*$/.test(words);
}

/** What a decider can reply in this item's thread now, by stage. */
export function helpText(state: ItemState): string {
  const now: Record<string, string> = {
    idea: "`research` starts validation (quick scan, then deep research). `kill` drops the idea.",
    "quick-scan": "Validation is running. The gate posts when research is done.",
    "deep-research": "`skip` stops deep research and goes straight to the gate.",
    decide: "`approve`, `change scope`, `not now` or `kill`. Approve needs a keep metric and a kill date.",
    veto: "Any other decider can reply `veto` within 24 hours of the decision.",
    learn: "Add what you measure with `evidence: ...`. Move the kill date with `kill date: YYYY-MM-DD`.",
    review: "`keep`, `extend` (set a new `kill date:` first) or `kill`.",
    later: "`revisit` brings it back to the gate. `kill` drops it.",
  };
  return [
    `*${link(state)} ${plain(state.title)}* is at *${state.stage}*.`,
    `*Now:* ${now[state.phase] ?? "The item is closed."}`,
    "*Why:* put context after any command and a dash or a line break, such as `kill - no one asked twice`; the command applies and the context is posted on the issue (the board card) as typed. `field: value` lines in it edit the fields too.",
    "*Brief:* `notes: <paste>` adds discussion and proposes a new brief; `confirm` adopts it; `brief` shows the current one.",
    "*Any time:* edit a field with one line per field: `appetite: 2 weeks`, `mvp: ...`, `keep metric: ...`, `kill date: 2027-02-15`, `scale condition: ...`, `horizon: Now`, `health: At risk`, `build repo: owner/name`, `evidence: ...`.",
    "*New item:* post `idea: <title>` at the top of #roadmap; lines after the first become the issue body.",
  ].join("\n");
}

export function reviewText(state: ItemState): string {
  const evidence = state.evidence.length > 0 ? state.evidence.map((line) => `• ${plain(line)}`).join("\n") : "_No evidence yet. Reply in this thread with `evidence: ...`._";
  return [
    `*Evidence review:* ${link(state)} ${plain(state.title)} reached its kill date (${state.killDate ?? "?"}).`,
    `*Keep metric:* ${state.keepMetric ? plain(state.keepMetric) : "_not set_"}`,
    "*What we measured:*",
    evidence,
    "",
    "*Default is kill.* Reply `keep`, `extend` (reply `kill date: YYYY-MM-DD` with the new date first) or `kill`. With no decision in 7 days the item is killed.",
  ].join("\n");
}

export function laterText(state: ItemState): string {
  return `${link(state)} ${plain(state.title)} is parked (Later). Reply \`revisit\` to bring it back to the gate, or \`kill\` to drop it.`;
}

/** The line Killed adds to NOT-DOING.md. */
export function notDoingLine(state: ItemState, date: string, reachedStage: string, why: string): string {
  return `| ${date} | ${plain(state.title).replace(/\|/g, "/")} | ${reachedStage} | ${plain(why).replace(/\|/g, "/").replace(/\n/g, " ")} |`;
}

export function decisionComment(decision: Decision, state: ItemState): string {
  const who = decision.who === "engine" ? "the roadmap engine" : `Slack user ${decision.who}`;
  return [`**Roadmap decision: ${decision.action}** (${decision.at.slice(0, 10)}, by ${who})`, decision.note ? `\n${decision.note}` : "", "", markdownFields(state)].join("\n");
}

export function markdownFields(state: GateFields): string {
  return FIELD_LABELS.map(([key, label]) => `- ${label}: ${state[key] ? String(state[key]) : "not set"}`).join("\n");
}

export function killedComment(state: ItemState, line: string): string {
  return [
    "**Killed.** Killing on time is a success.",
    "",
    "Add this line to `NOT-DOING.md` (the released github connector cannot open a pull request yet, so the engine records it here):",
    "",
    "```",
    line,
    "```",
    "",
    markdownFields(state),
  ].join("\n");
}

export function buildIssueBody(state: ItemState): string {
  return [
    `Build for learning for the roadmap bet ${state.issueUrl || `#${state.issueNumber}`}: prototypes first, marked experimental, small blast radius.`,
    "",
    markdownFields(state),
  ].join("\n");
}

/**
 * The issue comment that keeps a command's context: the decider's words after
 * the command, as typed in Slack (Slack's &amp;, &lt; and &gt; escapes undone),
 * quoted line by line so nothing in them is changed.
 */
export function contextComment(command: string, who: string, at: string, text: string): string {
  const typed = text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").slice(0, 60_000);
  return [`**Roadmap \`${command}\`: context** (${at.slice(0, 10)}, by Slack user ${who}, verbatim from the Slack thread)`, "", ...typed.split("\n").map((line) => `> ${line}`)].join("\n");
}

const PROPOSAL_FIELDS: readonly [keyof BriefProposal["proposed"], string][] = [
  ["mvp", "MVP"],
  ["appetite", "Appetite"],
  ["keepMetric", "Keep metric"],
  ["killDate", "Kill date"],
  ["scaleCondition", "Scale condition"],
];

/** The thread message of a proposed brief: summary, changes, the fields confirm would write, and how to answer. */
export function proposalText(state: ItemState, proposal: BriefProposal & { readonly version: number }, another: boolean, language: RoadmapLanguage): string {
  const texts = TEXTS[language];
  const fields = PROPOSAL_FIELDS.filter(([key]) => proposal.proposed[key] && proposal.proposed[key] !== state[key]).map(
    ([key, label]) => `• *${label}:* ${plain(String(proposal.proposed[key])).slice(0, 400)}`,
  );
  return [
    `${texts.proposalHeading(proposal.version)} · ${link(state)} ${plain(state.title)}`,
    plain(proposal.summary).slice(0, 1_500),
    ...(proposal.changes.length > 0 ? ["", texts.changesLabel, ...proposal.changes.slice(0, 10).map((line) => `• ${plain(line).slice(0, 300)}`)] : []),
    ...(fields.length > 0 ? ["", texts.confirmFieldsLabel, ...fields] : []),
    ...(proposal.draftUrl ? ["", texts.fullText(proposal.draftUrl, texts.draftLabel)] : []),
    "",
    another ? texts.anotherProposalComing : texts.howToAnswer,
  ].join("\n");
}

/** The reply to `brief`: the brief in force, a waiting proposal, or how to start one. */
export function briefStatusText(
  state: ItemState,
  brief: { readonly current?: { readonly version: number; readonly summary: string; readonly url?: string }; readonly proposal?: { readonly version: number }; readonly running?: { readonly version: number; readonly mode: string } },
  language: RoadmapLanguage,
): string {
  const texts = TEXTS[language];
  const lines: string[] = [];
  if (brief.current) {
    lines.push(`*Brief v${brief.current.version}* · ${link(state)} ${plain(state.title)}`, plain(brief.current.summary).slice(0, 1_500));
    if (brief.current.url) {
      lines.push(texts.fullText(brief.current.url, "briefs"));
    }
  } else {
    lines.push(texts.noBrief(link(state)));
  }
  lines.push("", texts.currentFieldsLabel, fieldLines(state, ["mvp", "appetite", "keepMetric", "killDate"]));
  if (brief.proposal) {
    lines.push("", texts.proposalWaiting(brief.proposal.version));
  }
  if (brief.running?.mode === "propose") {
    lines.push("", texts.proposalRunning(brief.running.version));
  }
  return lines.join("\n");
}
