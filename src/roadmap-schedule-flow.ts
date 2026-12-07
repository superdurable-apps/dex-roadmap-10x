import {
  Attribute,
  AttributeMap,
  Channel,
  ExecuteFailure,
  FlowNotActiveOrNotFoundError,
  StepList,
  StepMovement,
  StepRef,
  Timer,
  Wait,
  booleanCodec,
  deadEnd,
  declareRPCMethod,
  forceFail,
  goTo,
  goToMany,
  jsonCodec,
  stringCodec,
  type AsyncContext,
  type Context,
  type Flow,
  type PersistenceSchema,
  type RPCResult,
  type Step,
  type StepDecision,
  type StepOptions,
} from "@superdurable/dex";
import type { MutationResult, QueryResult } from "@superdurable/connectors-sdk";
import {
  newCreateIssueStep,
  newListIssuesStep,
  newListProjectItemsStep,
  type Connection as GitHubConnection,
  type CreatedIssue,
  type IssuePage,
  type ProjectItemPage,
} from "@superdurable/connector-github";
import { newPostChannelMessageStep, newPostThreadReplyStep, type Connection as SlackConnection } from "@superdurable/connector-slack";

import type { DexClientHolder } from "./dex-client-holder.ts";
import { renderDailyDigest, renderMonthlyReminder, renderWeeklyAgenda, type BoardDifference } from "./digest-render.ts";
import { boardFields, projectItemView, shownValue, type ProjectItemView } from "./project-board.ts";
import { TIME_ZONE, type ItemStart, type RoadmapItemFlow } from "./roadmap-item-flow.ts";
import { BET_LABEL, itemFlowId, type ItemSummary } from "./roadmap-types.ts";
import { isFirstMonday, localDate, localWeekday, nextOccurrence, validateSchedule } from "./schedule-time.ts";
import type { RoadmapSettings } from "./settings.ts";

/** When the digest runs: a local time in an IANA time zone, on one weekday, on weekdays or every day (schedule-time.ts reads it). */
export interface DigestSchedule {
  /** IANA time zone, such as America/Los_Angeles. */
  readonly timeZone: string;
  /** Local time HH:MM, 24-hour. */
  readonly localTime: string;
  /** True to skip Saturday and Sunday. */
  readonly weekdaysOnly: boolean;
  /** Only this day of the week (0 Sunday to 6 Saturday): a weekly digest. */
  readonly weekday?: number;
}

/** The connections the schedule uses; the item Flow names the same ones. */
const GITHUB_CONNECTION = "roadmap-github";
const GITHUB_PROJECTS_CONNECTION = "roadmap-github-projects";
/** At most this many pages of 100 board items are compared per digest. */
const MAX_BOARD_PAGES = 20;
const SLACK_CONNECTION = "roadmap-slack";

/** The one schedule of the application. */
export const SCHEDULE_FLOW_ID = "roadmap-schedule";
/** How often the schedule lists the open bets: the github connector has no issue Trigger. */
export const POLL_INTERVAL_MS = 15 * 60_000;
/** The weekly digest: Mondays at 09:00 in Los Angeles, with the agenda; the first Monday adds the reminder. */
export const DEFAULT_SCHEDULE: DigestSchedule = { timeZone: TIME_ZONE, localTime: "09:00", weekdaysOnly: true, weekday: 1 };
/** A timer firing further than this from a scheduled time (a wait set under an older schedule) only waits again. */
const ON_TIME_MS = 30 * 60_000;

/**
 * The schedule in force: the one in this code, not the one the running Flow
 * was started with, so a schedule change reaches the live Flow at its next wait.
 */
function scheduleInForce(_started: DigestSchedule): DigestSchedule {
  return DEFAULT_SCHEDULE;
}
const MAX_PAGES = 10;
const REMEMBERED_KEYS = 200;

export interface ScheduleState {
  readonly schedule: DigestSchedule;
  readonly lastPollAt?: string;
  readonly lastPollError?: string;
  readonly lastDigestAt?: string;
  readonly lastDigestDate?: string;
  readonly nextDigestAt?: string;
  readonly manualRuns: number;
  readonly lastStartError?: string;
}

/** The issue labels the schedule saw last, per issue number. */
interface SeenIssue {
  readonly labels: readonly string[];
}

/** A digest run: the weekly digest, plus the agenda on Monday and the reminder on the first Monday. */
interface DigestRun {
  readonly date: string;
  readonly runKey: string;
  readonly at: string;
  readonly since: string;
  readonly weekly: boolean;
  readonly monthly: boolean;
  /** Whether the board was read for this run, and why not when it could not be. */
  readonly boardChecked?: boolean;
  readonly boardError?: string;
}

/** The board read of the digest in progress. */
interface BoardRead {
  readonly run: DigestRun;
  readonly pages: number;
  readonly views: readonly ProjectItemView[];
}

/** What a manual run asks for. */
export interface DigestRequest {
  readonly weekly?: boolean;
  readonly monthly?: boolean;
}

interface DigestPost {
  readonly key: string;
  readonly text: string;
}

/** A decider's top-level `idea:` message, as the channelThreadCreated Trigger delivers it. */
export interface IdeaInput {
  readonly eventId: string;
  readonly userId: string;
  /** The message's own timestamp: it becomes the item's thread. */
  readonly threadTs: string;
  readonly text: string;
}

/** One unit of the idea queue: file an issue, or answer under an idea message. */
type IdeaWork =
  | { readonly kind: "file"; readonly threadTs: string; readonly title: string; readonly body: string; readonly by: string }
  | { readonly kind: "reply"; readonly threadTs: string; readonly text: string };

