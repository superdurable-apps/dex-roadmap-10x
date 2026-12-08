import {
  Attribute,
  Channel,
  ExecuteFailure,
  FlowNotActiveOrNotFoundError,
  StepList,
  StepMovement,
  StepRef,
  StopType,
  Timer,
  Wait,
  booleanCodec,
  deadEnd,
  declareRPCMethod,
  goTo,
  goToMany,
  gracefulComplete,
  jsonCodec,
  type AsyncContext,
  type Context,
  type Flow,
  type PersistenceSchema,
  type RPCResult,
  type Step,
  type StepDecision,
  type StepOptions,
} from "@superdurable/dex";
import type { MutationResult } from "@superdurable/connectors-sdk";
import {
  newAddProjectItemStep,
  newCreateIssueCommentStep,
  newCreateIssueStep,
  newReplaceIssueLabelsStep,
  newSetProjectItemFieldStep,
  type AddedProjectItem,
  type Connection as GitHubConnection,
  type CreatedIssue,
  type SetProjectItemFieldInput,
  type UpdatedProjectItemField,
} from "@superdurable/connector-github";
import {
  ButtonStyleDanger,
  ButtonStylePrimary,
  defineButtonClickedTriggerBinding,
  defineChannelThreadCreatedTriggerBinding,
  defineThreadReplyCreatedTriggerBinding,
  newPostChannelMessageStep,
  newPostThreadReplyStep,
  type Connection as SlackConnection,
  type MessageButton,
  type PostMessageOutput,
} from "@superdurable/connector-slack";
import { startAgentSession, type AgentSessionFlow } from "@superdurable/dex-agents";
import type { BuiltinLoopAgentRunner } from "@superdurable/dex-agents/builtin-loop";

import type { DexClientHolder } from "./dex-client-holder.ts";
import {
  buildIssueBody,
  decisionComment,
  briefStatusText,
  gateText,
  helpText,
  contextComment,
  proposalText,
  isHelpRequest,
  killedComment,
  laterText,
  mention,
  notDoingLine,
  reviewText,
  rootText,
  scanText,
  vetoText,
} from "./item-render.ts";
import { boardFields, shownValue, type ProjectFieldValue } from "./project-board.ts";
import { quickScanSessionId, scanBrief } from "./quick-scan-agent.ts";
import { briefFlowId, parseNotes, type BriefFields, type BriefNote, type BriefProposal, type BriefResult, type BriefResultSink, type BriefTask, type RoadmapBriefFlow } from "./brief-contract.ts";
import { RESEARCH_TASK_QUEUE, researchFlowId, researchReportProblems, type ResearchResult, type ResearchResultSink, type ResearchTask, type RoadmapResearchFlow } from "./research-contract.ts";
import {
  ACTIONS,
  type ActionId,
  ACTION_IDS,
  NEEDS_RESEARCH_LABEL,
  approvalProblems,
  buttonValue,
  labelsFor,
  parseButtonValue,
  parseFieldEdits,
  plain,
  summaryOf,
  type Decision,
  type DecisionAction,
  type FieldEdit,
  type ItemState,
  type ItemSummary,
  type Phase,
  type Stage,
} from "./roadmap-types.ts";
import { localDate, localTimeOn } from "./schedule-time.ts";
import type { RoadmapSettings } from "./settings.ts";
import { TEXTS, itemLanguage } from "./texts.ts";

/** What the schedule starts an item with, read from the issue. */
export interface ItemStart {
  readonly issueNumber: number;
  readonly title: string;
  readonly body: string;
  readonly issueUrl: string;
  readonly labels: readonly string[];
  /** The decider's top-level `idea:` message in #roadmap: it becomes the item's thread instead of a new post. */
  readonly threadTs?: string;
  /** Who filed the idea from Slack. */
  readonly filedBy?: string;
}

/** The connection names the Project's Configuration binds; dex-app.yaml declares each. */
export const SLACK_CONNECTION = "roadmap-slack";
export const GITHUB_CONNECTION = "roadmap-github";
/** The GitHub connection of the Roadmap project: method github-oauth-projects (project and repo scopes). */
export const GITHUB_PROJECTS_CONNECTION = "roadmap-github-projects";
/** The Slack Trigger bindings: button clicks on gate messages, and replies in an item's threads. */
export const SLACK_BUTTON_BINDING = "roadmap-buttons";
export const SLACK_REPLY_BINDING = "roadmap-replies";
/** Top-level `idea:` messages in #roadmap, which file a new bet. */
export const SLACK_IDEA_BINDING = "roadmap-ideas";

export const TIME_ZONE = "America/Los_Angeles";
/** A kill date arrives at 08:00 Los Angeles time. */
const KILL_DATE_LOCAL_TIME = "08:00";
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
export const QUICK_SCAN_DEADLINE_MS = 30 * 60_000;
export const RESEARCH_REMINDER_MS = 48 * HOUR_MS;
export const DECIDE_REMINDER_MS = 3 * DAY_MS;
export const VETO_WINDOW_MS = 24 * HOUR_MS;
export const KILL_REMINDER_BEFORE_MS = 7 * DAY_MS;
export const REVIEW_DEADLINE_MS = 7 * DAY_MS;
/** Event IDs and outbox keys remembered for de-duplication. */
const REMEMBERED_KEYS = 400;

/** What a waiting Step can receive. RPCs publish only what the current phase can use. */
export type ItemEvent =
  | { readonly kind: "research-requested"; readonly by: string }
  | { readonly kind: "quick-scan"; readonly summary: string }
  | { readonly kind: "skip-deep"; readonly by: string }
  | { readonly kind: "research-result"; readonly result: ResearchResult }
  | { readonly kind: "decision"; readonly action: "approve" | "change-scope" | "not-now" | "kill"; readonly by: string; readonly round: number }
  | { readonly kind: "scope-updated" }
  | { readonly kind: "veto"; readonly by: string; readonly round: number }
  | { readonly kind: "review"; readonly action: "keep" | "extend" | "kill"; readonly by: string; readonly round: number }
  | { readonly kind: "revisit"; readonly by: string }
  | { readonly kind: "drop"; readonly by: string }
  | { readonly kind: "kill-date-changed" };

/** One queued GitHub, Slack, board or schedule write. The key makes a write happen once. */
export type OutboxEntry = { readonly key: string } & (
  | { readonly kind: "root" }
  | { readonly kind: "note"; readonly text: string }
  | { readonly kind: "buttons"; readonly text: string; readonly buttons: readonly MessageButton[]; readonly topLevel: boolean }
  | { readonly kind: "comment"; readonly body: string }
  | { readonly kind: "labels" }
  | { readonly kind: "build-issue" }
  | { readonly kind: "board" }
  | { readonly kind: "report" }
);

export const item = new Attribute("item", jsonCodec<ItemState>({ typeName: "RoadmapItem" }));
export const decisions = new Attribute("decisions", jsonCodec<Decision[]>({ typeName: "Decisions" }));
const issueBody = new Attribute("issue-body", jsonCodec<string>({ typeName: "IssueBody" }));
/** Every notes: paste, oldest first: the raw discussion the brief is written from. */
const notesLog = new Attribute("notes", jsonCodec<BriefNote[]>({ typeName: "BriefNotes" }));

/** The item's brief: the version in force, the proposal waiting for confirm, and the run in progress. */
export interface BriefState {
  readonly nextVersion: number;
  readonly current?: { readonly version: number; readonly markdown: string; readonly summary: string; readonly url?: string };
  readonly proposal?: BriefProposal & { readonly version: number; readonly notesCount: number };
  readonly running?: { readonly version: number; readonly mode: "propose" | "publish"; readonly notesCount: number };
  /** Notes arrived while a proposal was being written: write another one when it is done. */
  readonly rerun?: boolean;
  /** How many notes the brief in force took into account. */
  readonly notesAtCurrent: number;
}
export const briefState = new Attribute("brief", jsonCodec<BriefState>({ typeName: "BriefState" }));
const EMPTY_BRIEF: BriefState = { nextVersion: 1, notesAtCurrent: 0 };
export const outbox = new Attribute("outbox", jsonCodec<OutboxEntry[]>({ typeName: "Outbox" }));
const outboxCurrent = new Attribute("outbox-current", jsonCodec<OutboxEntry>({ typeName: "OutboxEntry" }));
const outboxActive = new Attribute("outbox-active", booleanCodec);
/** Outbox keys already written, newest last. */
export const sentKeys = new Attribute("sent-keys", jsonCodec<string[]>({ typeName: "SentKeys" }));
/** Slack event IDs already applied, newest last. */
const handledEvents = new Attribute("handled-events", jsonCodec<string[]>({ typeName: "HandledEvents" }));
/** Set by a terminal Step: the Flow completes once the outbox is empty. */
const finishing = new Attribute("finishing", booleanCodec);
/** Writes that failed or may not have happened, for the item's record. */
export const outboxFailures = new Attribute("outbox-failures", jsonCodec<string[]>({ typeName: "OutboxFailures" }));
/** The item's row on the Roadmap project and what the Flow last wrote there. */
export interface BoardState {
  readonly itemId?: string;
  readonly projectId?: string;
  /** Field name to the value the Flow wrote, as the board shows it; an unchanged field is not written again. */
  readonly shown: Readonly<Record<string, string>>;
  /** Field name to a value the board refused (no such field or option); it is not retried until it changes. */
  readonly refused: Readonly<Record<string, string>>;
  /** Board sync is paused until then, after the connection lacked the scope or was revoked. */
  readonly pausedUntil?: string;
  /** The field write in flight. */
  readonly current?: { readonly fieldName: string; readonly value: ProjectFieldValue };
}
const EMPTY_BOARD: BoardState = { shown: {}, refused: {} };
/** How long a scope or authorization failure pauses an item's board sync. */
export const BOARD_PAUSE_MS = 24 * 3_600_000;
export const boardState = new Attribute("board-state", jsonCodec<BoardState>({ typeName: "BoardState" }));
const boardPending = new Attribute("board-pending", jsonCodec<{ readonly fieldName: string; readonly value: ProjectFieldValue }[]>({ typeName: "BoardPending" }));
export const events = new Channel("item-events", jsonCodec<ItemEvent>({ typeName: "ItemEvent" }));

const startCodec = jsonCodec<ItemStart>({ typeName: "ItemStart" });
const emptyCodec = jsonCodec<Record<string, never>>({ typeName: "Empty" });

/** Everything the item's Steps need, injected once per process. */
export interface ItemDependencies {
  readonly clients: DexClientHolder;
  readonly settings: RoadmapSettings;
  readonly slack: SlackConnection;
  readonly github: GitHubConnection;
  /** The projects connection (github-oauth-projects); used only while PROJECT_SYNC_ENABLED is true. */
  readonly githubProjects: GitHubConnection;
  readonly scanFlow: () => AgentSessionFlow<BuiltinLoopAgentRunner>;
  readonly researchFlow: () => RoadmapResearchFlow;
  /** The brief Flow, run on the research worker. Absent in tests that never write a brief. */
  readonly briefFlow?: () => RoadmapBriefFlow;
  /** False when no model key is configured: the quick scan is skipped and the item goes straight to deep research. Default true. */
  readonly scanEnabled?: boolean;
  /** Receives every item summary; the schedule's recordItem RPC. */
  readonly report: (client: ReturnType<DexClientHolder["get"]>, summary: ItemSummary) => Promise<void>;
}

const LIFECYCLE_LOCKS = () => [item.lock(), decisions.lock(), outbox.lock(), outboxActive.lock(), finishing.lock()];

// ------------------------------------------------------------------ helpers

function now(): string {
  return new Date().toISOString();
}

function today(): string {
  return localDate(new Date(), TIME_ZONE);
}

/** Whole seconds until an instant, at least one: Timer durations are whole seconds. */
function msUntil(at: string | undefined): number {
  const target = at === undefined ? Date.now() : Date.parse(at);
  return Math.max(1, Math.ceil((target - Date.now()) / 1_000)) * 1_000;
}

function later(ms: number): string {
  return new Date(Date.now() + ms).toISOString();
}

function remember(list: readonly string[] | undefined, key: string): string[] {
  return [...(list ?? []).filter((entry) => entry !== key), key].slice(-REMEMBERED_KEYS);
}

function update(context: Context, change: (state: ItemState) => Partial<ItemState>): ItemState {
  const state = item.get(context)!;
  const next: ItemState = { ...state, ...change(state), version: state.version + 1 };
  item.set(context, next);
  return next;
}

function enterStage(stage: Stage, phase: Phase): (state: ItemState) => Partial<ItemState> {
  return (state) => (state.stage === stage ? { phase } : { stage, phase, stageSince: now() });
}

function log(context: Context, who: string, action: DecisionAction, note: string): Decision {
  const decision: Decision = { at: now(), who, action, note: note.slice(0, 2_000) };
  decisions.set(context, [...(decisions.get(context) ?? []), decision]);
  return decision;
}

/** The entries that every state change queues: the issue's labels, the board, and the schedule's summary. */
function viewEntries(state: ItemState): OutboxEntry[] {
  return [
    { key: `labels:${state.stage}`, kind: "labels" },
    { key: `board:${state.version}`, kind: "board" },
    { key: `report:${state.version}`, kind: "report" },
  ];
}

/**
 * Queues entries for the outbox. Views (labels, board, report) already
 * waiting in the queue are not queued twice: they write the state as it is
 * when they run. Every Step that queues also moves to ProcessOutbox, which
 * starts the queue when it is idle and does nothing when it already runs.
 */
