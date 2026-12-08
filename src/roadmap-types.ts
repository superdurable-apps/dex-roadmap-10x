// The roadmap item's record and the pure rules over it: field edits typed in
// Slack, button values, and the summary the schedule keeps for digests.

/** The README's stages, as the board's Stage field shows them. */
export const STAGES = ["Idea", "Validate", "Decide", "Learn", "Review", "Scale", "Later", "Killed"] as const;
export type Stage = (typeof STAGES)[number];

export const HORIZONS = ["Now", "Next", "Later"] as const;
export type Horizon = (typeof HORIZONS)[number];
export const HEALTHS = ["On track", "At risk", "Off track"] as const;
export type Health = (typeof HEALTHS)[number];

/**
 * Where the item's Flow is: which Step waits, so an RPC accepts only the
 * clicks and messages that Step can use.
 */
export type Phase = "idea" | "quick-scan" | "deep-research" | "decide" | "veto" | "learn" | "review" | "later" | "scale" | "killed";

/** One entry of the append-only decisions log. */
export interface Decision {
  /** RFC 3339. */
  readonly at: string;
  /** A Slack user ID, or "engine" for what a Timer decided. */
  readonly who: string;
  readonly action: DecisionAction;
  readonly note: string;
}

export type DecisionAction =
  | "intake"
  | "research-requested"
  | "quick-scan"
  | "skip-deep-research"
  | "research-result"
  | "approve"
  | "change-scope"
  | "not-now"
  | "kill"
  | "veto"
  | "confirmed"
  | "edit"
  | "evidence"
  | "review-started"
  | "keep"
  | "extend"
  | "revisit"
  /** A board write the Roadmap project refused, or a paused board sync: the digest lists it. */
  | "board"
  /** Raw discussion a decider pasted with notes:. */
  | "notes"
  /** A brief version adopted with confirm. */
  | "brief"
  /** The words a decider wrote after a command (`change scope - ...`), as typed. */
  | "context";

/** The gate fields a decider decides and the Flow writes to the board. */
export interface GateFields {
  readonly appetite?: string;
  readonly mvp?: string;
  readonly keepMetric?: string;
  /** YYYY-MM-DD. */
  readonly killDate?: string;
  readonly scaleCondition?: string;
  readonly horizon?: Horizon;
  readonly health?: Health;
  /** The repository that owns the build work, owner/name; Learn files the build issue there. */
  readonly buildRepository?: string;
}

/** The item's record: design section 4's Attributes, kept together so one lock covers a decision. */
export interface ItemState extends GateFields {
  readonly issueNumber: number;
  readonly title: string;
  readonly issueUrl: string;
  readonly stage: Stage;
  readonly phase: Phase;
  /** The issue's labels as the schedule last saw them. */
  readonly labels: readonly string[];
  readonly researchUrl?: string;
  readonly researchPrUrl?: string;
  readonly verdict?: string;
  /** The research's short summary (in the item's language), shown first at the gate. */
  readonly researchSummary?: string;
  /** The language of the item's messages, from its idea's title at Intake (texts.ts itemLanguage); absent on items started before it was stored. */
  readonly language?: "en" | "zh";
  /** "unknown" when the research worker stopped without a result. */
  readonly researchOutcome?: "done" | "unknown";
  readonly quickScan?: string;
  /** When the item entered its stage, RFC 3339. */
  readonly stageSince: string;
  /** The gate round: every gate message carries it, so a click on an older gate never decides. */
  readonly round: number;
  /** The pending decision of the veto window. */
  readonly pending?: { readonly action: "approve" | "not-now" | "kill"; readonly by: string; readonly at: string };
  /** Change scope was clicked: the next field edit posts the gate again. */
  readonly awaitingScope?: boolean;
  /** Absolute deadlines of the waiting Steps, RFC 3339, so a Step that waits again never restarts its Timer. */
  readonly deadlines: {
    readonly decideReminder?: string;
    readonly researchReminder?: string;
    readonly vetoUntil?: string;
    readonly reviewUntil?: string;
    readonly scanUntil?: string;
  };
  readonly killReminderSent?: boolean;
  readonly extendedOnce?: boolean;
  /** Evidence typed in the thread for the Review (R10). */
  readonly evidence: readonly string[];
  /** The kill date when the Review started; Extend once needs a later one. */
  readonly killDateAtReview?: string;
  /** Slack: the item's thread and every top-level message whose thread is the item's too. */
  readonly threadTs?: string;
  readonly threads: readonly string[];
  /** Bumped on every change, so the schedule keeps the newest summary. */
  readonly version: number;
}