/** The title (first line after `idea:`) and body (the lines after it) of an idea message; undefined when it is not one. */
export function parseIdea(text: string): { readonly title: string; readonly body: string } | undefined {
  const match = /^\s*idea\s*:\s*([\s\S]*)$/i.exec(text);
  if (match === null) {
    return undefined;
  }
  const [first = "", ...rest] = match[1]!.split("\n");
  return { title: first.trim().slice(0, 256), body: rest.join("\n").trim().slice(0, 8_000) };
}

/** The issue body of an idea filed from Slack, in the shape of the New idea form. */
export function ideaIssueBody(work: { readonly body: string; readonly by: string }): string {
  return ["### The idea", work.body || "_Filed from Slack with a title only; add detail in the item's thread._", "", "### Where it came from", `Posted in #roadmap by Slack user ${work.by}.`].join("\n");
}

/** The issues of one poll to start or signal. */
interface PollChanges {
  /** When the poll saw the changes: a label that changes back later is a new signal, not a repeat. */
  readonly polledAt: string;
  readonly starts: readonly ItemStart[];
  readonly labelChanges: readonly { readonly issueNumber: number; readonly labels: readonly string[] }[];
}

export const scheduleState = new Attribute("schedule-state", jsonCodec<ScheduleState>({ typeName: "RoadmapScheduleState" }));
/** Every item's latest summary, by issue number: the digests read only these. */
export const itemSummaries = new AttributeMap("item-summaries", jsonCodec<ItemSummary>({ typeName: "ItemSummary" }));
/** Slack thread timestamp to issue number, so a thread reply reaches its item. */
const threadIndex = new AttributeMap("thread-index", jsonCodec<number>({ typeName: "IssueNumber" }));
const seenIssues = new AttributeMap("seen-issues", jsonCodec<SeenIssue>({ typeName: "SeenIssue" }));
/** Serializes the writers of the maps, which RPCs and Steps rewrite. */
const indexVersion = new Attribute("index-version", stringCodec);
const digestOutbox = new Attribute("digest-outbox", jsonCodec<DigestPost[]>({ typeName: "DigestOutbox" }));
const digestCurrent = new Attribute("digest-current", jsonCodec<DigestPost>({ typeName: "DigestPost" }));
const digestActive = new Attribute("digest-active", booleanCodec);
const boardRead = new Attribute("board-read", jsonCodec<BoardRead>({ typeName: "BoardRead" }));
export const postedDigests = new Attribute("posted-digests", jsonCodec<string[]>({ typeName: "PostedDigests" }));
/** The Slack ideas waiting to be filed or answered, one at a time. */
const ideaQueue = new Attribute("idea-queue", jsonCodec<IdeaWork[]>({ typeName: "IdeaQueue" }));
const ideaCurrent = new Attribute("idea-current", jsonCodec<IdeaWork>({ typeName: "IdeaWork" }));
const ideaActive = new Attribute("idea-active", booleanCodec);
/** The idea messages already taken, by Slack timestamp, so a redelivery files nothing twice. */
const takenIdeas = new Attribute("taken-ideas", jsonCodec<string[]>({ typeName: "TakenIdeas" }));
const pollNow = new Channel("poll-now", stringCodec);
const digestNow = new Channel("digest-now", jsonCodec<DigestRequest>({ typeName: "DigestRequest" }));

const scheduleCodec = jsonCodec<DigestSchedule>({
  typeName: "DigestSchedule",
  decode: (value) => ({ ...DEFAULT_SCHEDULE, ...((value as Partial<DigestSchedule> | null) ?? {}) }),
});
const pageCodec = jsonCodec<{ readonly page: number }>({ typeName: "BetPage" });
const changesCodec = jsonCodec<PollChanges>({ typeName: "PollChanges" });
const boardCursorCodec = jsonCodec<{ readonly cursor: string }>({ typeName: "BoardCursor" });
const runCodec = jsonCodec<DigestRun>({ typeName: "DigestRun" });
const postCodec = jsonCodec<DigestPost>({ typeName: "DigestPost" });
const emptyCodec = jsonCodec<Record<string, never>>({ typeName: "Empty" });

export interface ScheduleDependencies {
  readonly clients: DexClientHolder;
  readonly settings: RoadmapSettings;
  readonly slack: SlackConnection;
  readonly github: GitHubConnection;
  /** The projects connection (github-oauth-projects), read only while PROJECT_SYNC_ENABLED is true. */
  readonly githubProjects: GitHubConnection;
  readonly itemFlow: () => RoadmapItemFlow;
}

/** Whole seconds until an instant, at least one. */
function msUntil(at: Date): number {
  return Math.max(1, Math.ceil((at.getTime() - Date.now()) / 1_000)) * 1_000;
}

// dex:group group-id:schedule group-label:"Schedule"
// dex:explanation text:"Validate the digest schedule, then poll the bets and wait for the next digest."
class StartSchedule implements Step<DigestSchedule> {
  public readonly inputCodec = scheduleCodec;

  public getStepType(): string {
    return "StartSchedule";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [scheduleState.lock()] };
  }

  public execute(context: Context, schedule: DigestSchedule): StepDecision {
    try {
      validateSchedule(schedule);
    } catch (error) {
      return forceFail(String(error));
    }
    scheduleState.set(context, { schedule, manualRuns: 0, nextDigestAt: nextOccurrence(new Date(), schedule).at.toISOString() });
    return goToMany(StepMovement.of(new StepRef("ListBets"), { page: 1 }), StepMovement.of(AwaitPoll, {}), StepMovement.of(AwaitDigest, schedule));
  }
}