function enqueue(context: Context, entries: readonly OutboxEntry[]): void {
  const queued = outbox.get(context) ?? [];
  const views = new Set(["labels", "board", "report"]);
  const fresh = entries.filter((entry) => !(views.has(entry.kind) && queued.some((waiting) => waiting.kind === entry.kind && (entry.kind !== "labels" || waiting.key === entry.key))));
  outbox.set(context, [...queued, ...fresh]);
}

function button(actionId: string, text: string, state: ItemState, style?: string): MessageButton {
  return { actionId, text, value: buttonValue(state.issueNumber, state.round), ...(style ? { style } : {}) };
}

function nextEvent(context: Context): ItemEvent | undefined {
  const received = events.results(context);
  return received[received.length - 1];
}

function otherDeciders(settings: RoadmapSettings, by: string): string[] {
  return settings.deciders.filter((id) => id !== by);
}

/** The local time a deadline shows in Slack. */
function shown(at: string): string {
  return `${new Date(at).toLocaleString("en-US", { timeZone: TIME_ZONE, dateStyle: "medium", timeStyle: "short" })} PT`;
}

// ------------------------------------------------------------------ lifecycle

// dex:group group-id:intake group-label:"Intake"
// dex:explanation text:"Read the issue, set the stage to Idea, open the item's Slack thread and add it to the board."
class Intake implements Step<ItemStart> {
  public readonly inputCodec = startCodec;
  private readonly dependencies: ItemDependencies;

  public constructor(dependencies: ItemDependencies) {
    this.dependencies = dependencies;
  }

  public getStepType(): string {
    return "Intake";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [...LIFECYCLE_LOCKS(), issueBody.lock()] };
  }

  public execute(context: Context, start: ItemStart): StepDecision {
    const title = start.title.slice(0, 300);
    const state: ItemState = {
      issueNumber: start.issueNumber,
      title,
      language: itemLanguage({ title }, this.dependencies.settings),
      issueUrl: start.issueUrl,
      stage: "Idea",
      phase: "idea",
      labels: [...start.labels],
      stageSince: now(),
      round: 0,
      deadlines: {},
      evidence: [],
      threads: start.threadTs ? [start.threadTs] : [],
      ...(start.threadTs ? { threadTs: start.threadTs } : {}),
      version: 1,
    };
    item.set(context, state);
    issueBody.set(context, start.body.slice(0, 16_000));
    log(context, start.filedBy ?? "engine", "intake", start.filedBy ? `Filed from Slack as issue #${start.issueNumber}.` : `Issue #${start.issueNumber} labelled bet.`);
    // An idea filed in Slack already has its thread: the item answers under it instead of posting a new one.
    const opening: OutboxEntry = start.threadTs ? { key: "root", kind: "note", text: rootText(state) } : { key: "root", kind: "root" };
    const entries: OutboxEntry[] = [opening, ...viewEntries(state)];
    if (start.labels.includes(NEEDS_RESEARCH_LABEL)) {
      log(context, "github", "research-requested", `The issue already carries ${NEEDS_RESEARCH_LABEL}.`);
      enqueue(context, entries);
      return goToMany(StepMovement.of(QuickScan, {}), StepMovement.of(ProcessOutbox, {}));
    }
    enqueue(context, entries);
    return goToMany(StepMovement.of(WaitForResearch, {}), StepMovement.of(ProcessOutbox, {}));
  }
}

// dex:group group-id:intake group-label:"Intake"
// dex:explanation text:"Wait for the needs-research label, which the schedule signals, or a `research` reply."
class WaitForResearch implements Step<Record<string, never>> {
  public readonly inputCodec = emptyCodec;

  public getStepType(): string {
    return "WaitForResearch";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: LIFECYCLE_LOCKS() };
  }

  public waitFor(): Wait {
    return Wait.anyOf(events.forOne());
  }

  public execute(context: Context): StepDecision {
    const event = nextEvent(context);
    if (event?.kind === "drop" && item.get(context)?.phase === "idea") {
      log(context, event.by, "kill", "Dropped at Idea, before research.");
      return goTo(Killed, {});
    }
    if (event?.kind !== "research-requested" || item.get(context)?.phase !== "idea") {
      return goTo(WaitForResearch, {});
    }
    log(context, event.by, "research-requested", event.by === "github" ? `The issue got the ${NEEDS_RESEARCH_LABEL} label.` : "Research requested in Slack.");
    return goTo(QuickScan, {});
  }
}

// dex:group group-id:validate group-label:"Validate"
// dex:explanation text:"Start the hosted quick-scan agent on the idea: demand signals and obvious competitors in minutes."
class QuickScan implements Step<Record<string, never>> {
  public readonly inputCodec = emptyCodec;
  private readonly dependencies: ItemDependencies;

  public constructor(dependencies: ItemDependencies) {
    this.dependencies = dependencies;
  }

  public getStepType(): string {
    return "QuickScan";
  }

  public getStepOptions(): StepOptions {
    return { executeMethodTimeoutMs: 30_000, executeRetry: { maximumAttempts: 5 }, executeLockAttributes: LIFECYCLE_LOCKS() };
  }

  public async execute(context: AsyncContext): Promise<StepDecision> {
    if (this.dependencies.scanEnabled === false) {
      const skipped = update(context, enterStage("Validate", "quick-scan"));
      enqueue(context, [{ key: "note:scan-skipped", kind: "note", text: "Quick scan skipped: no model key is configured (ANTHROPIC_API_KEY). Deep research runs next." }, ...viewEntries(skipped)]);
      return goToMany(StepMovement.of(DeepResearch, {}), StepMovement.of(ProcessOutbox, {}));
    }
    const state = update(context, (current) => ({ ...enterStage("Validate", "quick-scan")(current), deadlines: { ...current.deadlines, scanUntil: later(QUICK_SCAN_DEADLINE_MS) } }));
    const sessionId = quickScanSessionId(context.flowId);
    await startAgentSession(this.dependencies.clients.get(), this.dependencies.scanFlow(), sessionId, { initialMessage: scanBrief(state.title, issueBody.get(context) ?? "", state.issueUrl) }, {
      requestId: `start-${sessionId}`,
      ignoreAlreadyStarted: true,
    });
    enqueue(context, [{ key: "note:scan-started", kind: "note", text: "Validation started: the quick scan is running." }, ...viewEntries(state)]);
    return goToMany(StepMovement.of(AwaitQuickScan, {}), StepMovement.of(ProcessOutbox, {}));
  }
}

// dex:group group-id:validate group-label:"Validate"
// dex:explanation text:"Wait for the quick scan's summary, post it to the item's thread (reply `skip` for no deep research), and end the scan session."
class AwaitQuickScan implements Step<Record<string, never>> {
  public readonly inputCodec = emptyCodec;
  private readonly dependencies: ItemDependencies;

  public constructor(dependencies: ItemDependencies) {
    this.dependencies = dependencies;
  }

  public getStepType(): string {
    return "AwaitQuickScan";
  }

  public getStepOptions(): StepOptions {
    return { executeMethodTimeoutMs: 30_000, executeRetry: { maximumAttempts: 5 }, executeLockAttributes: LIFECYCLE_LOCKS() };
  }

  public waitFor(context: Context): Wait {
    return Wait.anyOf(Timer.byDuration(msUntil(item.get(context)?.deadlines.scanUntil), "quick-scan-deadline"), events.forOne());
  }

  public async execute(context: AsyncContext): Promise<StepDecision> {
    const event = nextEvent(context);
    const timedOut = context.hasTimerFired();
    if (!timedOut && event?.kind !== "quick-scan") {
      return goTo(AwaitQuickScan, {});
    }
    const finished = event?.kind === "quick-scan";
    const state = update(context, () => (finished ? { quickScan: event.summary, phase: "deep-research" as const } : { phase: "deep-research" as const }));
    log(context, "engine", "quick-scan", finished ? event.summary.slice(0, 1_000) : "The quick scan did not finish within 30 minutes.");
    await stopQuietly(this.dependencies.clients, quickScanSessionId(context.flowId), "the quick scan is done");
    enqueue(context, [{ key: "scan-summary", kind: "buttons", text: scanText(state, finished), buttons: [button(ACTIONS.skipDeep, "Skip deep research", state)], topLevel: false }]);
    return goToMany(StepMovement.of(DeepResearch, {}), StepMovement.of(ProcessOutbox, {}));
  }
}

// dex:group group-id:validate group-label:"Validate"
// dex:explanation text:"Send the research task to the roadmap-research task queue, where the research worker on the research machine picks it up."
class DeepResearch implements Step<Record<string, never>> {
  public readonly inputCodec = emptyCodec;
  private readonly dependencies: ItemDependencies;

  public constructor(dependencies: ItemDependencies) {
    this.dependencies = dependencies;
  }

  public getStepType(): string {
    return "DeepResearch";
  }

  public getStepOptions(): StepOptions {
    return { executeMethodTimeoutMs: 30_000, executeRetry: { maximumAttempts: 5 }, executeLockAttributes: LIFECYCLE_LOCKS() };
  }

  public async execute(context: AsyncContext): Promise<StepDecision> {
    const state = update(context, (current) => ({ phase: "deep-research", deadlines: { ...current.deadlines, researchReminder: later(RESEARCH_REMINDER_MS) } }));
    const task: ResearchTask = {
      itemFlowId: context.flowId,
      issueNumber: state.issueNumber,
      issueUrl: state.issueUrl,
      title: state.title,
      body: issueBody.get(context) ?? "",
      quickScan: state.quickScan ?? "",
      round: state.round,
      language: itemLanguage(state, this.dependencies.settings),
    };
    // The research worker pulls only this task queue; if it is offline the task waits for it.
    await this.dependencies.clients.get().startFlow(this.dependencies.researchFlow(), researchFlowId(task), task, {
      requestId: `start-${researchFlowId(task)}`,
      ignoreAlreadyStarted: true,
      taskQueue: RESEARCH_TASK_QUEUE,
    });
    enqueue(context, viewEntries(state));
    return goToMany(StepMovement.of(AwaitResearch, {}), StepMovement.of(ProcessOutbox, {}));
  }
}

// dex:group group-id:validate group-label:"Validate"
// dex:explanation text:"Wait for the research result or a `skip` reply; every 48 hours without a result posts a reminder."
class AwaitResearch implements Step<Record<string, never>> {
  public readonly inputCodec = emptyCodec;
  private readonly dependencies: ItemDependencies;

  public constructor(dependencies: ItemDependencies) {
    this.dependencies = dependencies;
  }

  public getStepType(): string {
    return "AwaitResearch";
  }

  public getStepOptions(): StepOptions {
    return { executeMethodTimeoutMs: 30_000, executeRetry: { maximumAttempts: 5 }, executeLockAttributes: LIFECYCLE_LOCKS() };
  }

  public waitFor(context: Context): Wait {
    return Wait.anyOf(Timer.byDuration(msUntil(item.get(context)?.deadlines.researchReminder), "research-reminder"), events.forOne());
  }

  public async execute(context: AsyncContext): Promise<StepDecision> {
    if (context.hasTimerFired()) {
      const state = update(context, (current) => ({ deadlines: { ...current.deadlines, researchReminder: later(RESEARCH_REMINDER_MS) } }));
      const text = "Deep research has no result yet after 48 hours. The task waits in the roadmap-research queue; is the research worker running?";
      enqueue(context, [{ key: `note:research-reminder:${state.version}`, kind: "note", text }]);
      return goToMany(StepMovement.of(AwaitResearch, {}), StepMovement.of(ProcessOutbox, {}));
    }
    const event = nextEvent(context);
    const current = item.get(context)!;
    if (event?.kind === "skip-deep") {
      log(context, event.by, "skip-deep-research", "Skipped deep research; the gate uses the quick scan.");
      await stopQuietly(this.dependencies.clients, researchFlowId(current), "a decider skipped deep research");
      return goTo(Decide, {});
    }
    if (event?.kind !== "research-result" || event.result.round !== current.round) {
      return goTo(AwaitResearch, {});
    }
    const result = event.result;
    if (result.outcome === "unknown") {
      update(context, () => ({ researchOutcome: "unknown" }));
      log(context, "engine", "research-result", `Outcome unknown: ${result.detail}`);
      return goTo(Decide, {});
    }
    // The research proposes the gate fields; a field a decider already set stays.
    update(context, (state) => ({
      researchOutcome: "done",
      researchUrl: result.reportUrl,
      researchPrUrl: result.prUrl,
      verdict: result.verdict,
      ...(typeof result.summary === "string" && result.summary.trim() !== "" ? { researchSummary: result.summary.trim().slice(0, 1_500) } : {}),
      appetite: state.appetite ?? (result.proposed.appetite || undefined),
      mvp: state.mvp ?? (result.proposed.mvp || undefined),
      keepMetric: state.keepMetric ?? (result.proposed.keepMetric || undefined),
      killDate: state.killDate ?? (parseFieldEdits(`kill date: ${result.proposed.killDate}`).edits.length > 0 ? result.proposed.killDate : undefined),
      scaleCondition: state.scaleCondition ?? (result.proposed.scaleCondition || undefined),
    }));
    log(context, "engine", "research-result", `${result.verdict.slice(0, 600)} Report: ${result.reportUrl} PR: ${result.prUrl}`);
    return goTo(Decide, {});
  }
}