export const BET_LABEL = "bet";
export const NEEDS_RESEARCH_LABEL = "needs-research";
/** The label the Flow keeps on the issue for its stage, such as stage:decide. */
export const STAGE_LABEL_PREFIX = "stage:";

export function itemFlowId(issueNumber: number): string {
  return `item-${issueNumber}`;
}

export function issueNumberOf(flowId: string): number | undefined {
  const match = /^item-([1-9]\d{0,8})$/.exec(flowId);
  return match ? Number(match[1]) : undefined;
}

/** The labels the issue should carry: its own, with one stage label for the current stage. */
export function labelsFor(labels: readonly string[], stage: Stage): string[] {
  return [...labels.filter((label) => !label.startsWith(STAGE_LABEL_PREFIX)), `${STAGE_LABEL_PREFIX}${stage.toLowerCase()}`];
}

// ---------------------------------------------------------------- buttons

/** The buttons the Flow posts. Action IDs are code constants, never typed by a person. */
export const ACTIONS = {
  research: "roadmap-research",
  skipDeep: "roadmap-skip-deep-research",
  approve: "roadmap-approve",
  changeScope: "roadmap-change-scope",
  notNow: "roadmap-not-now",
  kill: "roadmap-kill",
  veto: "roadmap-veto",
  keep: "roadmap-keep",
  extend: "roadmap-extend",
  reviewKill: "roadmap-review-kill",
  revisit: "roadmap-revisit",
} as const;
export type ActionId = (typeof ACTIONS)[keyof typeof ACTIONS];
export const ACTION_IDS: readonly string[] = Object.values(ACTIONS);

/** A button's value: the item's Flow ID and the gate round, so a click finds its Flow and an old gate never decides. */
export function buttonValue(issueNumber: number, round: number): string {
  return `${itemFlowId(issueNumber)}:${round}`;
}

export function parseButtonValue(value: string): { readonly flowId: string; readonly round: number } | undefined {
  const match = /^(item-[1-9]\d{0,8}):(\d{1,6})$/.exec(value);
  return match ? { flowId: match[1]!, round: Number(match[2]) } : undefined;
}

// ---------------------------------------------------------------- thread edits

/** One field edit a decider typed in the item's thread, such as "kill date: 2027-02-15". */
export type FieldEdit =
  | { readonly field: keyof GateFields; readonly value: string }
  | { readonly field: "evidence"; readonly value: string };

const FIELD_ALIASES: Readonly<Record<string, keyof GateFields | "evidence">> = {
  appetite: "appetite",
  mvp: "mvp",
  "keep metric": "keepMetric",
  keep: "keepMetric",
  "kill date": "killDate",
  kill: "killDate",
  "scale condition": "scaleCondition",
  scale: "scaleCondition",
  horizon: "horizon",
  health: "health",
  "build repo": "buildRepository",
  "build repository": "buildRepository",
  repo: "buildRepository",
  evidence: "evidence",
  measured: "evidence",
};

/**
 * Reads "field: value" lines from a thread reply; every other line is
 * conversation and is ignored. Returns the edits and the lines it refused,
 * with the reason, so the thread can say what did not apply.
 */
export function parseFieldEdits(text: string): { readonly edits: readonly FieldEdit[]; readonly refused: readonly string[] } {
  const edits: FieldEdit[] = [];
  const refused: string[] = [];
  for (const raw of text.split("\n")) {
    const match = /^\s*[*_]*([A-Za-z ]{3,20}?)[*_]*\s*[:=]\s*(.+?)\s*$/.exec(raw);
    if (match === null) {
      continue;
    }
    const field = FIELD_ALIASES[match[1]!.trim().toLowerCase().replace(/\s+/g, " ")];
    if (field === undefined) {
      continue;
    }
    const value = match[2]!.replace(/^<(.+)>$/, "$1").slice(0, 1_000);
    const problem = fieldProblem(field, value);
    if (problem !== undefined) {
      refused.push(`${match[1]!.trim()}: ${problem}`);
      continue;
    }
    edits.push({ field, value: normalize(field, value) } as FieldEdit);
  }
  return { edits, refused };
}