// dex:group group-id:poll group-label:"Poll"
// dex:explanation text:"Every 15 minutes, or on request, list the open issues labelled bet."
class AwaitPoll implements Step<Record<string, never>> {
  public readonly inputCodec = emptyCodec;

  public getStepType(): string {
    return "AwaitPoll";
  }

  public waitFor(): Wait {
    return Wait.anyOf(Timer.byDuration(POLL_INTERVAL_MS, "poll"), pollNow.forOne());
  }

  public execute(): StepDecision {
    return goToMany(StepMovement.of(new StepRef("ListBets"), { page: 1 }), StepMovement.of(AwaitPoll, {}));
  }
}

// dex:group group-id:poll group-label:"Poll"
// dex:explanation text:"Find bets the schedule has not seen and labels that changed; continue with the next page."
class RecordBets implements Step<QueryResult<IssuePage>> {
  public getStepType(): string {
    return "RecordBets";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [scheduleState.lock(), indexVersion.lock()], executeLoadAttributeMaps: [seenIssues] };
  }

  public execute(context: Context, result: QueryResult<IssuePage>): StepDecision {
    const page = result.value;
    const starts: ItemStart[] = [];
    const labelChanges: { issueNumber: number; labels: readonly string[] }[] = [];
    for (const issue of page.issues ?? []) {
      const labels = [...(issue.labels ?? [])].sort();
      const key = String(issue.number);
      const seen = seenIssues.get(context, key) as SeenIssue | undefined;
      if (seen === undefined) {
        starts.push({ issueNumber: issue.number, title: issue.title, body: issue.body ?? "", issueUrl: issue.url ?? "", labels });
      } else if (seen.labels.join("\n") !== labels.join("\n")) {
        labelChanges.push({ issueNumber: issue.number, labels });
      }
      seenIssues.set(context, key, { labels });
    }
    indexVersion.set(context, new Date().toISOString());
    const state = scheduleState.get(context);
    if (state !== undefined) {
      const { lastPollError: _cleared, ...rest } = state;
      scheduleState.set(context, { ...rest, lastPollAt: new Date().toISOString() });
    }
    const movements: StepMovement<any>[] = [];
    if (starts.length > 0 || labelChanges.length > 0) {
      movements.push(StepMovement.of(StartItems, { polledAt: new Date().toISOString(), starts, labelChanges }));
    }
    const nextPage = page.nextPage;
    if (nextPage > 1 && nextPage <= MAX_PAGES) {
      movements.push(StepMovement.of(new StepRef("ListBets"), { page: nextPage }));
    }
    return movements.length > 0 ? goToMany(...movements) : deadEnd();
  }
}

// dex:group group-id:poll group-label:"Poll"
// dex:explanation text:"Record why the bets could not be listed; the next poll tries again."
class RecordPollFailure implements Step<QueryResult<IssuePage>> {
  public getStepType(): string {
    return "RecordPollFailure";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [scheduleState.lock()] };
  }

  public execute(context: Context, result: QueryResult<IssuePage>): StepDecision {
    const state = scheduleState.get(context);
    if (state !== undefined) {
      scheduleState.set(context, { ...state, lastPollError: `${new Date().toISOString()} GitHub: ${result.branch}${result.failure ? ` (${result.failure.message})` : ""}`.slice(0, 500) });
    }
    return deadEnd();
  }
}

// dex:group group-id:poll group-label:"Poll"
// dex:explanation text:"Start one RoadmapItemFlow per new bet, FlowID item-<number>, and tell items whose labels changed, such as needs-research."
class StartItems implements Step<PollChanges> {
  public readonly inputCodec = changesCodec;
  private readonly dependencies: ScheduleDependencies;

  public constructor(dependencies: ScheduleDependencies) {
    this.dependencies = dependencies;
  }

  public getStepType(): string {
    return "StartItems";
  }

  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 60_000,
      executeRetry: { maximumAttempts: 5 },
      executeFailure: ExecuteFailure.proceedTo(new StepRef("RecordStartFailure")),
    };
  }

  public async execute(_context: AsyncContext, changes: PollChanges): Promise<StepDecision> {
    const client = this.dependencies.clients.get();
    const flow = this.dependencies.itemFlow();
    for (const start of changes.starts) {
      const flowId = itemFlowId(start.issueNumber);
      await client.startFlow(flow, flowId, start, { requestId: `start-${flowId}`, ignoreAlreadyStarted: true });
    }
    for (const change of changes.labelChanges) {
      try {
        await client.invokeRPCWithOptions(flow.issueLabelsChanged, itemFlowId(change.issueNumber), change.labels, {
          requestId: `labels-${change.issueNumber}-${changes.polledAt}`,
        });
      } catch (error) {
        // A closed item (killed, scaled) no longer listens.
        if (!(error instanceof FlowNotActiveOrNotFoundError)) {
          throw error;
        }
      }
    }
    return deadEnd();
  }
}

// dex:group group-id:poll group-label:"Poll"
// dex:explanation text:"Forget the issues that could not be started, so the next poll starts them again, and record why."
class RecordStartFailure implements Step<PollChanges> {
  public readonly inputCodec = changesCodec;

  public getStepType(): string {
    return "RecordStartFailure";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [scheduleState.lock(), indexVersion.lock()], executeLoadAttributeMaps: [seenIssues] };
  }

  public execute(context: Context, changes: PollChanges): StepDecision {
    for (const start of changes.starts) {
      seenIssues.delete(context, String(start.issueNumber));
    }
    for (const change of changes.labelChanges) {
      seenIssues.delete(context, String(change.issueNumber));
    }
    indexVersion.set(context, new Date().toISOString());
    const state = scheduleState.get(context);
    if (state !== undefined) {
      scheduleState.set(context, { ...state, lastStartError: `${new Date().toISOString()} ${context.recoveryError?.detail ?? "start failed"}`.slice(0, 500) });
    }
    return deadEnd();
  }
}