// dex:group group-id:decide group-label:"Decide"
// dex:explanation text:"Post the gate message to #roadmap with the verdict, the proposed fields and the replies that decide: approve, change scope, not now, kill."
class Decide implements Step<Record<string, never>> {
  public readonly inputCodec = emptyCodec;
  private readonly dependencies: ItemDependencies;

  public constructor(dependencies: ItemDependencies) {
    this.dependencies = dependencies;
  }

  public getStepType(): string {
    return "Decide";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: LIFECYCLE_LOCKS() };
  }

  public execute(context: Context): StepDecision {
    const state = update(context, (current) => ({
      ...enterStage("Decide", "decide")(current),
      round: current.round + 1,
      awaitingScope: false,
      pending: undefined,
      deadlines: { ...current.deadlines, decideReminder: later(DECIDE_REMINDER_MS) },
    }));
    const gate: OutboxEntry = {
      key: `gate:${state.round}`,
      kind: "buttons",
      text: gateText(state, this.dependencies.settings.deciders, itemLanguage(state, this.dependencies.settings)),
      topLevel: true,
      buttons: [
        button(ACTIONS.approve, "Approve", state, ButtonStylePrimary),
        button(ACTIONS.changeScope, "Change scope", state),
        button(ACTIONS.notNow, "Not now", state),
        button(ACTIONS.kill, "Kill", state, ButtonStyleDanger),
      ],
    };
    enqueue(context, [gate, ...viewEntries(state)]);
    return goToMany(StepMovement.of(AwaitDecision, {}), StepMovement.of(ProcessOutbox, {}));
  }
}

// dex:group group-id:decide group-label:"Decide"
// dex:explanation text:"Wait for a decider's reply on the gate; every 3 days without one posts a reminder. Approve needs a keep metric and a kill date."
class AwaitDecision implements Step<Record<string, never>> {
  public readonly inputCodec = emptyCodec;
  private readonly dependencies: ItemDependencies;

  public constructor(dependencies: ItemDependencies) {
    this.dependencies = dependencies;
  }

  public getStepType(): string {
    return "AwaitDecision";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: LIFECYCLE_LOCKS() };
  }

  public waitFor(context: Context): Wait {
    return Wait.anyOf(Timer.byDuration(msUntil(item.get(context)?.deadlines.decideReminder), "decide-reminder"), events.forOne());
  }

  public execute(context: Context): StepDecision {
    const deciders = this.dependencies.settings.deciders;
    if (context.hasTimerFired()) {
      const state = update(context, (current) => ({ deadlines: { ...current.deadlines, decideReminder: later(DECIDE_REMINDER_MS) } }));
      const text = `${deciders.map(mention).join(" ")}: *${plain(state.title)}* has waited at the gate for 3 days or more. Reply in the gate's thread with \`approve\`, \`change scope\`, \`not now\` or \`kill\`.`;
      enqueue(context, [{ key: `note:decide-reminder:${state.version}`, kind: "note", text }]);
      return goToMany(StepMovement.of(AwaitDecision, {}), StepMovement.of(ProcessOutbox, {}));
    }
    const event = nextEvent(context);
    const current = item.get(context)!;
    if (event?.kind === "scope-updated" && current.awaitingScope) {
      return goTo(Decide, {});
    }
    if (event?.kind !== "decision" || event.round !== current.round) {
      return goTo(AwaitDecision, {});
    }
    if (event.action === "change-scope") {
      update(context, () => ({ awaitingScope: true }));
      log(context, event.by, "change-scope", "Scope change requested; the gate posts again after the next field edit.");
      const text = `${mention(event.by)} asked to change the scope. Reply in this thread with the new fields, such as \`mvp: ...\` or \`appetite: 2 weeks\`; the gate posts again with them.`;
      enqueue(context, [{ key: `note:change-scope:${current.round}`, kind: "note", text }]);
      return goToMany(StepMovement.of(AwaitDecision, {}), StepMovement.of(ProcessOutbox, {}));
    }
    if (event.action === "approve") {
      const problems = approvalProblems(current, today());
      if (problems.length > 0) {
        const text = `${mention(event.by)}: Approve needs ${problems.join(" and ")} first. Reply in this thread, such as \`keep metric: ...\` and \`kill date: YYYY-MM-DD\`, then approve again.`;
        enqueue(context, [{ key: `note:approve-refused:${current.version}`, kind: "note", text }]);
        return goToMany(StepMovement.of(AwaitDecision, {}), StepMovement.of(ProcessOutbox, {}));
      }
    }
    const vetoUntil = later(VETO_WINDOW_MS);
    const state = update(context, (latest) => ({
      phase: "veto",
      pending: { action: event.action as "approve" | "not-now" | "kill", by: event.by, at: now() },
      deadlines: { ...latest.deadlines, vetoUntil },
    }));
    const decision = log(context, event.by, event.action, `Veto window until ${vetoUntil}.`);
    const text = vetoText(state, event.action === "approve" ? "Approve" : event.action === "kill" ? "Kill" : "Not now", event.by, shown(vetoUntil), deciders);
    enqueue(context, [
        { key: `veto-notice:${state.round}`, kind: "buttons", text, buttons: [button(ACTIONS.veto, "Veto", state, ButtonStyleDanger)], topLevel: false },
        { key: `comment:${state.round}:${event.action}`, kind: "comment", body: decisionComment(decision, state) },
        ...viewEntries(state),
      ]);
    return goToMany(StepMovement.of(VetoWindow, {}), StepMovement.of(ProcessOutbox, {}));
  }
}

// dex:group group-id:decide group-label:"Decide"
// dex:explanation text:"Hold the decision for 24 hours; a `veto` reply by another decider sends the item back to the gate."
class VetoWindow implements Step<Record<string, never>> {
  public readonly inputCodec = emptyCodec;

  public getStepType(): string {
    return "VetoWindow";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: LIFECYCLE_LOCKS() };
  }

  public waitFor(context: Context): Wait {
    return Wait.anyOf(Timer.byDuration(msUntil(item.get(context)?.deadlines.vetoUntil), "veto-window"), events.forOne());
  }

  public execute(context: Context): StepDecision {
    const current = item.get(context)!;
    const pending = current.pending;
    if (pending === undefined) {
      return goTo(Decide, {});
    }
    if (context.hasTimerFired()) {
      log(context, "engine", "confirmed", `${pending.action} by ${pending.by} stands: no veto within 24 hours.`);
      if (pending.action === "approve") {
        return goTo(Learn, {});
      }
      if (pending.action === "kill") {
        return goTo(Killed, {});
      }
      return goTo(Later, {});
    }
    const event = nextEvent(context);
    if (event?.kind !== "veto" || event.round !== current.round || event.by === pending.by) {
      return goTo(VetoWindow, {});
    }
    const decision = log(context, event.by, "veto", `Vetoed ${pending.action} by ${pending.by}.`);
    const state = update(context, () => ({ pending: undefined }));
    enqueue(context, [
        { key: `note:veto:${state.round}`, kind: "note", text: `${mention(event.by)} vetoed ${mention(pending.by)}'s ${pending.action}. Back to the gate.` },
        { key: `comment:${state.round}:veto`, kind: "comment", body: decisionComment(decision, state) },
      ]);
    return goToMany(StepMovement.of(Decide, {}), StepMovement.of(ProcessOutbox, {}));
  }
}

// dex:group group-id:learn group-label:"Learn"
// dex:explanation text:"Build for learning: record the approval, file the build issue in the owning repository when the gate named one, and wait for the kill date."
class Learn implements Step<Record<string, never>> {
  public readonly inputCodec = emptyCodec;

  public getStepType(): string {
    return "Learn";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: LIFECYCLE_LOCKS() };
  }

  public execute(context: Context): StepDecision {
    const state = update(context, (current) => ({ ...enterStage("Learn", "learn")(current), pending: undefined }));
    const problems = approvalProblems(state, "0000-00-00");
    if (problems.length > 0) {
      // Rule 1 holds even if a field was cleared during the veto window.
      enqueue(context, [{ key: `note:learn-refused:${state.version}`, kind: "note", text: `Learn needs ${problems.join(" and ")}; back to the gate.` }]);
      return goToMany(StepMovement.of(Decide, {}), StepMovement.of(ProcessOutbox, {}));
    }
    const entries: OutboxEntry[] = [
      { key: `note:learn:${state.round}`, kind: "note", text: `*Learn* until ${state.killDate}: build to learn, prototypes first. Keep metric: ${plain(state.keepMetric ?? "")}.` },
      ...(state.buildRepository ? [{ key: `build-issue:${state.buildRepository}`, kind: "build-issue" as const }] : []),
      ...viewEntries(state),
    ];
    enqueue(context, entries);
    if (waitsForKillReminder(state)) {
      return goToMany(StepMovement.of(AwaitKillReminder, {}), StepMovement.of(ProcessOutbox, {}));
    }
    return goToMany(StepMovement.of(AwaitKillDate, {}), StepMovement.of(ProcessOutbox, {}));
  }
}

/** Learn waits for the 7-day reminder first while it is still ahead, then for the kill date. */
function waitsForKillReminder(state: ItemState): boolean {
  return !state.killReminderSent && killReminderAt(state) > Date.now();
}

function killDateAt(state: ItemState): number {
  return localTimeOn(state.killDate ?? today(), KILL_DATE_LOCAL_TIME, TIME_ZONE).getTime();
}

function killReminderAt(state: ItemState): number {
  return killDateAt(state) - KILL_REMINDER_BEFORE_MS;
}

// dex:group group-id:learn group-label:"Learn"
// dex:explanation text:"Wait until 7 days before the kill date and remind the thread that the evidence review is coming."
class AwaitKillReminder implements Step<Record<string, never>> {
  public readonly inputCodec = emptyCodec;

  public getStepType(): string {
    return "AwaitKillReminder";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: LIFECYCLE_LOCKS() };
  }

  public waitFor(context: Context): Wait {
    const state = item.get(context)!;
    return Wait.anyOf(Timer.byDuration(msUntil(new Date(killReminderAt(state)).toISOString()), "kill-reminder"), events.forOne());
  }

  public execute(context: Context): StepDecision {
    if (!context.hasTimerFired() && waitsForKillReminder(item.get(context)!)) {
      return goTo(AwaitKillReminder, {});
    }
    if (!context.hasTimerFired()) {
      return goTo(AwaitKillDate, {});
    }
    const state = update(context, () => ({ killReminderSent: true }));
    const text = `The kill date of *${plain(state.title)}* is in 7 days (${state.killDate}). Reply here with \`evidence: ...\` for the keep metric: ${plain(state.keepMetric ?? "")}.`;
    enqueue(context, [{ key: `note:kill-reminder:${state.killDate}`, kind: "note", text }]);
    return goToMany(StepMovement.of(AwaitKillDate, {}), StepMovement.of(ProcessOutbox, {}));
  }
}

// dex:group group-id:learn group-label:"Learn"
// dex:explanation text:"Wait for the kill date; a changed kill date moves the wait."
class AwaitKillDate implements Step<Record<string, never>> {
  public readonly inputCodec = emptyCodec;

  public getStepType(): string {
    return "AwaitKillDate";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: LIFECYCLE_LOCKS() };
  }

  public waitFor(context: Context): Wait {
    const state = item.get(context)!;
    return Wait.anyOf(Timer.byDuration(msUntil(new Date(killDateAt(state)).toISOString()), "kill-date"), events.forOne());
  }

  public execute(context: Context): StepDecision {
    if (!context.hasTimerFired() && waitsForKillReminder(item.get(context)!)) {
      return goTo(AwaitKillReminder, {});
    }
    if (!context.hasTimerFired()) {
      return goTo(AwaitKillDate, {});
    }
    return goTo(Review, {});
  }
}

// dex:group group-id:review group-label:"Review"
// dex:explanation text:"Post the evidence review with the keep metric, what was measured, and the replies keep, extend, kill. Default is kill."
class Review implements Step<Record<string, never>> {
  public readonly inputCodec = emptyCodec;

  public getStepType(): string {
    return "Review";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: LIFECYCLE_LOCKS() };
  }

  public execute(context: Context): StepDecision {
    const state = update(context, (current) => ({
      ...enterStage("Review", "review")(current),
      round: current.round + 1,
      killDateAtReview: current.killDate,
      deadlines: { ...current.deadlines, reviewUntil: later(REVIEW_DEADLINE_MS) },
    }));
    log(context, "engine", "review-started", `Kill date ${state.killDate} reached.`);
    const review: OutboxEntry = {
      key: `review:${state.round}`,
      kind: "buttons",
      text: reviewText(state),
      topLevel: true,
      buttons: [button(ACTIONS.keep, "Keep", state, ButtonStylePrimary), button(ACTIONS.extend, "Extend once", state), button(ACTIONS.reviewKill, "Kill", state, ButtonStyleDanger)],
    };
    enqueue(context, [review, ...viewEntries(state)]);
    return goToMany(StepMovement.of(AwaitReview, {}), StepMovement.of(ProcessOutbox, {}));
  }
}

// dex:group group-id:review group-label:"Review"
// dex:explanation text:"Wait for the review decision; with none after 7 days the item is killed."
class AwaitReview implements Step<Record<string, never>> {
  public readonly inputCodec = emptyCodec;