function fieldProblem(field: keyof GateFields | "evidence", value: string): string | undefined {
  if (field === "killDate" && !isIsoDate(value)) {
    return "a kill date is a day, YYYY-MM-DD";
  }
  if (field === "horizon" && !HORIZONS.some((option) => option.toLowerCase() === value.toLowerCase())) {
    return `horizon is one of ${HORIZONS.join(", ")}`;
  }
  if (field === "health" && !HEALTHS.some((option) => option.toLowerCase() === value.toLowerCase())) {
    return `health is one of ${HEALTHS.join(", ")}`;
  }
  if (field === "buildRepository" && !/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(value)) {
    return "the build repository is owner/name";
  }
  return undefined;
}

function normalize(field: keyof GateFields | "evidence", value: string): string {
  if (field === "horizon") {
    return HORIZONS.find((option) => option.toLowerCase() === value.toLowerCase())!;
  }
  if (field === "health") {
    return HEALTHS.find((option) => option.toLowerCase() === value.toLowerCase())!;
  }
  return value;
}

export function isIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(value);
}

/** What Approve still needs: rule 1, keep metric and kill date before building, and a kill date in the future. */
export function approvalProblems(state: GateFields, today: string): string[] {
  const problems: string[] = [];
  if (!state.keepMetric) {
    problems.push("a keep metric");
  }
  if (!state.killDate) {
    problems.push("a kill date");
  } else if (state.killDate <= today) {
    problems.push(`a kill date after today (it is ${state.killDate})`);
  }
  return problems;
}

// ---------------------------------------------------------------- summary

/** What an item reports to the schedule after each change; the digests read only these. */
export interface ItemSummary extends GateFields {
  readonly issueNumber: number;
  readonly title: string;
  readonly issueUrl: string;
  readonly stage: Stage;
  readonly phase: Phase;
  readonly stageSince: string;
  readonly researchUrl?: string;
  readonly verdict?: string;
  readonly decisions: readonly Decision[];
  readonly threads: readonly string[];
  readonly version: number;
}

export function summaryOf(state: ItemState, decisions: readonly Decision[]): ItemSummary {
  return {
    issueNumber: state.issueNumber,
    title: state.title,
    issueUrl: state.issueUrl,
    stage: state.stage,
    phase: state.phase,
    stageSince: state.stageSince,
    ...(state.researchUrl ? { researchUrl: state.researchUrl } : {}),
    ...(state.verdict ? { verdict: state.verdict } : {}),
    ...gateFieldsOf(state),
    decisions,
    threads: state.threads,
    version: state.version,
  };
}

export function gateFieldsOf(state: GateFields): GateFields {
  const fields: Record<string, string> = {};
  for (const key of ["appetite", "mvp", "keepMetric", "killDate", "scaleCondition", "horizon", "health", "buildRepository"] as const) {
    const value = state[key];
    if (value) {
      fields[key] = value;
    }
  }
  return fields as GateFields;
}

/** Slack mrkdwn without the characters that would turn text into markup. */
export function plain(text: string): string {
  return text.replace(/[*_~`<>]/g, "").trim();
}

/**
 * The deciders' names, for briefs and notes: Slack user ID to name, read from
 * ROADMAP_DECIDER_NAMES ("U0123456789=Alice,U0987654321=Bob"). An ID without a
 * name is shown as the ID.
 */
export function deciderNames(text: string | undefined): Readonly<Record<string, string>> {
  const names: Record<string, string> = {};
  for (const pair of (text ?? "").split(",")) {
    const [id, name] = pair.split("=").map((part) => part.trim());
    if (id && name) {
      names[id] = name;
    }
  }
  return names;
}