// dex:group group-id:ideas group-label:"Slack ideas"
// dex:explanation text:"Take the next Slack idea: file its issue, or answer under the idea message."
class ProcessIdeas implements Step<{ readonly continue?: boolean }> {
  public readonly inputCodec = jsonCodec<{ readonly continue?: boolean }>({ typeName: "IdeaTurn" });
  private readonly flow: RoadmapScheduleFlow;

  public constructor(flow: RoadmapScheduleFlow) {
    this.flow = flow;
  }

  public getStepType(): string {
    return "ProcessIdeas";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [ideaQueue.lock(), ideaCurrent.lock(), ideaActive.lock()] };
  }

  public execute(context: Context, turn: { readonly continue?: boolean }): StepDecision {
    if (turn?.continue !== true && ideaActive.get(context) === true) {
      return deadEnd();
    }
    const [next, ...rest] = ideaQueue.get(context) ?? [];
    ideaQueue.set(context, rest);
    if (next === undefined) {
      ideaCurrent.delete(context);
      ideaActive.set(context, false);
      return deadEnd();
    }
    ideaActive.set(context, true);
    ideaCurrent.set(context, next);
    return next.kind === "file" ? goTo(this.flow.createIdeaIssue, next) : goTo(this.flow.postIdeaReply, next);
  }
}

// dex:group group-id:ideas group-label:"Slack ideas"
// dex:explanation text:"The issue exists: remember it so the poll does not start it again, index the idea message as its thread, and start the item."
class RecordIdeaIssue implements Step<MutationResult<CreatedIssue>> {
  public getStepType(): string {
    return "RecordIdeaIssue";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [ideaCurrent.lock(), indexVersion.lock()], executeLoadAttributeMaps: [seenIssues, threadIndex] };
  }

  public execute(context: Context, result: MutationResult<CreatedIssue>): StepDecision {
    const work = ideaCurrent.get(context);
    const issue = result.value;
    if (work?.kind !== "file" || issue?.number === undefined) {
      return goTo(ProcessIdeas, { continue: true });
    }
    seenIssues.set(context, String(issue.number), { labels: [BET_LABEL] });
    threadIndex.set(context, work.threadTs, issue.number);
    indexVersion.set(context, new Date().toISOString());
    const start: ItemStart = {
      issueNumber: issue.number,
      title: work.title,
      body: ideaIssueBody(work),
      issueUrl: issue.url ?? "",
      labels: [BET_LABEL],
      threadTs: work.threadTs,
      filedBy: work.by,
    };
    return goTo(StartIdeaItem, start);
  }
}

// dex:group group-id:ideas group-label:"Slack ideas"
// dex:explanation text:"Start the item Flow for the new issue, with the idea message as its thread."
class StartIdeaItem implements Step<ItemStart> {
  public readonly inputCodec = jsonCodec<ItemStart>({ typeName: "ItemStart" });
  private readonly dependencies: ScheduleDependencies;

  public constructor(dependencies: ScheduleDependencies) {
    this.dependencies = dependencies;
  }

  public getStepType(): string {
    return "StartIdeaItem";
  }

  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 60_000,
      executeRetry: { maximumAttempts: 5 },
      executeFailure: ExecuteFailure.proceedTo(new StepRef("RecordIdeaStartFailure")),
    };
  }

  public async execute(_context: AsyncContext, start: ItemStart): Promise<StepDecision> {
    const flowId = itemFlowId(start.issueNumber);
    await this.dependencies.clients.get().startFlow(this.dependencies.itemFlow(), flowId, start, { requestId: `start-${flowId}`, ignoreAlreadyStarted: true });
    return goTo(ProcessIdeas, { continue: true });
  }
}

// dex:group group-id:ideas group-label:"Slack ideas"
// dex:explanation text:"The item could not start: forget the issue so the next poll starts it, and say so under the idea."
class RecordIdeaStartFailure implements Step<ItemStart> {
  public readonly inputCodec = jsonCodec<ItemStart>({ typeName: "ItemStart" });

  public getStepType(): string {
    return "RecordIdeaStartFailure";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [ideaQueue.lock(), indexVersion.lock()], executeLoadAttributeMaps: [seenIssues] };
  }

  public execute(context: Context, start: ItemStart): StepDecision {
    seenIssues.delete(context, String(start.issueNumber));
    indexVersion.set(context, new Date().toISOString());
    const text = `Filed as <${start.issueUrl}|#${start.issueNumber}>, but its item did not start; the next poll (within 15 minutes) starts it in a new thread.`;
    ideaQueue.set(context, [{ kind: "reply", threadTs: start.threadTs ?? "", text }, ...(ideaQueue.get(context) ?? [])]);
    return goTo(ProcessIdeas, { continue: true });
  }
}

// dex:group group-id:ideas group-label:"Slack ideas"
// dex:explanation text:"GitHub refused or may have filed the issue: say so under the idea; it is not filed again."
class RecordIdeaFailure implements Step<MutationResult<unknown>> {
  public getStepType(): string {
    return "RecordIdeaFailure";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [ideaQueue.lock(), ideaCurrent.lock()] };
  }

  public execute(context: Context, result: MutationResult<unknown>): StepDecision {
    const work = ideaCurrent.get(context);
    if (work?.kind === "file") {
      const why = `${result.branch}${result.failure ? `: ${result.failure.message}` : ""}`.slice(0, 300);
      const text = `Could not file this idea on GitHub (${why}). If no issue appears, use the New idea form.`;
      ideaQueue.set(context, [{ kind: "reply", threadTs: work.threadTs, text }, ...(ideaQueue.get(context) ?? [])]);
    }
    return goTo(ProcessIdeas, { continue: true });
  }
}