  public getStepType(): string {
    return "AwaitReview";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: LIFECYCLE_LOCKS() };
  }

  public waitFor(context: Context): Wait {
    return Wait.anyOf(Timer.byDuration(msUntil(item.get(context)?.deadlines.reviewUntil), "review-deadline"), events.forOne());
  }

  public execute(context: Context): StepDecision {
    if (context.hasTimerFired()) {
      log(context, "engine", "kill", "No review decision within 7 days of the kill date: killed by default.");
      return goTo(Killed, {});
    }
    const event = nextEvent(context);
    const current = item.get(context)!;
    if (event?.kind !== "review" || event.round !== current.round) {
      return goTo(AwaitReview, {});
    }
    if (event.action === "keep") {
      log(context, event.by, "keep", `Kept: ${current.keepMetric ?? ""}`);
      return goTo(Scale, {});
    }
    if (event.action === "kill") {
      log(context, event.by, "kill", "Killed at the evidence review.");
      return goTo(Killed, {});
    }
    const problem = current.extendedOnce
      ? "this item was already extended once; keep or kill it"
      : !current.killDate || current.killDate === current.killDateAtReview || current.killDate <= today()
        ? "Extend once needs a new kill date first: reply `kill date: YYYY-MM-DD`"
        : undefined;
    if (problem !== undefined) {
      enqueue(context, [{ key: `note:extend-refused:${current.version}`, kind: "note", text: `${mention(event.by)}: ${problem}.` }]);
      return goToMany(StepMovement.of(AwaitReview, {}), StepMovement.of(ProcessOutbox, {}));
    }
    update(context, () => ({ extendedOnce: true, killReminderSent: false }));
    log(context, event.by, "extend", `Extended once to ${current.killDate}.`);
    return goTo(Learn, {});
  }
}

// dex:group group-id:end group-label:"Outcome"
// dex:explanation text:"Parked: wait for a `revisit` reply, which brings the item back to the gate."
class Later implements Step<Record<string, never>> {
  public readonly inputCodec = emptyCodec;

  public getStepType(): string {
    return "Later";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: LIFECYCLE_LOCKS() };
  }

  public execute(context: Context): StepDecision {
    const state = update(context, (current) => ({ ...enterStage("Later", "later")(current), pending: undefined }));
    enqueue(context, [{ key: `later:${state.round}`, kind: "buttons", text: laterText(state), buttons: [button(ACTIONS.revisit, "Revisit", state)], topLevel: false }, ...viewEntries(state)]);
    return goToMany(StepMovement.of(AwaitRevisit, {}), StepMovement.of(ProcessOutbox, {}));
  }
}

// dex:group group-id:end group-label:"Outcome"
// dex:explanation text:"Wait for a decider to revisit the parked item."
class AwaitRevisit implements Step<Record<string, never>> {
  public readonly inputCodec = emptyCodec;

  public getStepType(): string {
    return "AwaitRevisit";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: LIFECYCLE_LOCKS() };
  }

  public waitFor(): Wait {
    return Wait.anyOf(events.forOne());
  }

  public execute(context: Context): StepDecision {
    const event = nextEvent(context);
    if (event?.kind === "drop") {
      log(context, event.by, "kill", "Dropped while parked.");
      return goTo(Killed, {});
    }
    if (event?.kind !== "revisit") {
      return goTo(AwaitRevisit, {});
    }
    log(context, event.by, "revisit", "Back to the gate.");
    return goTo(Decide, {});
  }
}

// dex:group group-id:end group-label:"Outcome"
// dex:explanation text:"Scale: the item is a product commitment now; record it and complete."
class Scale implements Step<Record<string, never>> {
  public readonly inputCodec = emptyCodec;

  public getStepType(): string {
    return "Scale";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: LIFECYCLE_LOCKS() };
  }

  public execute(context: Context): StepDecision {
    const state = update(context, enterStage("Scale", "scale"));
    const decision = (decisions.get(context) ?? []).at(-1)!;
    finishing.set(context, true);
    enqueue(context, [
        { key: "note:scale", kind: "note", text: `*${plain(state.title)}* is kept: Scale. It is a product commitment now. Scale condition: ${plain(state.scaleCondition ?? "not set")}.` },
        { key: "comment:scale", kind: "comment", body: decisionComment(decision, state) },
        ...viewEntries(state),
    ]);
    return goTo(ProcessOutbox, {});
  }
}

// dex:group group-id:end group-label:"Outcome"
// dex:explanation text:"Killed: record the line for NOT-DOING.md on the issue, update the board and the thread, and complete."
class Killed implements Step<Record<string, never>> {
  public readonly inputCodec = emptyCodec;

  public getStepType(): string {
    return "Killed";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: LIFECYCLE_LOCKS() };
  }

  public execute(context: Context): StepDecision {
    const reached = item.get(context)!.stage;
    const state = update(context, (current) => ({ ...enterStage("Killed", "killed")(current), pending: undefined }));
    const last = (decisions.get(context) ?? []).filter((decision) => decision.action === "kill" || decision.action === "confirmed").at(-1);
    const why = state.verdict ? state.verdict.split(/(?<=\.)\s/)[0]! : last?.note ?? "Killed at the gate.";
    const line = notDoingLine(state, today(), reached === "Decide" ? "Decide" : reached, why);
    finishing.set(context, true);
    enqueue(context, [
        { key: "note:killed", kind: "note", text: `*${plain(state.title)}* is killed. Killing on time is a success. The NOT-DOING.md line is on the issue.` },
        { key: "comment:killed", kind: "comment", body: killedComment(state, line) },
        ...viewEntries(state),
    ]);
    return goTo(ProcessOutbox, {});
  }
}

// dex:group group-id:brief group-label:"Brief"
// dex:explanation text:"Send a brief task (write a proposal from the notes, or publish the adopted brief) to the research worker on the research machine."
class StartBriefTask implements Step<{ readonly version: number; readonly mode: "propose" | "publish" }> {
  public readonly inputCodec = jsonCodec<{ readonly version: number; readonly mode: "propose" | "publish" }>({ typeName: "BriefStart" });
  private readonly dependencies: ItemDependencies;

  public constructor(dependencies: ItemDependencies) {
    this.dependencies = dependencies;
  }

  public getStepType(): string {
    return "StartBriefTask";
  }

  public getStepOptions(): StepOptions {
    return { executeMethodTimeoutMs: 30_000, executeRetry: { maximumAttempts: 5 } };
  }

  public async execute(context: AsyncContext, start: { readonly version: number; readonly mode: "propose" | "publish" }): Promise<StepDecision> {
    const state = item.get(context)!;
    const brief = briefState.get(context) ?? EMPTY_BRIEF;
    const notes = notesLog.get(context) ?? [];
    const flow = this.dependencies.briefFlow?.();
    if (flow === undefined) {
      return deadEnd();
    }
    const task: BriefTask = {
      itemFlowId: context.flowId,
      issueNumber: state.issueNumber,
      issueUrl: state.issueUrl,
      title: state.title,
      version: start.version,
      mode: start.mode,
      body: issueBody.get(context) ?? "",
      notes,
      newNotes: Math.max(0, notes.length - brief.notesAtCurrent),
      currentBrief: brief.current?.markdown ?? "",
      fields: briefFields(state),
      verdict: state.verdict ?? "",
      researchUrl: state.researchUrl ?? "",
      ...(start.mode === "publish" ? { markdown: brief.current?.markdown ?? "" } : {}),
      language: itemLanguage(state, this.dependencies.settings),
    };
    // The research worker pulls this task queue; if it is offline the task waits for it.
    await this.dependencies.clients.get().startFlow(flow, briefFlowId(task), task, { requestId: `start-${briefFlowId(task)}`, ignoreAlreadyStarted: true, taskQueue: RESEARCH_TASK_QUEUE });
    return deadEnd();
  }
}

/** The gate fields a brief task sees, by name. */
function briefFields(state: ItemState): BriefFields {
  const fields: Record<string, string> = {};
  for (const key of ["appetite", "mvp", "keepMetric", "killDate", "scaleCondition", "horizon", "health", "buildRepository"] as const) {
    const value = state[key];
    if (value) {
      fields[key] = String(value);
    }
  }
  return fields;
}

/** The thread-edit lines that write a proposal's fields, so confirm goes through the same checks as a reply. */
export function proposalEditLines(proposed: BriefProposal["proposed"]): string {
  const labels: Record<string, string> = { appetite: "appetite", mvp: "mvp", keepMetric: "keep metric", killDate: "kill date", scaleCondition: "scale condition" };
  return Object.entries(proposed)
    .filter(([key, value]) => labels[key] !== undefined && typeof value === "string" && value.trim() !== "")
    .map(([key, value]) => `${labels[key]}: ${String(value).replace(/\s+/g, " ").trim()}`)
    .join("\n");
}

// ------------------------------------------------------------------ outbox

/** One Slack post the outbox sends. */
interface SlackPost {
  readonly channelId: string;
  readonly threadTs?: string;
  readonly text: string;
  readonly buttons?: readonly MessageButton[];
}
const slackPostCodec = jsonCodec<SlackPost>({ typeName: "SlackPost" });
const commentCodec = jsonCodec<{ readonly owner: string; readonly repository: string; readonly issueNumber: number; readonly body: string }>({ typeName: "IssueCommentRequest" });
const labelsCodec = jsonCodec<{ readonly owner: string; readonly repository: string; readonly issueNumber: number; readonly labels: readonly string[] }>({ typeName: "IssueLabelsRequest" });
/** One board request: the project and the issue. */
interface ProjectItemRequest {
  readonly owner: string;
  readonly projectNumber: number;
  readonly contentUrl: string;
}
const projectItemCodec = jsonCodec<ProjectItemRequest>({ typeName: "ProjectItemRequest" });

/** One field write: the project, the item, the field name and its value. */
interface ProjectFieldRequest {
  readonly owner: string;
  readonly projectNumber: number;
  readonly itemId: string;
  readonly fieldName: string;
  readonly value: ProjectFieldValue;
}
const projectFieldCodec = jsonCodec<ProjectFieldRequest>({ typeName: "ProjectFieldRequest" });

/** The operation input of a field write: exactly one of text, number, date, option name or clear. */
export function projectFieldInput(request: ProjectFieldRequest): SetProjectItemFieldInput {
  const base = { owner: request.owner, projectNumber: request.projectNumber, itemId: request.itemId, fieldName: request.fieldName };
  const value = request.value;
  if ("text" in value) return { ...base, text: value.text };
  if ("number" in value) return { ...base, number: value.number };
  if ("date" in value) return { ...base, date: value.date };
  if ("option" in value) return { ...base, singleSelectOptionName: value.option };
  return { ...base, clear: true };
}

/** A turn of the outbox: a Step that queued something starts it; the outbox's own Steps continue it. */
interface OutboxTurn {
  readonly continue?: boolean;
}
const turnCodec = jsonCodec<OutboxTurn>({ typeName: "OutboxTurn" });
const issueCodec = jsonCodec<{ readonly owner: string; readonly repository: string; readonly title: string; readonly body: string }>({ typeName: "BuildIssueRequest" });

// dex:group group-id:outbox group-label:"Outbox"
// dex:explanation text:"Take the next queued write, skip it when its key was already written, and send it; complete the Flow when a terminal stage drained the queue."
class ProcessOutbox implements Step<OutboxTurn> {
  public readonly inputCodec = turnCodec;
  private readonly flow: RoadmapItemFlow;

  public constructor(flow: RoadmapItemFlow) {
    this.flow = flow;
  }

  public getStepType(): string {
    return "ProcessOutbox";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [outbox.lock(), outboxCurrent.lock(), outboxActive.lock(), sentKeys.lock(), finishing.lock()] };
  }

  public execute(context: Context, turn: OutboxTurn): StepDecision {
    // A Step that queued something starts the queue; while it already runs, its own chain takes the entries.
    if (turn.continue !== true && outboxActive.get(context)) {
      return deadEnd();
    }
    outboxActive.set(context, true);
    const sent = new Set(sentKeys.get(context) ?? []);
    let queued = outbox.get(context) ?? [];
    while (queued.length > 0 && sent.has(queued[0]!.key)) {
      queued = queued.slice(1);
    }
    const [next, ...rest] = queued;
    outbox.set(context, rest);
    if (next === undefined) {
      outboxCurrent.delete(context);
      outboxActive.set(context, false);
      if (finishing.get(context)) {
        return gracefulComplete();
      }
      return deadEnd();
    }
    outboxCurrent.set(context, next);
    const state = item.get(context)!;
    const settings = this.flow.dependencies.settings;
    const repository = settings.repository;
    switch (next.kind) {
      // Plain messages: every message names the reply that works, so the engine
      // also works with a Slack app that has no Interactivity.
      case "root":
        return goTo(this.flow.postChannelNote, { channelId: settings.slackChannelId, text: rootText(state) });
      case "note":
        return state.threadTs
          ? goTo(this.flow.postThreadNote, { channelId: settings.slackChannelId, threadTs: state.threadTs, text: next.text })
          : goTo(this.flow.postChannelNote, { channelId: settings.slackChannelId, text: next.text });
      case "buttons":
        return next.topLevel || !state.threadTs
          ? goTo(this.flow.postChannelNote, { channelId: settings.slackChannelId, text: next.text })
          : goTo(this.flow.postThreadNote, { channelId: settings.slackChannelId, threadTs: state.threadTs, text: next.text });
      case "comment":
        return goTo(this.flow.commentOnIssue, { owner: repository.owner, repository: repository.name, issueNumber: state.issueNumber, body: next.body });
      case "labels":
        return goTo(this.flow.replaceLabels, { owner: repository.owner, repository: repository.name, issueNumber: state.issueNumber, labels: labelsFor(state.labels, state.stage) });
      case "build-issue": {
        const [owner, name] = (state.buildRepository ?? "").split("/") as [string, string];
        return goTo(this.flow.createBuildIssue, { owner, repository: name, title: `Build to learn: ${state.title}`.slice(0, 256), body: buildIssueBody(state) });
      }
      case "board":
        return goTo(PlanBoardSync, {});
      case "report":
        return goTo(ReportToSchedule, {});
    }
  }
}