// dex:group group-id:ideas group-label:"Slack ideas"
// dex:explanation text:"The answer under an idea was posted, refused or may have been posted; take the next idea."
class RecordIdeaReply implements Step<MutationResult<unknown>> {
  public getStepType(): string {
    return "RecordIdeaReply";
  }

  public execute(): StepDecision {
    return goTo(ProcessIdeas, { continue: true });
  }
}

// dex:group group-id:digest group-label:"Digest"
// dex:explanation text:"Wait for the next Monday 09:00 in Los Angeles, or a request to post the digest now."
class AwaitDigest implements Step<DigestSchedule> {
  public readonly inputCodec = scheduleCodec;
  private readonly dependencies: ScheduleDependencies;

  public constructor(dependencies: ScheduleDependencies) {
    this.dependencies = dependencies;
  }

  public getStepType(): string {
    return "AwaitDigest";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [scheduleState.lock(), boardRead.lock()] };
  }

  public waitFor(_context: Context, started: DigestSchedule): Wait {
    return Wait.anyOf(Timer.byDuration(msUntil(nextOccurrence(new Date(), scheduleInForce(started)).at), "digest"), digestNow.forOne());
  }

  public execute(context: Context, started: DigestSchedule): StepDecision {
    const schedule = scheduleInForce(started);
    const state = scheduleState.get(context) ?? { schedule, manualRuns: 0 };
    const now = new Date();
    const requests = digestNow.results(context);
    const manual = requests.length > 0 && !context.hasTimerFired();
    const due = nextOccurrence(new Date(now.getTime() - ON_TIME_MS), schedule).at;
    if (!manual && Math.abs(due.getTime() - now.getTime()) > ON_TIME_MS) {
      // A wait from an older schedule fired: post nothing and wait for the schedule in force.
      scheduleState.set(context, { ...state, schedule, nextDigestAt: nextOccurrence(now, schedule).at.toISOString() });
      return goTo(AwaitDigest, schedule);
    }
    const request = requests[requests.length - 1] ?? {};
    const date = localDate(now, schedule.timeZone);
    const monday = localWeekday(now, schedule.timeZone) === 1;
    const manualRuns = manual ? state.manualRuns + 1 : state.manualRuns;
    const run: DigestRun = {
      date,
      runKey: manual ? `${date}-run-${manualRuns}` : date,
      at: now.toISOString(),
      since: state.lastDigestAt ?? new Date(now.getTime() - 7 * 86_400_000).toISOString(),
      weekly: manual ? request.weekly === true : monday,
      monthly: manual ? request.monthly === true : monday && isFirstMonday(date),
    };
    scheduleState.set(context, { ...state, schedule, manualRuns, lastDigestAt: run.at, lastDigestDate: date, nextDigestAt: nextOccurrence(now, schedule).at.toISOString() });
    if (this.dependencies.settings.projectSyncEnabled) {
      // The digest compares the board with Dex: read the project's items first.
      boardRead.set(context, { run, pages: 0, views: [] });
      return goToMany(StepMovement.of(new StepRef("ListBoardItems"), { cursor: "" }), StepMovement.of(AwaitDigest, schedule));
    }
    return goToMany(StepMovement.of(ComposeDigest, run), StepMovement.of(AwaitDigest, schedule));
  }
}

// dex:group group-id:digest group-label:"Digest"
// dex:explanation text:"Keep one page of the Roadmap project's items and their field values, then read the next page or write the digest."
class RecordBoardPage implements Step<QueryResult<ProjectItemPage>> {
  public getStepType(): string {
    return "RecordBoardPage";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [boardRead.lock()] };
  }

  public execute(context: Context, result: QueryResult<ProjectItemPage>): StepDecision {
    const read = boardRead.get(context)!;
    const views = [...read.views, ...(result.value.items ?? []).filter((entry) => entry.url).map((entry) => projectItemView(entry))];
    const pages = read.pages + 1;
    boardRead.set(context, { ...read, pages, views });
    if (result.value.nextCursor && pages < MAX_BOARD_PAGES) {
      return goTo(new StepRef("ListBoardItems"), { cursor: result.value.nextCursor });
    }
    return goTo(ComposeDigest, { ...read.run, boardChecked: true });
  }
}

// dex:group group-id:digest group-label:"Digest"
// dex:explanation text:"The board could not be read: write the digest without the comparison and say why."
class RecordBoardReadFailure implements Step<QueryResult<ProjectItemPage>> {
  public getStepType(): string {
    return "RecordBoardReadFailure";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [boardRead.lock()] };
  }

  public execute(context: Context, result: QueryResult<ProjectItemPage>): StepDecision {
    const read = boardRead.get(context)!;
    boardRead.set(context, { ...read, views: [] });
    return goTo(ComposeDigest, { ...read.run, boardChecked: false, boardError: `GitHub answered ${result.branch} for roadmap-github-projects` });
  }
}

// dex:group group-id:digest group-label:"Digest"
// dex:explanation text:"Write the weekly digest from the item summaries, plus the weekly agenda and signals on Monday and the monthly reminder on the first Monday, and queue them."
class ComposeDigest implements Step<DigestRun> {
  public readonly inputCodec = runCodec;

  public getStepType(): string {
    return "ComposeDigest";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [digestOutbox.lock(), digestActive.lock(), boardRead.lock()], executeLoadAttributeMaps: [itemSummaries] };
  }

  public execute(context: Context, run: DigestRun): StepDecision {
    const items = allSummaries(context);
    const now = new Date(run.at);
    const differences: readonly BoardDifference[] = run.boardChecked ? boardDifferences(items, boardRead.get(context)?.views ?? []) : [];
    boardRead.delete(context);
    const daily = renderDailyDigest({ date: run.date, now, since: run.since, items, boardDifferences: differences, boardChecked: run.boardChecked === true, ...(run.boardError ? { boardError: run.boardError } : {}) });
    const posts: DigestPost[] = [
      { key: `daily:${run.runKey}`, text: daily },
      ...(run.weekly ? [{ key: `weekly:${run.runKey}`, text: renderWeeklyAgenda(run.date, items, now) }] : []),
      ...(run.monthly ? [{ key: `monthly:${run.runKey}`, text: renderMonthlyReminder(run.date) }] : []),
    ];
    digestOutbox.set(context, [...(digestOutbox.get(context) ?? []), ...posts]);
    if (digestActive.get(context)) {
      return deadEnd();
    }
    digestActive.set(context, true);
    return goTo(ProcessDigestOutbox, {});
  }
}

// dex:group group-id:digest group-label:"Digest"
// dex:explanation text:"Post the next queued digest message to #roadmap, skipping one already posted under its key."
class ProcessDigestOutbox implements Step<Record<string, never>> {
  public readonly inputCodec = emptyCodec;
  private readonly flow: RoadmapScheduleFlow;

  public constructor(flow: RoadmapScheduleFlow) {
    this.flow = flow;
  }

  public getStepType(): string {
    return "ProcessDigestOutbox";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [digestOutbox.lock(), digestCurrent.lock(), digestActive.lock(), postedDigests.lock()] };
  }

  public execute(context: Context): StepDecision {
    const posted = new Set(postedDigests.get(context) ?? []);
    let queued = digestOutbox.get(context) ?? [];
    while (queued.length > 0 && posted.has(queued[0]!.key)) {
      queued = queued.slice(1);
    }
    const [next, ...rest] = queued;
    digestOutbox.set(context, rest);
    if (next === undefined) {
      digestCurrent.delete(context);
      digestActive.set(context, false);
      return deadEnd();
    }
    digestCurrent.set(context, next);
    return goTo(this.flow.postDigest, next);
  }
}

// dex:group group-id:digest group-label:"Digest"
// dex:explanation text:"Remember the posted digest's key so it never posts twice, and post the next one."
class RecordDigestPosted implements Step<MutationResult<unknown>> {
  public getStepType(): string {
    return "RecordDigestPosted";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [postedDigests.lock()] };
  }

  public execute(context: Context): StepDecision {
    const current = digestCurrent.get(context);
    if (current !== undefined) {
      postedDigests.set(context, [...(postedDigests.get(context) ?? []).filter((key) => key !== current.key), current.key].slice(-REMEMBERED_KEYS));
    }
    return goTo(ProcessDigestOutbox, {});
  }
}

// dex:group group-id:digest group-label:"Digest"
// dex:explanation text:"Record that Slack refused or may have posted a digest message; it is not posted again."
class RecordDigestFailure implements Step<MutationResult<unknown>> {
  public getStepType(): string {
    return "RecordDigestFailure";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [postedDigests.lock(), scheduleState.lock()] };
  }

  public execute(context: Context, result: MutationResult<unknown>): StepDecision {
    const current = digestCurrent.get(context);
    if (current !== undefined) {
      postedDigests.set(context, [...(postedDigests.get(context) ?? []), current.key].slice(-REMEMBERED_KEYS));
    }
    const state = scheduleState.get(context);
    if (state !== undefined) {
      scheduleState.set(context, { ...state, lastStartError: `${new Date().toISOString()} digest ${current?.key ?? "?"}: Slack ${result.branch}`.slice(0, 500) });
    }
    return goTo(ProcessDigestOutbox, {});
  }
}

function allSummaries(context: Context): ItemSummary[] {
  const items: ItemSummary[] = [];
  for (const key of itemSummaries.getAllInstanceKeys(context)) {
    const summary = itemSummaries.get(context, key) as ItemSummary | undefined;
    if (summary !== undefined) {
      items.push(summary);
    }
  }
  return items;
}

/** The board fields whose values differ from what Dex holds. */
export function boardDifferences(items: readonly ItemSummary[], views: readonly { readonly issueUrl: string; readonly fields: Readonly<Record<string, string>> }[]): BoardDifference[] {
  const differences: BoardDifference[] = [];
  for (const summary of items) {
    const view = views.find((candidate) => candidate.issueUrl === summary.issueUrl);
    if (view === undefined) {
      continue;
    }
    for (const [field, value] of boardFields(summary)) {
      const dex = shownValue(value);
      const board = view.fields[field] ?? "";
      if (board !== dex) {
        differences.push({ issueNumber: summary.issueNumber, field, board, dex });
      }
    }
  }
  return differences;
}

/**
 * The one long-lived schedule, FlowID roadmap-schedule: it polls the bets
 * every 15 minutes, starts and signals the item Flows, keeps their summaries
 * and posts the digests.
 */