function markSent(context: Context): void {
  const current = outboxCurrent.get(context);
  if (current !== undefined) {
    sentKeys.set(context, remember(sentKeys.get(context), current.key));
  }
}

// dex:group group-id:outbox group-label:"Outbox"
// dex:explanation text:"Record that the write happened and take the next one."
class RecordSent implements Step<MutationResult<unknown>> {
  public getStepType(): string {
    return "RecordSent";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [sentKeys.lock()] };
  }

  public execute(context: Context): StepDecision {
    markSent(context);
    return goTo(ProcessOutbox, { continue: true });
  }
}

// dex:group group-id:outbox group-label:"Outbox"
// dex:explanation text:"Keep the Slack timestamp of a top-level message: the item's thread, or a gate whose thread replies also reach the item."
class RecordPosted implements Step<MutationResult<PostMessageOutput>> {
  public getStepType(): string {
    return "RecordPosted";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [sentKeys.lock(), item.lock(), outbox.lock()] };
  }

  public execute(context: Context, result: MutationResult<PostMessageOutput>): StepDecision {
    markSent(context);
    const current = outboxCurrent.get(context);
    const timestamp = result.value?.message?.timestamp;
    const topLevel = current?.kind === "root" || (current?.kind === "buttons" && (current.topLevel || !item.get(context)?.threadTs));
    if (timestamp && topLevel) {
      const latest = item.get(context)!;
      const state: ItemState = {
        ...latest,
        ...(current?.kind === "root" || !latest.threadTs ? { threadTs: timestamp } : {}),
        threads: [...latest.threads.filter((ts) => ts !== timestamp), timestamp],
        version: latest.version + 1,
      };
      item.set(context, state);
      // The schedule learns the new thread, so replies in it reach this item.
      const queued = outbox.get(context) ?? [];
      if (!queued.some((entry) => entry.kind === "report")) {
        outbox.set(context, [...queued, { key: `report:${state.version}`, kind: "report" }]);
      }
    }
    return goTo(ProcessOutbox, { continue: true });
  }
}

// dex:group group-id:outbox group-label:"Outbox"
// dex:explanation text:"Link the new build issue in the item's thread."
class RecordBuildIssue implements Step<MutationResult<CreatedIssue>> {
  public getStepType(): string {
    return "RecordBuildIssue";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [sentKeys.lock(), outbox.lock()] };
  }

  public execute(context: Context, result: MutationResult<CreatedIssue>): StepDecision {
    markSent(context);
    const url = result.value?.url;
    if (url) {
      outbox.set(context, [{ key: `note:build-issue:${url}`, kind: "note", text: `Build issue: <${url}|${result.value.owner}/${result.value.repository}#${result.value.number}>` }, ...(outbox.get(context) ?? [])]);
    }
    return goTo(ProcessOutbox, { continue: true });
  }
}

// dex:group group-id:outbox group-label:"Outbox"
// dex:explanation text:"Record a write that failed or may have happened, never send it again, and take the next one."
class RecordWriteFailure implements Step<MutationResult<unknown>> {
  public getStepType(): string {
    return "RecordWriteFailure";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [sentKeys.lock(), outboxFailures.lock()] };
  }

  public execute(context: Context, result: MutationResult<unknown>): StepDecision {
    // An uncertain write may have happened: it is marked written, so it never posts twice.
    markSent(context);
    const current = outboxCurrent.get(context);
    const failure = `${now()} ${current?.kind ?? "?"} ${current?.key ?? "?"}: ${result.branch}${result.failure ? ` (${result.failure.kind}: ${result.failure.message})` : ""}`;
    outboxFailures.set(context, [...(outboxFailures.get(context) ?? []), failure.slice(0, 500)].slice(-50));
    return goTo(ProcessOutbox, { continue: true });
  }
}

/** One field the board sync still has to write. */
interface BoardWrite {
  readonly fieldName: string;
  readonly value: ProjectFieldValue;
}

/** Records a board problem in the decision log, which the weekly digest lists, and queues the schedule's summary. */
function logBoardProblem(context: Context, note: string): void {
  log(context, "engine", "board", note);
  const state = item.get(context)!;
  const queued = outbox.get(context) ?? [];
  outbox.set(context, [...queued, { key: `report:${state.version}:board:${(decisions.get(context) ?? []).length}`, kind: "report" }]);
}

// dex:group group-id:board group-label:"Board"
// dex:explanation text:"Plan the board sync: the Roadmap project fields whose shown value differs from what the Flow last wrote, skipping a value the board already refused and an item whose sync is paused."
class PlanBoardSync implements Step<Record<string, never>> {
  public readonly inputCodec = emptyCodec;
  private readonly flow: RoadmapItemFlow;

  public constructor(flow: RoadmapItemFlow) {
    this.flow = flow;
  }

  public getStepType(): string {
    return "PlanBoardSync";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [sentKeys.lock(), boardPending.lock(), boardState.lock()] };
  }

  public execute(context: Context): StepDecision {
    const board = boardState.get(context) ?? EMPTY_BOARD;
    if (!this.flow.dependencies.settings.projectSyncEnabled || (board.pausedUntil !== undefined && Date.parse(board.pausedUntil) > Date.now())) {
      markSent(context);
      return goTo(ProcessOutbox, { continue: true });
    }
    const state = item.get(context)!;
    const writes: BoardWrite[] = boardFields(state)
      .filter(([fieldName, value]) => board.shown[fieldName] !== shownValue(value) && board.refused[fieldName] !== shownValue(value))
      .map(([fieldName, value]) => ({ fieldName, value }));
    boardPending.set(context, writes);
    if (board.itemId === undefined) {
      const { owner, number } = this.flow.dependencies.settings.project;
      return goTo(this.flow.addProjectItem, { owner, projectNumber: number, contentUrl: state.issueUrl });
    }
    return goTo(NextBoardField, {});
  }
}

// dex:group group-id:board group-label:"Board"
// dex:explanation text:"Remember the board item of the issue, once, then write the fields."
class RecordProjectItem implements Step<MutationResult<AddedProjectItem>> {
  public getStepType(): string {
    return "RecordProjectItem";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [boardState.lock()] };
  }

  public execute(context: Context, result: MutationResult<AddedProjectItem>): StepDecision {
    const board = boardState.get(context) ?? EMPTY_BOARD;
    boardState.set(context, { ...board, itemId: result.value.itemId, projectId: result.value.projectId });
    return goTo(NextBoardField, {});
  }
}

// dex:group group-id:board group-label:"Board"
// dex:explanation text:"Write the next planned field to the board, or finish the sync and take the next outbox entry."
class NextBoardField implements Step<Record<string, never>> {
  public readonly inputCodec = emptyCodec;
  private readonly flow: RoadmapItemFlow;

  public constructor(flow: RoadmapItemFlow) {
    this.flow = flow;
  }

  public getStepType(): string {
    return "NextBoardField";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [sentKeys.lock(), boardPending.lock(), boardState.lock()] };
  }

  public execute(context: Context): StepDecision {
    const [next, ...rest] = boardPending.get(context) ?? [];
    const board = boardState.get(context) ?? EMPTY_BOARD;
    const itemId = board.itemId;
    if (next === undefined || itemId === undefined) {
      boardPending.set(context, []);
      markSent(context);
      return goTo(ProcessOutbox, { continue: true });
    }
    boardPending.set(context, rest);
    boardState.set(context, { ...board, current: next });
    const { owner, number } = this.flow.dependencies.settings.project;
    return goTo(this.flow.setProjectField, { owner, projectNumber: number, itemId, fieldName: next.fieldName, value: next.value });
  }
}

// dex:group group-id:board group-label:"Board"
// dex:explanation text:"Remember the value the board now shows, so the next sync skips an unchanged field."
class RecordBoardField implements Step<MutationResult<UpdatedProjectItemField>> {
  public getStepType(): string {
    return "RecordBoardField";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [boardState.lock()] };
  }

  public execute(context: Context, result: MutationResult<UpdatedProjectItemField>): StepDecision {
    const board = boardState.get(context) ?? EMPTY_BOARD;
    const written = boardCurrent(context);
    if (written !== undefined) {
      const { [written.fieldName]: _cleared, ...refused } = board.refused;
      boardState.set(context, { ...board, shown: { ...board.shown, [written.fieldName]: shownValue(written.value) }, refused });
    }
    return goTo(NextBoardField, {});
  }
}

// dex:group group-id:board group-label:"Board"
// dex:explanation text:"The board has no such field, no such option, or a field of another type: note it in the decision log and the digest, never retry that value, and write the next field."
class RecordBoardFieldProblem implements Step<MutationResult<UpdatedProjectItemField>> {
  public getStepType(): string {
    return "RecordBoardFieldProblem";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [boardState.lock(), decisions.lock(), outbox.lock()] };
  }

  public execute(context: Context, result: MutationResult<UpdatedProjectItemField>): StepDecision {
    const written = boardCurrent(context);
    if (written !== undefined) {
      const board = boardState.get(context) ?? EMPTY_BOARD;
      boardState.set(context, { ...board, refused: { ...board.refused, [written.fieldName]: shownValue(written.value) } });
      const reason = result.branch === "optionNotFound" ? "has no option" : result.branch === "fieldTypeMismatch" ? "is another type of field than" : "has no field for";
      logBoardProblem(context, `The Roadmap project ${reason} ${written.fieldName} "${shownValue(written.value)}" (${result.branch}); the field stays unsynced until it is fixed on the board or the value changes.`);
    }
    return goTo(NextBoardField, {});
  }
}

// dex:group group-id:board group-label:"Board"
// dex:explanation text:"The projects connection lacks the scope or was revoked: note it and pause the item's board sync for a day."
class PauseBoardSync implements Step<MutationResult<unknown>> {
  public getStepType(): string {
    return "PauseBoardSync";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [boardState.lock(), boardPending.lock(), decisions.lock(), outbox.lock(), sentKeys.lock()] };
  }

  public execute(context: Context, result: MutationResult<unknown>): StepDecision {
    const board = boardState.get(context) ?? EMPTY_BOARD;
    const pausedUntil = later(BOARD_PAUSE_MS);
    boardState.set(context, { ...board, pausedUntil });
    boardPending.set(context, []);
    logBoardProblem(context, `Board sync paused until ${pausedUntil}: GitHub answered ${result.branch} for the roadmap-github-projects connection (it needs the github-oauth-projects method with the project and repo scopes).`);
    markSent(context);
    return goTo(ProcessOutbox, { continue: true });
  }
}

// dex:group group-id:board group-label:"Board"
// dex:explanation text:"GitHub refused or could not answer a board write: record it; the next change writes the board again."
class RecordBoardWriteFailure implements Step<MutationResult<unknown>> {
  public getStepType(): string {
    return "RecordBoardWriteFailure";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [boardState.lock(), boardPending.lock(), outboxFailures.lock(), sentKeys.lock()] };
  }

  public execute(context: Context, result: MutationResult<unknown>): StepDecision {
    const board = boardState.get(context) ?? EMPTY_BOARD;
    // A board item that is gone (removed by hand) is added again at the next sync.
    if (result.branch === "notFound") {
      const { itemId: _gone, ...rest } = board;
      boardState.set(context, { ...rest, shown: {} });
    }
    boardPending.set(context, []);
    outboxFailures.set(context, [...(outboxFailures.get(context) ?? []), `${now()} board: ${result.branch}${result.failure ? ` (${result.failure.message})` : ""}`.slice(0, 500)].slice(-50));
    markSent(context);
    return goTo(ProcessOutbox, { continue: true });
  }
}

/** The field write in flight: the last one NextBoardField took, kept on the item's board state. */
function boardCurrent(context: Context): BoardWrite | undefined {
  return boardState.get(context)?.current;
}

// dex:group group-id:outbox group-label:"Outbox"
// dex:explanation text:"Send the item's summary (stage, fields, decisions, threads) to the schedule, which builds the digests from it."
class ReportToSchedule implements Step<Record<string, never>> {
  public readonly inputCodec = emptyCodec;
  private readonly dependencies: ItemDependencies;

  public constructor(dependencies: ItemDependencies) {
    this.dependencies = dependencies;
  }

  public getStepType(): string {
    return "ReportToSchedule";
  }

  public getStepOptions(): StepOptions {
    return { executeMethodTimeoutMs: 30_000, executeRetry: { maximumAttempts: 10 }, executeLockAttributes: [sentKeys.lock()] };
  }

  public async execute(context: AsyncContext): Promise<StepDecision> {
    markSent(context);
    const summary = summaryOf(item.get(context)!, decisions.get(context) ?? []);
    try {
      await this.dependencies.report(this.dependencies.clients.get(), summary);
    } catch (error) {
      // Without a running schedule (a test, or before the first start) there is nobody to tell.
      if (!(error instanceof FlowNotActiveOrNotFoundError)) {
        throw error;
      }
    }
    return goTo(ProcessOutbox, { continue: true });
  }
}