export class RoadmapScheduleFlow implements Flow<DigestSchedule> {
  private readonly startSchedule = new StartSchedule();
  private readonly awaitPoll = new AwaitPoll();
  private readonly recordBets = new RecordBets();
  private readonly recordPollFailure = new RecordPollFailure();
  private readonly startItems: StartItems;
  private readonly recordStartFailure = new RecordStartFailure();
  private readonly awaitDigest: AwaitDigest;
  private readonly composeDigest = new ComposeDigest();
  private readonly recordBoardPage = new RecordBoardPage();
  private readonly recordBoardReadFailure = new RecordBoardReadFailure();
  public readonly listBoardItems;
  private readonly processDigestOutbox: ProcessDigestOutbox;
  private readonly recordDigestPosted = new RecordDigestPosted();
  private readonly recordDigestFailure = new RecordDigestFailure();
  private readonly processIdeas: ProcessIdeas;
  private readonly recordIdeaIssue = new RecordIdeaIssue();
  private readonly startIdeaItem: StartIdeaItem;
  private readonly recordIdeaStartFailure = new RecordIdeaStartFailure();
  private readonly recordIdeaFailure = new RecordIdeaFailure();
  private readonly recordIdeaReply = new RecordIdeaReply();
  public readonly createIdeaIssue;
  public readonly postIdeaReply;
  private readonly deciders: readonly string[];
  public readonly listBets;
  public readonly postDigest;

  public constructor(dependencies: ScheduleDependencies) {
    this.startItems = new StartItems(dependencies);
    this.processIdeas = new ProcessIdeas(this);
    this.startIdeaItem = new StartIdeaItem(dependencies);
    this.deciders = dependencies.settings.deciders;
    this.awaitDigest = new AwaitDigest(dependencies);
    const project = dependencies.settings.project;
    this.listBoardItems = newListProjectItemsStep<{ readonly cursor: string }>({
      stepType: "ListBoardItems",
      annotations: { groupId: "digest", groupLabel: "Digest", explanation: "Read one page of the Roadmap project's items with their field values, to spot fields edited by hand." },
      connectionName: GITHUB_PROJECTS_CONNECTION,
      connection: dependencies.githubProjects,
      inputCodec: boardCursorCodec,
      mapToOperationInput: (input) => ({ owner: project.owner, projectNumber: project.number, pageSize: 100, cursor: input.cursor }),
      listed: this.recordBoardPage,
      insufficientScope: this.recordBoardReadFailure,
      authorizationRevoked: this.recordBoardReadFailure,
      notFound: this.recordBoardReadFailure,
      providerRejected: this.recordBoardReadFailure,
      invalidResponse: this.recordBoardReadFailure,
      defect: this.recordBoardReadFailure,
    });
    this.processDigestOutbox = new ProcessDigestOutbox(this);
    const { owner, name } = dependencies.settings.repository;
    this.listBets = newListIssuesStep<{ readonly page: number }>({
      stepType: "ListBets",
      annotations: { groupId: "poll", groupLabel: "Poll", explanation: "List one page of the open issues labelled bet in the roadmap repository." },
      connectionName: GITHUB_CONNECTION,
      connection: dependencies.github,
      inputCodec: pageCodec,
      mapToOperationInput: (input) => ({ owner, repository: name, state: "open", labels: [BET_LABEL], pageSize: 100, page: input.page, maxBodyCharacters: 8_000 }),
      listed: this.recordBets,
      insufficientScope: this.recordPollFailure,
      authorizationRevoked: this.recordPollFailure,
      notFound: this.recordPollFailure,
      providerRejected: this.recordPollFailure,
      invalidResponse: this.recordPollFailure,
      defect: this.recordPollFailure,
    });
    this.createIdeaIssue = newCreateIssueStep<IdeaWork & { readonly kind: "file" }>({
      stepType: "CreateIdeaIssue",
      annotations: { groupId: "ideas", groupLabel: "Slack ideas", explanation: "File the idea as an issue labelled bet in the roadmap repository." },
      connectionName: GITHUB_CONNECTION,
      connection: dependencies.github,
      inputCodec: jsonCodec<IdeaWork & { readonly kind: "file" }>({ typeName: "IdeaFiling" }),
      mapToOperationInput: (input) => ({ owner, repository: name, title: input.title, body: ideaIssueBody(input), labels: [BET_LABEL] }),
      created: this.recordIdeaIssue,
      uncertain: this.recordIdeaFailure,
      insufficientScope: this.recordIdeaFailure,
      authorizationRevoked: this.recordIdeaFailure,
      notFound: this.recordIdeaFailure,
      providerRejected: this.recordIdeaFailure,
      defect: this.recordIdeaFailure,
    });
    this.postIdeaReply = newPostThreadReplyStep<IdeaWork & { readonly kind: "reply" }>({
      stepType: "PostIdeaReply",
      annotations: { groupId: "ideas", groupLabel: "Slack ideas", explanation: "Answer under the idea message, such as why it was not filed." },
      connectionName: SLACK_CONNECTION,
      connection: dependencies.slack,
      inputCodec: jsonCodec<IdeaWork & { readonly kind: "reply" }>({ typeName: "IdeaReply" }),
      mapToOperationInput: (input) => ({ channelId: dependencies.settings.slackChannelId, threadTimestamp: input.threadTs, text: input.text }),
      sent: this.recordIdeaReply,
      providerRejected: this.recordIdeaReply,
      uncertain: this.recordIdeaReply,
      defect: this.recordIdeaReply,
    });
    this.postDigest = newPostChannelMessageStep<DigestPost>({
      stepType: "PostDigest",
      annotations: { groupId: "digest", groupLabel: "Digest", explanation: "Post one digest message to #roadmap." },
      connectionName: SLACK_CONNECTION,
      connection: dependencies.slack,
      inputCodec: postCodec,
      mapToOperationInput: (input) => ({ channelId: dependencies.settings.slackChannelId, text: input.text }),
      sent: this.recordDigestPosted,
      providerRejected: this.recordDigestFailure,
      uncertain: this.recordDigestFailure,
      defect: this.recordDigestFailure,
    });
  }