async function stopQuietly(clients: DexClientHolder, flowId: string, reason: string): Promise<void> {
  try {
    await clients.get().stopFlow(flowId, { type: StopType.CANCEL, reason: `Roadmap engine: ${reason}` });
  } catch (error) {
    if (!(error instanceof FlowNotActiveOrNotFoundError)) {
      throw error;
    }
  }
}

// ------------------------------------------------------------------ RPC inputs

/** A button click, as the buttonClicked Trigger delivers it. */
export interface ClickInput {
  readonly eventId: string;
  readonly actionId: string;
  readonly userId: string;
  readonly value: string;
}

/** A reply in one of the item's threads, as the threadReplyCreated Trigger delivers it. */
export interface ReplyInput {
  readonly eventId: string;
  readonly userId: string;
  readonly text: string;
}

export interface Acceptance {
  readonly accepted: boolean;
  readonly duplicate?: boolean;
  readonly reason?: string;
}

/** Every command a reply can start with, longest first so `skip deep research` wins over `skip`. */
const COMMAND_WORDS = ["skip deep research", "start research", "change scope", "extend once", "not now", "research", "approve", "revisit", "confirm", "extend", "brief", "skip", "kill", "veto", "keep"] as const;
export type CommandWord = (typeof COMMAND_WORDS)[number];

/** What follows a command and starts its context: a line break, a dash, a colon, a comma, a semicolon or a full stop. */
const CONTEXT_SEPARATOR = /^[ \t]*(?:\r?\n|[-–—:,;.!。！，：；])/;

/**
 * A reply that starts with a command: the command alone (case, leading
 * mentions and trailing full stops aside), or the command, a separator and
 * context, such as `change scope - Reddit and HN first`. The context is
 * returned as typed. A space alone does not separate, so discussion such as
 * "kill switch" or "research shows" is never a command; `kill:` and `keep:`
 * stay the field edits they are (kill date, keep metric).
 */
export function parseCommand(text: string): { readonly word: CommandWord; readonly context: string } | undefined {
  const rest = text.replace(/^\s*(?:<@[A-Z0-9]+>\s*)*/, "");
  const lower = rest.toLowerCase();
  for (const word of COMMAND_WORDS) {
    if (!lower.startsWith(word)) {
      continue;
    }
    const tail = rest.slice(word.length);
    if (/^[\s.!。！]*$/.test(tail)) {
      return { word, context: "" };
    }
    if ((word === "kill" || word === "keep") && /^\s*[:=]/.test(tail)) {
      return undefined;
    }
    if (CONTEXT_SEPARATOR.test(tail)) {
      return { word, context: tail.replace(/^[ \t]*[-–—:,;.!。！，：；]*\s*/, "").trimEnd() };
    }
  }
  return undefined;
}

/**
 * The decision a reply names, as a button would: Slack apps without
 * Interactivity (such as a TeamSpace's shared platform app) never deliver clicks,
 * so every button has a text form. Returns the action ID for the item's phase;
 * the reply may carry context after the command (see `parseCommand`).
 */
export function commandAction(text: string, phase: string): ActionId | undefined {
  const parsed = parseCommand(text);
  return parsed === undefined ? undefined : commandWordAction(parsed.word, phase);
}

function commandWordAction(word: CommandWord, phase: string): ActionId | undefined {
  switch (word) {
    case "start research":
    case "research":
      return ACTIONS.research;
    case "skip deep research":
    case "skip":
      return ACTIONS.skipDeep;
    case "approve":
      return ACTIONS.approve;
    case "change scope":
      return ACTIONS.changeScope;
    case "not now":
      return ACTIONS.notNow;
    case "kill":
      return phase === "review" ? ACTIONS.reviewKill : ACTIONS.kill;
    case "veto":
      return ACTIONS.veto;
    case "keep":
      return ACTIONS.keep;
    case "extend":
    case "extend once":
      return ACTIONS.extend;
    case "revisit":
      return ACTIONS.revisit;
    default:
      return undefined;
  }
}

/**
 * A command of the item's phase followed by a space and more words, such as
 * "change scope we are building...": not applied (a space does not separate
 * context), but worth a hint rather than silence.
 */
export function commandWithoutSeparator(text: string, phase: string): string | undefined {
  const words = text
    .replace(/^\s*(?:<@[A-Z0-9]+>\s*)*/, "")
    .toLowerCase()
    .replace(/^(kill date|keep metric|scale condition)\b.*/s, "");
  return (PHASE_COMMANDS[phase] ?? []).find((command) => new RegExp(`^${command} +[a-z0-9]`).test(words));
}

/** The one-word commands each phase takes, as a decider types them. */
const PHASE_COMMANDS: Readonly<Record<string, readonly string[]>> = {
  idea: ["research", "kill"],
  "deep-research": ["skip"],
  decide: ["approve", "change scope", "not now", "kill"],
  veto: ["veto"],
  review: ["keep", "extend", "kill"],
  later: ["revisit", "kill"],
};

function editDistance(left: string, right: string): number {
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let i = 1; i <= left.length; i++) {
    const current = [i];
    for (let j = 1; j <= right.length; j++) {
      current[j] = Math.min(previous[j]! + 1, current[j - 1]! + 1, previous[j - 1]! + (left[i - 1] === right[j - 1] ? 0 : 1));
    }
    previous = current;
  }
  return previous[right.length]!;
}

/**
 * The command a short reply most likely meant, when it is not one exactly:
 * a typo (aprove) or a command inside a few words (let's kill it). Only the
 * commands the item's phase takes count, and a reply that could mean two, or
 * reads as a negation (don't kill it), names none. It only suggests: nothing
 * is applied until the decider replies with the command itself.
 */
export function nearMissCommand(text: string, phase: string): string | undefined {
  const commands = PHASE_COMMANDS[phase] ?? [];
  const words = text
    .replace(/<@[A-Z0-9]+>/g, " ")
    .toLowerCase()
    .replace(/kill date|keep metric|scale condition/g, " ")
    .replace(/[^a-z' ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (words === "" || words.split(" ").length > 6) {
    return undefined;
  }
  const typo = commands.filter((command) => editDistance(words, command) <= (command.length <= 5 ? 1 : 2));
  if (typo.length === 1) {
    return typo[0];
  }
  if (typo.length > 1) {
    return undefined;
  }
  const negated = /\b(don't|dont|do not|never|no|not yet|shouldn't|wouldn't)\b/.test(words.replace(/\bnot now\b/g, ""));
  if (negated) {
    return undefined;
  }
  const inside = commands.filter((command) => new RegExp(`\\b${command}\\b`).test(words));
  return inside.length === 1 ? inside[0] : undefined;
}

/** What the click of each button asks for, in which phase. */
function clickEvent(state: ItemState, input: ClickInput, round: number): { readonly event: ItemEvent } | { readonly reason: string } {
  const by = input.userId;
  const sameRound = round === state.round;
  switch (input.actionId) {
    case ACTIONS.research:
      return state.phase === "idea" ? { event: { kind: "research-requested", by } } : { reason: "research already started" };
    case ACTIONS.skipDeep:
      return state.phase === "deep-research" ? { event: { kind: "skip-deep", by } } : { reason: "deep research is not running" };
    case ACTIONS.approve:
    case ACTIONS.changeScope:
    case ACTIONS.notNow:
    case ACTIONS.kill: {
      // An idea nobody researched yet, or a parked item, is dropped at once; at the gate a kill waits out the veto window.
      if (input.actionId === ACTIONS.kill && (state.phase === "idea" || state.phase === "later")) {
        return { event: { kind: "drop", by } };
      }
      if (input.actionId === ACTIONS.kill && state.phase !== "decide") {
        return { reason: "kill works on an idea, at the gate, at the review or on a parked item; wait for the gate" };
      }
      if (state.phase !== "decide" || !sameRound) {
        return { reason: "this gate is no longer open" };
      }
      const action = input.actionId === ACTIONS.approve ? "approve" : input.actionId === ACTIONS.changeScope ? "change-scope" : input.actionId === ACTIONS.notNow ? "not-now" : "kill";
      return { event: { kind: "decision", action, by, round } };
    }
    case ACTIONS.veto:
      if (state.phase !== "veto" || !sameRound) {
        return { reason: "the veto window is closed" };
      }
      return state.pending?.by === by ? { reason: "the decider who decided cannot veto their own decision" } : { event: { kind: "veto", by, round } };
    case ACTIONS.keep:
    case ACTIONS.extend:
    case ACTIONS.reviewKill: {
      if (state.phase !== "review" || !sameRound) {
        return { reason: "this review is no longer open" };
      }
      const action = input.actionId === ACTIONS.keep ? "keep" : input.actionId === ACTIONS.extend ? "extend" : "kill";
      return { event: { kind: "review", action, by, round } };
    }
    case ACTIONS.revisit:
      return state.phase === "later" ? { event: { kind: "revisit", by } } : { reason: "the item is not parked" };
    default:
      return { reason: "unknown button" };
  }
}

/** Applies thread edits to the state; returns the changed state and a line per applied edit. */
function applyEdits(state: ItemState, edits: readonly FieldEdit[]): { readonly state: ItemState; readonly lines: string[]; readonly killDateChanged: boolean } {
  let next: ItemState = state;
  const lines: string[] = [];
  let killDateChanged = false;
  for (const edit of edits) {
    if (edit.field === "evidence") {
      next = { ...next, evidence: [...next.evidence, edit.value].slice(-30) };
      lines.push(`evidence: ${edit.value}`);
      continue;
    }
    if (next[edit.field] === edit.value) {
      continue;
    }
    killDateChanged ||= edit.field === "killDate";
    next = { ...next, [edit.field]: edit.value };
    lines.push(`${edit.field}: ${edit.value}`);
  }
  return { state: next, lines, killDateChanged };
}

/**
 * One roadmap item, FlowID item-<issue number>: Intake, research, the gate
 * with its veto window, Learn until the kill date, the evidence review, and
 * the outcome. Dex holds the stage, fields and decision log; GitHub (comments,
 * labels, the board) and Slack are views the outbox writes.
 */
export class RoadmapItemFlow implements Flow<ItemStart> {
  public readonly dependencies: ItemDependencies;
  private readonly intake: Intake;
  private readonly waitForResearch = new WaitForResearch();
  private readonly quickScan: QuickScan;
  private readonly awaitQuickScan: AwaitQuickScan;
  private readonly deepResearch: DeepResearch;
  private readonly startBriefTask: StartBriefTask;
  private readonly awaitResearch: AwaitResearch;
  private readonly decide: Decide;
  private readonly awaitDecision: AwaitDecision;
  private readonly vetoWindow = new VetoWindow();
  private readonly learn = new Learn();
  private readonly awaitKillReminder = new AwaitKillReminder();
  private readonly awaitKillDate = new AwaitKillDate();
  private readonly review = new Review();
  private readonly awaitReview = new AwaitReview();
  private readonly later = new Later();
  private readonly awaitRevisit = new AwaitRevisit();
  private readonly scale = new Scale();
  private readonly killed = new Killed();
  private readonly processOutbox: ProcessOutbox;
  private readonly recordSent = new RecordSent();
  private readonly recordPosted = new RecordPosted();
  private readonly recordBuildIssue = new RecordBuildIssue();
  private readonly recordWriteFailure = new RecordWriteFailure();
  private readonly planBoardSync: PlanBoardSync;
  private readonly nextBoardField: NextBoardField;
  private readonly recordProjectItem = new RecordProjectItem();
  private readonly recordBoardField = new RecordBoardField();
  private readonly recordBoardFieldProblem = new RecordBoardFieldProblem();
  private readonly pauseBoardSync = new PauseBoardSync();
  private readonly recordBoardWriteFailure = new RecordBoardWriteFailure();
  public readonly addProjectItem;
  public readonly setProjectField;
  private readonly reportToSchedule: ReportToSchedule;
  public readonly postThreadNote;
  public readonly postChannelNote;
  public readonly commentOnIssue;
  public readonly replaceLabels;
  public readonly createBuildIssue;

  public constructor(dependencies: ItemDependencies) {
    this.dependencies = dependencies;
    this.quickScan = new QuickScan(dependencies);
    this.awaitQuickScan = new AwaitQuickScan(dependencies);
    this.deepResearch = new DeepResearch(dependencies);
    this.startBriefTask = new StartBriefTask(dependencies);
    this.intake = new Intake(dependencies);
    this.awaitResearch = new AwaitResearch(dependencies);
    this.decide = new Decide(dependencies);
    this.awaitDecision = new AwaitDecision(dependencies);
    this.processOutbox = new ProcessOutbox(this);
    this.planBoardSync = new PlanBoardSync(this);
    this.nextBoardField = new NextBoardField(this);
    this.addProjectItem = newAddProjectItemStep<ProjectItemRequest>({
      stepType: "AddProjectItem",
      annotations: { groupId: "board", groupLabel: "Board", explanation: "Add the issue to the Roadmap project; GitHub answers the existing item when it is already there." },
      connectionName: GITHUB_PROJECTS_CONNECTION,
      connection: dependencies.githubProjects,
      inputCodec: projectItemCodec,
      mapToOperationInput: (input) => ({ owner: input.owner, projectNumber: input.projectNumber, contentUrl: input.contentUrl }),
      added: this.recordProjectItem,
      insufficientScope: this.pauseBoardSync,
      authorizationRevoked: this.pauseBoardSync,
      notFound: this.recordBoardWriteFailure,
      providerRejected: this.recordBoardWriteFailure,
      defect: this.recordBoardWriteFailure,
    });
    this.setProjectField = newSetProjectItemFieldStep<ProjectFieldRequest>({
      stepType: "SetProjectField",
      annotations: { groupId: "board", groupLabel: "Board", explanation: "Write one field of the item on the Roadmap project, by field name." },
      connectionName: GITHUB_PROJECTS_CONNECTION,
      connection: dependencies.githubProjects,
      inputCodec: projectFieldCodec,
      mapToOperationInput: (input) => projectFieldInput(input),
      updated: this.recordBoardField,
      fieldNotFound: this.recordBoardFieldProblem,
      optionNotFound: this.recordBoardFieldProblem,
      fieldTypeMismatch: this.recordBoardFieldProblem,
      insufficientScope: this.pauseBoardSync,
      authorizationRevoked: this.pauseBoardSync,
      notFound: this.recordBoardWriteFailure,
      providerRejected: this.recordBoardWriteFailure,
      defect: this.recordBoardWriteFailure,
    });
    this.reportToSchedule = new ReportToSchedule(dependencies);
    this.postThreadNote = newPostThreadReplyStep<SlackPost>({
      stepType: "PostThreadNote",
      annotations: { groupId: "outbox", groupLabel: "Outbox", explanation: "Post a note in the item's thread." },
      connectionName: SLACK_CONNECTION,
      connection: dependencies.slack,
      inputCodec: slackPostCodec,
      mapToOperationInput: (input) => ({ channelId: input.channelId, threadTimestamp: input.threadTs ?? "", text: input.text }),
      sent: this.recordSent,
      providerRejected: this.recordWriteFailure,
      uncertain: this.recordWriteFailure,
      defect: this.recordWriteFailure,
    });
    this.postChannelNote = newPostChannelMessageStep<SlackPost>({
      stepType: "PostChannelNote",
      annotations: { groupId: "outbox", groupLabel: "Outbox", explanation: "Post a top-level message in #roadmap: the item's thread, a gate or a review; keep its timestamp so replies reach the item." },
      connectionName: SLACK_CONNECTION,
      connection: dependencies.slack,
      inputCodec: slackPostCodec,
      mapToOperationInput: (input) => ({ channelId: input.channelId, text: input.text }),
      sent: this.recordPosted,
      providerRejected: this.recordWriteFailure,
      uncertain: this.recordWriteFailure,
      defect: this.recordWriteFailure,
    });
    this.commentOnIssue = newCreateIssueCommentStep({
      stepType: "CommentOnIssue",
      annotations: { groupId: "outbox", groupLabel: "Outbox", explanation: "Record a decision as a comment on the item's issue." },
      connectionName: GITHUB_CONNECTION,
      connection: dependencies.github,
      inputCodec: commentCodec,
      mapToOperationInput: (input) => ({ owner: input.owner, repository: input.repository, issueNumber: input.issueNumber, body: input.body }),
      created: this.recordSent,
      uncertain: this.recordWriteFailure,
      insufficientScope: this.recordWriteFailure,
      authorizationRevoked: this.recordWriteFailure,
      notFound: this.recordWriteFailure,
      providerRejected: this.recordWriteFailure,
      defect: this.recordWriteFailure,
    });
    this.replaceLabels = newReplaceIssueLabelsStep({
      stepType: "SetStageLabel",
      annotations: { groupId: "outbox", groupLabel: "Outbox", explanation: "Keep one stage label on the issue, such as stage:decide, beside its other labels." },
      connectionName: GITHUB_CONNECTION,
      connection: dependencies.github,
      inputCodec: labelsCodec,
      mapToOperationInput: (input) => ({ owner: input.owner, repository: input.repository, issueNumber: input.issueNumber, labels: [...input.labels] }),
      replaced: this.recordSent,
      invalidResponse: this.recordWriteFailure,
      insufficientScope: this.recordWriteFailure,
      authorizationRevoked: this.recordWriteFailure,
      notFound: this.recordWriteFailure,
      providerRejected: this.recordWriteFailure,
      defect: this.recordWriteFailure,
    });
    this.createBuildIssue = newCreateIssueStep({
      stepType: "CreateBuildIssue",
      annotations: { groupId: "outbox", groupLabel: "Outbox", explanation: "File the build issue in the repository the gate named, linked to the bet." },
      connectionName: GITHUB_CONNECTION,
      connection: dependencies.github,
      inputCodec: issueCodec,
      mapToOperationInput: (input) => ({ owner: input.owner, repository: input.repository, title: input.title, body: input.body, labels: ["experimental"] }),
      created: this.recordBuildIssue,
      uncertain: this.recordWriteFailure,
      insufficientScope: this.recordWriteFailure,
      authorizationRevoked: this.recordWriteFailure,
      notFound: this.recordWriteFailure,
      providerRejected: this.recordWriteFailure,
      defect: this.recordWriteFailure,
    });
  }

  public getFlowType(): string {
    return "RoadmapItemFlow";
  }

  public getSteps(): StepList<ItemStart> {
    return StepList.startStep(this.intake).otherSteps(
      this.waitForResearch,
      this.quickScan,
      this.awaitQuickScan,
      this.deepResearch,
      this.awaitResearch,
      this.startBriefTask,
      this.decide,
      this.awaitDecision,
      this.vetoWindow,
      this.learn,
      this.awaitKillReminder,
      this.awaitKillDate,
      this.review,
      this.awaitReview,
      this.later,
      this.awaitRevisit,
      this.scale,
      this.killed,
      this.processOutbox,
      this.postThreadNote,
      this.postChannelNote,
      this.commentOnIssue,
      this.replaceLabels,
      this.createBuildIssue,
      this.recordSent,
      this.recordPosted,
      this.recordBuildIssue,
      this.recordWriteFailure,
      this.planBoardSync,
      this.addProjectItem,
      this.recordProjectItem,
      this.nextBoardField,
      this.setProjectField,
      this.recordBoardField,
      this.recordBoardFieldProblem,
      this.pauseBoardSync,
      this.recordBoardWriteFailure,
      this.reportToSchedule,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [item, decisions, issueBody, outbox, outboxCurrent, outboxActive, sentKeys, handledEvents, finishing, outboxFailures, boardState, boardPending, notesLog, briefState],
      channels: [events],
    };
  }

  /** The Slack bindings Dex Web configures: the #roadmap channel for clicks and for thread replies. */
  public getConnectorTriggerBindings() {
    return [
      defineButtonClickedTriggerBinding({
        connectionName: SLACK_CONNECTION,
        bindingName: SLACK_BUTTON_BINDING,
        configurationUI: {
          units: [
            {
              id: "channel",
              unitId: "channelPicker",
              label: "Roadmap channel",
              description: "Select #roadmap: the engine reads clicks on its gate, veto and review buttons there. Who may decide is the ROADMAP_DECIDERS setting.",
              required: true,
              bindings: [{ port: "channelId", jsonPointer: "/channelId" }],
            },
          ],
        },
      }),
      defineThreadReplyCreatedTriggerBinding({
        connectionName: SLACK_CONNECTION,
        bindingName: SLACK_REPLY_BINDING,
        configurationUI: {
          units: [
            {
              id: "channel",
              unitId: "channelPicker",
              label: "Roadmap channel",
              description: "Select #roadmap: replies in an item's threads edit its fields, such as kill date: 2027-02-15.",
              required: true,
              bindings: [{ port: "channelId", jsonPointer: "/channelId" }],
            },
            {
              id: "deciders",
              unitId: "memberPicker",
              label: "Deciders who may edit",
              description: "Select the deciders, the same members as ROADMAP_DECIDERS: only their replies reach the items.",
              required: true,
              bindings: [{ port: "memberIds", jsonPointer: "/threadReplyMatcher/posterUserIds" }],
            },
          ],
        },
      }),
      defineChannelThreadCreatedTriggerBinding({
        connectionName: SLACK_CONNECTION,
        bindingName: SLACK_IDEA_BINDING,
        configurationUI: {
          units: [
            {
              id: "channel",
              unitId: "channelPicker",
              label: "Roadmap channel",
              description: "Select #roadmap: a top-level message that starts with idea: files a new bet, and the message becomes its thread.",
              required: true,
              bindings: [{ port: "channelId", jsonPointer: "/channelId" }],
            },
            {
              id: "deciders",
              unitId: "memberPicker",
              label: "Deciders who may add ideas",
              description: "Select the deciders, the same members as ROADMAP_DECIDERS: only their idea: messages file a bet.",
              required: true,
              bindings: [{ port: "memberIds", jsonPointer: "/threadTriggerMatcher/posterUserIds" }],
            },
          ],
        },
      }),
    ];
  }

  /** A click on one of the item's buttons. Only an allowed decider's click in the current phase and round counts. */
  public receiveClick(context: Context, input: ClickInput): RPCResult<Acceptance> {
    const handled = handledEvents.get(context) ?? [];
    if (handled.includes(input.eventId)) {
      return { output: { accepted: false, duplicate: true } };
    }
    handledEvents.set(context, remember(handled, input.eventId));
    if (!this.dependencies.settings.deciders.includes(input.userId)) {
      return { output: { accepted: false, reason: "only the deciders listed in ROADMAP_DECIDERS decide" } };
    }
    const parsed = parseButtonValue(input.value);
    const state = item.get(context);
    if (parsed === undefined || parsed.flowId !== context.flowId || state === undefined) {
      return { output: { accepted: false, reason: "the button belongs to another item" } };
    }
    const outcome = clickEvent(state, input, parsed.round);
    if ("reason" in outcome) {
      return { output: { accepted: false, reason: outcome.reason } };
    }
    events.publish(context, outcome.event);
    return { output: { accepted: true } };
  }

  /** A reply in the item's thread: "field: value" lines from an allowed decider edit the gate fields or add evidence. */
  public receiveThreadReply(context: Context, input: ReplyInput): RPCResult<Acceptance & { readonly applied?: readonly string[] }> {
    const handled = handledEvents.get(context) ?? [];
    if (handled.includes(input.eventId)) {
      return { output: { accepted: false, duplicate: true } };
    }
    handledEvents.set(context, remember(handled, input.eventId));
    const state = item.get(context);
    if (state === undefined || !this.dependencies.settings.deciders.includes(input.userId)) {
      return { output: { accepted: false, reason: "only the deciders listed in ROADMAP_DECIDERS edit fields" } };
    }
    if (state.phase === "killed" || state.phase === "scale") {
      return { output: { accepted: false, reason: "the item is closed" } };
    }
    const pasted = parseNotes(input.text);
    if (pasted !== undefined) {
      const notes = [...(notesLog.get(context) ?? []), { at: now(), by: input.userId, text: pasted.slice(0, 30_000) }].slice(-100);
      notesLog.set(context, notes);
      log(context, input.userId, "notes", `Notes added (${pasted.length} characters).`);
      const brief = briefState.get(context) ?? EMPTY_BRIEF;
      if (brief.running !== undefined) {
        briefState.set(context, { ...brief, rerun: true });
        enqueue(context, [{ key: `note:notes-queued:${input.eventId}`, kind: "note", text: TEXTS[itemLanguage(state, this.dependencies.settings)].notesQueued }]);
        return { output: { accepted: true, applied: [] }, nextSteps: [StepMovement.of(ProcessOutbox, {})] };
      }
      const version = brief.nextVersion;
      briefState.set(context, { ...brief, nextVersion: version + 1, running: { version, mode: "propose", notesCount: notes.length } });
      enqueue(context, [{ key: `note:notes:${input.eventId}`, kind: "note", text: TEXTS[itemLanguage(state, this.dependencies.settings)].notesReceived(version) }]);
      return { output: { accepted: true, applied: [] }, nextSteps: [StepMovement.of(StartBriefTask, { version, mode: "propose" }), StepMovement.of(ProcessOutbox, {})] };
    }
    const parsed = parseCommand(input.text);
    if (parsed?.word === "confirm") {
      return this.confirmBrief(context, state, input, parsed.context);
    }
    if (parsed?.word === "brief") {
      enqueue(context, [{ key: `note:brief:${input.eventId}`, kind: "note", text: briefStatusText(state, briefState.get(context) ?? EMPTY_BRIEF, itemLanguage(state, this.dependencies.settings)) }]);
      return { output: { accepted: true, applied: [] }, nextSteps: [StepMovement.of(ProcessOutbox, {})] };
    }
    if (isHelpRequest(input.text)) {
      enqueue(context, [{ key: `note:help:${input.eventId}`, kind: "note", text: helpText(state) }]);
      return { output: { accepted: true, applied: [] }, nextSteps: [StepMovement.of(ProcessOutbox, {})] };
    }
    const command = parsed === undefined ? undefined : commandWordAction(parsed.word, state.phase);
    if (parsed !== undefined && command !== undefined) {
      return this.applyCommand(context, state, input, parsed.word, command, parsed.context);
    }
    const { edits, refused } = parseFieldEdits(input.text);
    const applied = applyEdits(state, edits);
    const entries: OutboxEntry[] = [];
    if (applied.lines.length > 0) {
      const next: ItemState = { ...applied.state, version: state.version + 1 };
      item.set(context, next);
      for (const line of applied.lines) {
        log(context, input.userId, line.startsWith("evidence:") ? "evidence" : "edit", line);
      }
      entries.push({ key: `note:edit:${input.eventId}`, kind: "note", text: `Updated: ${applied.lines.map((line) => `\`${plain(line).slice(0, 200)}\``).join(", ")}` });
      entries.push(...viewEntries(next));
      if (next.awaitingScope && next.phase === "decide" && edits.some((edit) => edit.field !== "evidence")) {
        events.publish(context, { kind: "scope-updated" });
      }
      if (applied.killDateChanged && next.phase === "learn") {
        events.publish(context, { kind: "kill-date-changed" });
      }
    }
    if (refused.length > 0) {
      entries.push({ key: `note:edit-refused:${input.eventId}`, kind: "note", text: `Not applied: ${refused.map(plain).join("; ")}` });
    }
    if (entries.length === 0) {
      // Not a command and not a field: discussion, unless it reads like a mistyped command.
      const spaced = commandWithoutSeparator(input.text, state.phase);
      const guess = spaced === undefined ? nearMissCommand(input.text, state.phase) : undefined;
      if (spaced === undefined && guess === undefined) {
        return { output: { accepted: false, applied: [] } };
      }
      entries.push(
        spaced !== undefined
          ? { key: `note:near-miss:${input.eventId}`, kind: "note", text: `Nothing changed. To apply \`${spaced}\` with context, put a dash or a line break after it, such as \`${spaced} - why\`; the context is posted on the issue.` }
          : { key: `note:near-miss:${input.eventId}`, kind: "note", text: `Nothing changed. Did you mean \`${guess}\`? Reply exactly \`${guess}\` to apply it, or \`help\` for every command.` },
      );
    }
    enqueue(context, entries);
    return { output: { accepted: applied.lines.length > 0, applied: applied.lines }, nextSteps: [StepMovement.of(ProcessOutbox, {})] };
  }

  /** The schedule saw the issue's labels change; needs-research starts the research. */
  public issueLabelsChanged(context: Context, labels: readonly string[]): RPCResult<Acceptance> {
    const state = item.get(context);
    if (state === undefined) {
      return { output: { accepted: false, reason: "the item has not started" } };
    }
    item.set(context, { ...state, labels: [...labels] });
    if (labels.includes(NEEDS_RESEARCH_LABEL) && state.phase === "idea") {
      events.publish(context, { kind: "research-requested", by: "github" });
      return { output: { accepted: true } };
    }
    return { output: { accepted: false, reason: "no research to start" } };
  }

  /** The quick-scan agent's summary. */
  public submitQuickScan(context: Context, scan: { readonly summary: string }): RPCResult<Acceptance> {
    if (item.get(context)?.phase !== "quick-scan") {
      return { output: { accepted: false, reason: "the quick scan is over" } };
    }
    events.publish(context, { kind: "quick-scan", summary: String(scan.summary ?? "").slice(0, 3_000) });
    return { output: { accepted: true } };
  }

  /** The research worker's result: a report, or outcome unknown. */
  public submitResearchResult(context: Context, result: ResearchResult): RPCResult<Acceptance> {
    const state = item.get(context);
    if (state?.phase !== "deep-research" || result.round !== state.round) {
      return { output: { accepted: false, reason: "the item no longer waits for this research" } };
    }
    if (result.outcome === "done") {
      const problems = researchReportProblems(result);
      if (problems.length > 0) {
        events.publish(context, { kind: "research-result", result: { outcome: "unknown", round: result.round, detail: `invalid result: ${problems.join(", ")}` } });
        return { output: { accepted: false, reason: problems.join(", ") } };
      }
    } else if (result.outcome !== "unknown") {
      return { output: { accepted: false, reason: "outcome must be done or unknown" } };
    }
    events.publish(context, { kind: "research-result", result });
    return { output: { accepted: true } };
  }

  /**
   * A command reply, perhaps with context after it. The command decides as its
   * button would. The context is kept as typed: in the decision log and as an
   * issue comment (the board card), and any `field: value` lines in it edit
   * the fields first, so `approve` plus a `kill date:` line approves with it.
   */
  private applyCommand(
    context: Context,
    state: ItemState,
    input: ReplyInput,
    word: CommandWord,
    action: ActionId,
    note: string,
  ): RPCResult<Acceptance & { readonly applied?: readonly string[] }> {
    const outcome = clickEvent(state, { eventId: input.eventId, actionId: action, userId: input.userId, value: "" }, state.round);
    if ("reason" in outcome) {
      enqueue(context, [{ key: `note:command-refused:${input.eventId}`, kind: "note", text: `Not applied: \`${word}\` (${outcome.reason})${note ? "; the rest of the reply was not recorded either" : ""}` }]);
      return { output: { accepted: false, reason: outcome.reason }, nextSteps: [StepMovement.of(ProcessOutbox, {})] };
    }
    if (note === "") {
      events.publish(context, outcome.event);
      return { output: { accepted: true, applied: [] } };
    }
    log(context, input.userId, "context", `${word}: ${note}`);
    const entries: OutboxEntry[] = [{ key: `comment:context:${input.eventId}`, kind: "comment", body: contextComment(word, input.userId, now(), note) }];
    const { edits, refused } = parseFieldEdits(note);
    const applied = applyEdits(state, edits);
    let next: ItemState = state;
    if (applied.lines.length > 0) {
      next = { ...applied.state, version: state.version + 1 };
      for (const line of applied.lines) {
        log(context, input.userId, line.startsWith("evidence:") ? "evidence" : "edit", line);
      }
      entries.push({ key: `note:edit:${input.eventId}`, kind: "note", text: `Updated: ${applied.lines.map((line) => `\`${plain(line).slice(0, 200)}\``).join(", ")}` });
    }
    if (refused.length > 0) {
      entries.push({ key: `note:edit-refused:${input.eventId}`, kind: "note", text: `Not applied: ${refused.map(plain).join("; ")}` });
    }
    // Change scope with the new fields in the same reply: the gate posts again with them at once.
    const scopeWithFields = word === "change scope" && edits.some((edit) => edit.field !== "evidence") && applied.lines.length > 0;
    if (scopeWithFields) {
      next = { ...next, awaitingScope: true };
      log(context, input.userId, "change-scope", "Scope changed with new fields in the same reply.");
    }
    if (next !== state) {
      item.set(context, next);
      entries.push(...viewEntries(next));
    }
    enqueue(context, entries);
    events.publish(context, scopeWithFields ? { kind: "scope-updated" } : outcome.event);
    return { output: { accepted: true, applied: applied.lines }, nextSteps: [StepMovement.of(ProcessOutbox, {})] };
  }

  /** confirm: the deciders adopt the proposed brief; its fields go through the same checks as a reply, then it is published. */
  private confirmBrief(context: Context, state: ItemState, input: ReplyInput, note = ""): RPCResult<Acceptance & { readonly applied?: readonly string[] }> {
    const texts = TEXTS[itemLanguage(state, this.dependencies.settings)];
    const brief = briefState.get(context) ?? EMPTY_BRIEF;
    const proposal = brief.proposal;
    if (proposal === undefined || brief.running !== undefined) {
      const text = brief.running?.mode === "propose" ? texts.confirmWhileRunning : texts.nothingToConfirm;
      enqueue(context, [{ key: `note:confirm-refused:${input.eventId}`, kind: "note", text }]);
      return { output: { accepted: false, reason: "no proposal to confirm" }, nextSteps: [StepMovement.of(ProcessOutbox, {})] };
    }
    const { edits, refused } = parseFieldEdits(proposalEditLines(proposal.proposed));
    const applied = applyEdits(state, edits);
    const next: ItemState = { ...applied.state, version: state.version + 1 };
    item.set(context, next);
    for (const line of applied.lines) {
      log(context, input.userId, "edit", line);
    }
    log(context, input.userId, "brief", `Brief v${proposal.version} adopted.`);
    briefState.set(context, {
      ...brief,
      current: { version: proposal.version, markdown: proposal.markdown, summary: proposal.summary },
      proposal: undefined,
      notesAtCurrent: proposal.notesCount,
      running: { version: proposal.version, mode: "publish", notesCount: proposal.notesCount },
    });
    const adoptedText = texts.adopted(
      proposal.version,
      applied.lines.map((line) => plain(line).slice(0, 120)),
      refused.map(plain),
    );
    if (note !== "") {
      log(context, input.userId, "context", `confirm: ${note}`);
    }
    enqueue(context, [
      { key: `note:brief-adopted:${proposal.version}`, kind: "note", text: adoptedText },
      ...(note !== "" ? [{ key: `comment:context:${input.eventId}`, kind: "comment" as const, body: contextComment("confirm", input.userId, now(), note) }] : []),
      ...viewEntries(next),
    ]);
    if (next.awaitingScope && next.phase === "decide" && applied.lines.length > 0) {
      events.publish(context, { kind: "scope-updated" });
    }
    if (applied.killDateChanged && next.phase === "learn") {
      events.publish(context, { kind: "kill-date-changed" });
    }
    return { output: { accepted: true, applied: applied.lines }, nextSteps: [StepMovement.of(StartBriefTask, { version: proposal.version, mode: "publish" }), StepMovement.of(ProcessOutbox, {})] };
  }

  /** The worker's brief result: a proposal to confirm, the published page, or a run that stopped. */
  public submitBriefResult(context: Context, result: BriefResult): RPCResult<Acceptance> {
    const brief = briefState.get(context) ?? EMPTY_BRIEF;
    const state = item.get(context);
    if (state === undefined || brief.running === undefined || brief.running.version !== result.version) {
      return { output: { accepted: false, reason: "the item no longer waits for this brief" } };
    }
    const running = brief.running;
    const texts = TEXTS[itemLanguage(state, this.dependencies.settings)];
    let after: BriefState = { ...brief, running: undefined };
    let text: string;
    if (result.outcome === "proposed") {
      after = { ...after, proposal: { version: result.version, summary: result.summary, changes: result.changes, proposed: result.proposed, markdown: result.markdown, ...(result.draftUrl ? { draftUrl: result.draftUrl } : {}), notesCount: running.notesCount } };
      text = proposalText(state, after.proposal!, brief.rerun === true, itemLanguage(state, this.dependencies.settings));
    } else if (result.outcome === "published") {
      after = { ...after, ...(after.current ? { current: { ...after.current, url: result.url } } : {}) };
      text = texts.saved(result.version, result.url);
    } else {
      const detail = plain(result.detail).slice(0, 200);
      text = result.mode === "propose" ? texts.proposeFailed(result.version, detail) : texts.publishFailed(result.version, detail);
    }
    const outcomeKey = `note:brief-result:${result.version}:${result.outcome}`;
    if (brief.rerun === true) {
      const notes = notesLog.get(context) ?? [];
      const version = after.nextVersion;
      briefState.set(context, { ...after, rerun: false, nextVersion: version + 1, running: { version, mode: "propose", notesCount: notes.length } });
      enqueue(context, [{ key: outcomeKey, kind: "note", text }]);
      return { output: { accepted: true }, nextSteps: [StepMovement.of(StartBriefTask, { version, mode: "propose" }), StepMovement.of(ProcessOutbox, {})] };
    }
    briefState.set(context, after);
    enqueue(context, [{ key: outcomeKey, kind: "note", text }]);
    return { output: { accepted: true }, nextSteps: [StepMovement.of(ProcessOutbox, {})] };
  }

  /** The item's record: its state and decision log. */
  public getItem(context: Context): RPCResult<{ readonly item: ItemState | null; readonly decisions: readonly Decision[]; readonly failures: readonly string[] }> {
    return { output: { item: item.get(context) ?? null, decisions: decisions.get(context) ?? [], failures: outboxFailures.get(context) ?? [] } };
  }
}

const RPC_LOCKS = [item.lock(), decisions.lock(), handledEvents.lock(), outbox.lock(), outboxActive.lock()];
declareRPCMethod(RoadmapItemFlow, "receiveClick", { lockAttributes: [item.lock(), handledEvents.lock()] });
declareRPCMethod(RoadmapItemFlow, "receiveThreadReply", { lockAttributes: [...RPC_LOCKS, notesLog.lock(), briefState.lock()] });
declareRPCMethod(RoadmapItemFlow, "submitBriefResult", { lockAttributes: [...RPC_LOCKS, briefState.lock()] });
declareRPCMethod(RoadmapItemFlow, "issueLabelsChanged", { lockAttributes: [item.lock()] });
declareRPCMethod(RoadmapItemFlow, "submitQuickScan", { lockAttributes: [item.lock()] });
declareRPCMethod(RoadmapItemFlow, "submitResearchResult", { lockAttributes: [item.lock()] });
declareRPCMethod(RoadmapItemFlow, "getItem", {});

/** Delivers a research result through the item's RPC; the request ID makes a retried delivery apply once. */
export function itemResultSink(itemFlow: () => RoadmapItemFlow): ResearchResultSink {
  return {
    async deliver(client, itemFlowId, requestId, result) {
      try {
        await client.invokeRPCWithOptions(itemFlow().submitResearchResult, itemFlowId, result, { requestId });
      } catch (error) {
        // An item that ended (killed while research ran) has nobody to tell.
        if (!(error instanceof FlowNotActiveOrNotFoundError)) {
          throw error;
        }
      }
    },
  };
}

/** How a brief result reaches its item: the item Flow's submitBriefResult RPC. */
export function itemBriefSink(itemFlow: () => RoadmapItemFlow): BriefResultSink {
  return {
    async deliver(client, itemFlowId, requestId, result) {
      try {
        await client.invokeRPCWithOptions(itemFlow().submitBriefResult, itemFlowId, result, { requestId });
      } catch (error) {
        if (!(error instanceof FlowNotActiveOrNotFoundError)) {
          throw error;
        }
      }
    },
  };
}

/** The Slack button action IDs the click filter admits. */
export const ITEM_ACTION_IDS = ACTION_IDS;