  public getFlowType(): string {
    return "RoadmapScheduleFlow";
  }

  public getSteps(): StepList<DigestSchedule> {
    return StepList.startStep(this.startSchedule).otherSteps(
      this.awaitPoll,
      this.listBets,
      this.recordBets,
      this.recordPollFailure,
      this.startItems,
      this.recordStartFailure,
      this.awaitDigest,
      this.listBoardItems,
      this.recordBoardPage,
      this.recordBoardReadFailure,
      this.composeDigest,
      this.processDigestOutbox,
      this.postDigest,
      this.recordDigestPosted,
      this.recordDigestFailure,
      this.processIdeas,
      this.createIdeaIssue,
      this.recordIdeaIssue,
      this.startIdeaItem,
      this.recordIdeaStartFailure,
      this.recordIdeaFailure,
      this.postIdeaReply,
      this.recordIdeaReply,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [scheduleState, itemSummaries, threadIndex, seenIssues, indexVersion, digestOutbox, digestCurrent, digestActive, postedDigests, boardRead, ideaQueue, ideaCurrent, ideaActive, takenIdeas],
      channels: [pollNow, digestNow],
    };
  }

  /** An item's summary after a change; an older version never replaces a newer one. */
  public recordItem(context: Context, summary: ItemSummary): RPCResult<boolean> {
    const key = String(summary.issueNumber);
    const current = itemSummaries.get(context, key) as ItemSummary | undefined;
    if (current !== undefined && current.version > summary.version) {
      return { output: false };
    }
    itemSummaries.set(context, key, summary);
    for (const ts of summary.threads) {
      threadIndex.set(context, ts, summary.issueNumber);
    }
    indexVersion.set(context, new Date().toISOString());
    return { output: true };
  }

  /** The issue number of the item whose thread has this timestamp; 0 when no item owns it. */
  public resolveThread(context: Context, threadTs: string): RPCResult<number> {
    return { output: (threadIndex.get(context, threadTs) as number | undefined) ?? 0 };
  }

  /** Every item's summary, for the API. */
  public listItems(context: Context): RPCResult<readonly ItemSummary[]> {
    return { output: allSummaries(context).sort((left, right) => left.issueNumber - right.issueNumber) };
  }

  public getScheduleStatus(context: Context): RPCResult<ScheduleState | null> {
    return { output: scheduleState.get(context) ?? null };
  }

  /**
   * A top-level `idea: ...` message in #roadmap. A decider's idea is queued to be
   * filed as a bet whose item uses the message as its thread; anyone else's is
   * ignored. A redelivery of the same message files nothing.
   */
  public fileIdea(context: Context, input: IdeaInput): RPCResult<{ readonly accepted: boolean; readonly reason?: string }> {
    const taken = takenIdeas.get(context) ?? [];
    if (taken.includes(input.threadTs)) {
      return { output: { accepted: false, reason: "duplicate" } };
    }
    if (!this.deciders.includes(input.userId)) {
      return { output: { accepted: false, reason: "only the deciders listed in ROADMAP_DECIDERS add ideas" } };
    }
    const idea = parseIdea(input.text);
    if (idea === undefined) {
      return { output: { accepted: false, reason: "not an idea: message" } };
    }
    takenIdeas.set(context, [...taken, input.threadTs].slice(-REMEMBERED_KEYS));
    const work: IdeaWork =
      idea.title === ""
        ? { kind: "reply", threadTs: input.threadTs, text: "Nothing filed: write the idea's title after `idea:` on the first line." }
        : { kind: "file", threadTs: input.threadTs, title: idea.title, body: idea.body, by: input.userId };
    ideaQueue.set(context, [...(ideaQueue.get(context) ?? []), work]);
    return { output: { accepted: work.kind === "file" }, nextSteps: [StepMovement.of(ProcessIdeas, {})] };
  }

  /** Lists the bets now instead of at the next 15-minute poll. */
  public requestPoll(context: Context, reason: string): RPCResult<boolean> {
    pollNow.publish(context, reason || "manual");
    return { output: true };
  }

  /** Posts the digest now; weekly and monthly add the agenda and the reminder. */
  public requestDigest(context: Context, request: DigestRequest): RPCResult<boolean> {
    digestNow.publish(context, { weekly: request?.weekly === true, monthly: request?.monthly === true });
    return { output: true };
  }
}

declareRPCMethod(RoadmapScheduleFlow, "recordItem", { loadAttributeMaps: [itemSummaries, threadIndex], lockAttributes: [indexVersion.lock()] });
declareRPCMethod(RoadmapScheduleFlow, "resolveThread", { inputCodec: stringCodec, loadAttributeMaps: [threadIndex] });
declareRPCMethod(RoadmapScheduleFlow, "listItems", { loadAttributeMaps: [itemSummaries] });
declareRPCMethod(RoadmapScheduleFlow, "getScheduleStatus", {});
declareRPCMethod(RoadmapScheduleFlow, "requestPoll", { inputCodec: stringCodec });
declareRPCMethod(RoadmapScheduleFlow, "fileIdea", { lockAttributes: [takenIdeas.lock(), ideaQueue.lock()] });
declareRPCMethod(RoadmapScheduleFlow, "requestDigest", {});
