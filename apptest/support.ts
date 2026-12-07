// Shared fixtures of the roadmap engine's API tests: the settings and Project
// configuration a test loads, the mock Slack and GitHub connections, the
// scripted quick-scan model, the fake research worker, the mock Roadmap project, and the
// waits that follow an item through its Steps. Nothing here reaches Slack,
// GitHub or a model.
import { FlowNotActiveOrNotFoundError, RpcLockConflictError, StepExecutionId, TimerId, type Client } from "@superdurable/dex";
import {
  GeneratedMock as GitHubMock,
  addProjectItemAdded,
  createIssueCommentCreated,
  createIssueCreated,
  listIssuesListed,
  listProjectItemsListed,
  replaceIssueLabelsReplaced,
  setProjectItemFieldUpdated,
} from "@superdurable/connector-github/mock";
import { GeneratedMock as HackerNewsMock } from "@superdurable/connector-hackernews/hackernewsmock";
import { GeneratedMock as RedditMock } from "@superdurable/connector-reddit/mock";
import { GeneratedMock as SlackMock, postChannelMessageSent, postThreadReplySent } from "@superdurable/connector-slack/mock";
import { GeneratedMock as WebFeedMock } from "@superdurable/connector-web-feed/mock";
import { ConfigurationSchema, LoadedProject } from "@superdurable/connectors-sdk/projectconfig";
import { ScriptedModelClient, type ModelRequest, type ScriptedModelReply } from "@superdurable/dex-agents/builtin-loop";

import { HACKER_NEWS_CONNECTION, REDDIT_CONNECTION, WEB_FEED_CONNECTION, type ApplicationOptions } from "../src/application.ts";
import type { BriefProposal, BriefRunner, BriefTask } from "../src/brief-contract.ts";
import type { ResearchReport, ResearchRunner, ResearchTask } from "../src/research-contract.ts";
import { GITHUB_CONNECTION, GITHUB_PROJECTS_CONNECTION, SLACK_CONNECTION, type ItemStart, type RoadmapItemFlow } from "../src/roadmap-item-flow.ts";
import type { RoadmapScheduleFlow } from "../src/roadmap-schedule-flow.ts";
import { ACTIONS, buttonValue, type Decision, type ItemState } from "../src/roadmap-types.ts";
import type { RoadmapLanguage, RoadmapSettings } from "../src/settings.ts";

export const CHANNEL = "C0ROADMAP01";
export const ALICE = "U0AAAAAAAA1";
export const BOB = "U0BBBBBBBB2";
export const STRANGER = "U0STRANGER1";
/** The timestamps Slack answers: the item's thread, and every top-level gate or review. */
export const ROOT_TS = "1764700000.000100";
export const GATE_TS = "1764700000.000200";
export const REVIEW_TS = "1764700000.000300";
export const OWNER = "your-org";
export const REPOSITORY = "roadmap";

export const SETTINGS: RoadmapSettings = {
  slackChannelId: CHANNEL,
  deciders: [ALICE, BOB],
  repository: { owner: OWNER, name: REPOSITORY },
  projectSyncEnabled: true,
  project: { owner: OWNER, number: 1 },
  language: "en",
};

/** Issue #1 as the poll lists it: the first bet of the roadmap. */
export function issueStart(labels: readonly string[] = ["bet"], number = 1, title = "Team handoff notes"): ItemStart {
  return {
    issueNumber: number,
    title,
    body: "### Idea\nTeam members hand off tasks with a shared notes page.\n### Where it came from\nCustomer calls.",
    issueUrl: `https://github.com/${OWNER}/${REPOSITORY}/issues/${number}`,
    labels,
  };
}

/** What the fake research worker proposes. */
export const REPORT: ResearchReport = {
  reportUrl: "https://example.com/research/1",
  prUrl: `https://github.com/${OWNER}/${REPOSITORY}/pull/7`,
  verdict: "Build a narrow version. Demand is real for read-only sharing; full co-editing is crowded.",
  proposed: {
    appetite: "2 weeks",
    mvp: "Read-only handoff page inside the team inbox",
    keepMetric: "15% of requesters use it weekly after 30 days",
    killDate: "2027-02-15",
    scaleCondition: "30% weekly use and two paying teams ask for write access",
  },
};

/** The research worker of the tests: answers at once, or fails as a worker that died. */
export class FakeResearchRunner implements ResearchRunner {
  public readonly tasks: ResearchTask[] = [];
  private readonly outcome: "report" | "die";
  private readonly report: ResearchReport;

  public constructor(outcome: "report" | "die" = "report", report: ResearchReport = REPORT) {
    this.outcome = outcome;
    this.report = report;
  }

  public async run(task: ResearchTask, heartbeat: (progress: string) => Promise<void>): Promise<ResearchReport> {
    this.tasks.push(task);
    await heartbeat("researching");
    if (this.outcome === "die") {
      throw new Error("the research worker lost its Claude Code session");
    }
    return this.report;
  }
}

/** A brief worker that answers at once (or after gate() resolves): MVP "CLI handoff only", kill date 2027-03-15. */
export class FakeBriefRunner implements BriefRunner {
  public readonly tasks: BriefTask[] = [];
  public gate: Promise<void> = Promise.resolve();

  public async propose(task: BriefTask, heartbeat: (progress: string) => Promise<void>): Promise<BriefProposal> {
    this.tasks.push(task);
    await heartbeat("writing");
    await this.gate;
    return {
      summary: `v${task.version} 摘要：只做 CLI（${task.notes.length} 条 notes）`,
      changes: [`Bob notes: Web view moved out of scope (${task.newNotes} new)`],
      proposed: { mvp: "CLI handoff only", killDate: "2027-03-15" },
      markdown: `# brief v${task.version}`,
      draftUrl: `https://github.com/${OWNER}/${REPOSITORY}/blob/brief/item-${task.issueNumber}/briefs/${task.issueNumber}.md`,
    };
  }

  public async publish(task: BriefTask): Promise<{ readonly url: string }> {
    this.tasks.push(task);
    return { url: `https://github.com/${OWNER}/${REPOSITORY}/blob/main/briefs/${task.issueNumber}.md` };
  }
}

/** The quick-scan model: it submits one scan, then answers that it is done. */
export class ScanModel extends ScriptedModelClient {
  public constructor() {
    super((request: ModelRequest): ScriptedModelReply => {
      if (ScriptedModelClient.toolResults(request).length > 0) {
        return { text: "Scan submitted." };
      }
      return {
        toolCalls: [
          {
            toolName: "submit_scan",
            arguments: {
              summary: "Demand: some. Top HN thread 120 points. Competitors: two products ship handoff notes.",
              sources: ["https://news.ycombinator.com/item?id=1"],
            },
          },
        ],
      };
    });
  }
}

export interface Mocks {
  readonly slack: SlackMock;
  readonly github: GitHubMock;
  /** The Roadmap project's connection: addProjectItem, setProjectItemField, listProjectItems. */
  readonly projects: GitHubMock;
  readonly hackerNews: HackerNewsMock;
  readonly reddit: RedditMock;
  readonly webFeed: WebFeedMock;
}

/** Every Slack post and GitHub write succeeds; the poll lists the issues a test names. */
export function newMocks(listed: readonly ItemStart[][] = [[issueStart()]]): Mocks {
  const mocks: Mocks = {
    slack: new SlackMock(SLACK_CONNECTION),
    github: new GitHubMock(GITHUB_CONNECTION),
    projects: new GitHubMock(GITHUB_PROJECTS_CONNECTION),
    hackerNews: new HackerNewsMock(HACKER_NEWS_CONNECTION),
    reddit: new RedditMock(REDDIT_CONNECTION),
    webFeed: new WebFeedMock(WEB_FEED_CONNECTION),
  };
  const message = (timestamp: string, threadTimestamp?: string) => ({ message: { channelId: CHANNEL, timestamp, ...(threadTimestamp ? { threadTimestamp } : {}), text: "posted" } });
  mocks.slack.postChannelMessage().when((input) => input.text.includes("Decision gate"), postChannelMessageSent(message(GATE_TS)));
  mocks.slack.postChannelMessage().when((input) => input.text.includes("Evidence review"), postChannelMessageSent(message(REVIEW_TS)));
  mocks.slack.postChannelMessage().when((input) => input.text.includes("is a new bet"), postChannelMessageSent(message(ROOT_TS)));
  mocks.slack.postThreadReply().default(postThreadReplySent(message("1764700001.000100", ROOT_TS)));
  mocks.slack.postChannelMessage().default(postChannelMessageSent(message("1764700002.000100")));
  const now = new Date().toISOString();
  const page = (starts: readonly ItemStart[]) =>
    listIssuesListed({
      issues: starts.map((start) => ({
        number: start.issueNumber,
        nodeId: `I_${start.issueNumber}`,
        title: start.title,
        body: start.body,
        bodyTruncated: false,
        state: "open",
        url: start.issueUrl,
        labels: [...start.labels],
        comments: 0,
        createdAt: now,
        updatedAt: now,
      })),
      nextPage: 0,
    });
  mocks.github.listIssues().respond(...listed.map(page));
  mocks.github.listIssues().default(page(listed[listed.length - 1] ?? []));
  mocks.github.createIssueComment().default(createIssueCommentCreated({ issueNumber: 1, commentId: 1, url: `https://github.com/${OWNER}/${REPOSITORY}/issues/1#issuecomment-1`, createdAt: now }));
  mocks.github.replaceIssueLabels().default(replaceIssueLabelsReplaced({ number: 1, labels: ["bet"], url: `https://github.com/${OWNER}/${REPOSITORY}/issues/1` }));
  mocks.github.createIssue().default(createIssueCreated({ owner: "your-org", repository: "product", title: "Build to learn", number: 42, url: "https://github.com/your-org/product/issues/42", state: "open", createdAt: now, labels: ["experimental"] }));
  mocks.projects.addProjectItem().default(addProjectItemAdded({ projectId: PROJECT_ID, itemId: BOARD_ITEM_ID, contentNodeId: "I_1" }));
  mocks.projects.setProjectItemField().default(setProjectItemFieldUpdated({ itemId: BOARD_ITEM_ID, fieldName: "any", cleared: false }));
  mocks.projects.listProjectItems().default(listProjectItemsListed({ projectId: PROJECT_ID, items: [], nextCursor: "" }));
  return mocks;
}

export const PROJECT_ID = "PVT_roadmap";
export const BOARD_ITEM_ID = "PVTI_item1";

/** The field writes the item made on the board, in order: field name and value as sent. */
export function boardWrites(mocks: Mocks): { readonly fieldName: string; readonly value: string }[] {
  return mocks.projects.setProjectItemField().calls().map((call) => ({
    fieldName: call.input.fieldName,
    value: call.input.clear ? "" : String(call.input.text ?? call.input.number ?? call.input.date ?? call.input.singleSelectOptionName ?? ""),
  }));
}

/** The Project configuration of a test: the six connections and the two Slack bindings. */
export function testProject(): LoadedProject {
  return new LoadedProject(
    ConfigurationSchema.parse({
      schemaVersion: "connectors.dex.dev/project-configuration/v1alpha3",
      scope: { projectId: "roadmap-engine-test", kind: "preview" },
      revision: 1,
      connections: [
        { connectorId: "slack", connectionName: SLACK_CONNECTION, modulePath: "@superdurable/connector-slack", provider: "slack", authMethodId: "bot-token", configuration: {} },
        { connectorId: "github", connectionName: GITHUB_PROJECTS_CONNECTION, modulePath: "@superdurable/connector-github", provider: "github", authMethodId: "github-oauth-projects", configuration: {} },
        { connectorId: "github", connectionName: GITHUB_CONNECTION, modulePath: "@superdurable/connector-github", provider: "github", authMethodId: "github-oauth-repository", configuration: {} },
        { connectorId: "hacker-news-daily", connectionName: HACKER_NEWS_CONNECTION, modulePath: "@superdurable/connector-hackernews", provider: "hacker-news", configuration: {} },
        { connectorId: "reddit", connectionName: REDDIT_CONNECTION, modulePath: "@superdurable/connector-reddit", provider: "reddit", configuration: {} },
        { connectorId: "web-feed", connectionName: WEB_FEED_CONNECTION, modulePath: "@superdurable/connector-web-feed", provider: "web-feed", configuration: {} },
      ],
      triggerBindings: [
        { connectorId: "slack", connectionName: SLACK_CONNECTION, triggerName: "buttonClicked", bindingName: "roadmap-buttons", configuration: { channelId: CHANNEL } },
        { connectorId: "slack", connectionName: SLACK_CONNECTION, triggerName: "threadReplyCreated", bindingName: "roadmap-replies", configuration: { channelId: CHANNEL, threadReplyMatcher: { posterUserIds: [ALICE, BOB] } } },
        { connectorId: "slack", connectionName: SLACK_CONNECTION, triggerName: "channelThreadCreated", bindingName: "roadmap-ideas", configuration: { channelId: CHANNEL, threadTriggerMatcher: { posterUserIds: [ALICE, BOB] } } },
      ],
      operationConfigurations: [],
    }),
    undefined,
    undefined,
    undefined,
    undefined,
  );
}

/** What a test's application loads with. */
export function options(
  mocks: Mocks,
  extra: { readonly runner?: ResearchRunner; readonly projectSync?: boolean; readonly briefRunner?: BriefRunner; readonly language?: RoadmapLanguage } = {},
): Omit<ApplicationOptions, "mode"> {
  return {
    model: new ScanModel(),
    project: testProject(),
    settings: { ...SETTINGS, projectSyncEnabled: extra.projectSync ?? true, language: extra.language ?? SETTINGS.language },
    researchRunner: extra.runner ?? new FakeResearchRunner(),
    ...(extra.briefRunner ? { briefRunner: extra.briefRunner } : {}),
    connections: {
      slack: mocks.slack.connection(),
      github: mocks.github.connection(),
      githubProjects: mocks.projects.connection(),
      hackerNews: mocks.hackerNews.connection(),
      reddit: mocks.reddit.connection(),
      webFeed: mocks.webFeed.connection(),
    },
  };
}

export function flowOf<T>(application: { readonly flows: readonly { getFlowType(): string }[] }, flowType: string): T {
  const flow = application.flows.find((candidate) => candidate.getFlowType() === flowType);
  if (flow === undefined) {
    throw new Error(`the application runs no ${flowType}`);
  }
  return flow as T;
}

export const itemFlow = (application: { readonly flows: readonly { getFlowType(): string }[] }) => flowOf<RoadmapItemFlow>(application, "RoadmapItemFlow");
export const scheduleFlow = (application: { readonly flows: readonly { getFlowType(): string }[] }) => flowOf<RoadmapScheduleFlow>(application, "RoadmapScheduleFlow");

/** The item's record as its getItem RPC answers it, once it holds what the test expects. */
export async function waitItem(
  dex: Client,
  flow: RoadmapItemFlow,
  flowId: string,
  expect: (state: ItemState, decisions: readonly Decision[]) => boolean,
  timeoutMs = 25_000,
): Promise<{ readonly item: ItemState; readonly decisions: readonly Decision[] }> {
  let last: unknown;
  for (const deadline = Date.now() + timeoutMs; ; ) {
    try {
      const record = await dex.invokeRPC(flow.getItem, flowId);
      last = record;
      if (record.item !== null && expect(record.item, record.decisions)) {
        return { item: record.item, decisions: record.decisions };
      }
    } catch (error) {
      if (!(error instanceof FlowNotActiveOrNotFoundError)) {
        throw error;
      }
    }
    if (Date.now() > deadline) {
      throw new Error(`${flowId} did not reach what the test expected; it holds ${JSON.stringify(last).slice(0, 1_500)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** Waits until a Step of the Flow is waiting (its conditions exist). */
export async function waitStep(dex: Client, flowId: string, stepType: string, timeoutMs = 25_000): Promise<void> {
  for (const deadline = Date.now() + timeoutMs; ; ) {
    const state = await dex.getFlowState(flowId).catch(() => undefined);
    if (state?.activeStepExecutions.some((step) => step.stepType === stepType && step.phase === "waiting")) {
      return;
    }
    if (Date.now() > deadline) {
      throw new Error(`${flowId} never waited in ${stepType}; active: ${JSON.stringify(state?.activeStepExecutions.map((step) => `${step.stepType}:${step.phase}`))}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** Fires a waiting Step's Timer, as if its time had come. */
export async function fireTimer(dex: Client, flowId: string, stepType: string, timerId: string): Promise<void> {
  for (const deadline = Date.now() + 25_000; ; ) {
    const state = await dex.getFlowState(flowId);
    const waiting = state.activeStepExecutions.find((step) => step.stepType === stepType && step.phase === "waiting");
    if (waiting !== undefined) {
      try {
        await dex.skipTimer(flowId, StepExecutionId.of(waiting.stepType, waiting.executionNumber), TimerId.byConditionId(timerId));
        return;
      } catch (error) {
        if (Date.now() > deadline) {
          throw error;
        }
      }
    } else if (Date.now() > deadline) {
      throw new Error(`${flowId} never waited with a pending timer in ${stepType}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** The status of a Flow run of the test's engine; empty when it never started. */
export async function statusOf(dex: Client, flowId: string): Promise<string> {
  for (let token = ""; ; ) {
    const found = await dex.searchFlows("", 100, token);
    const flow = found.flows.find((candidate) => candidate.flowId === flowId);
    if (flow !== undefined) {
      return flow.status;
    }
    if ((token = found.nextPageToken) === "") {
      return "";
    }
  }
}

export async function waitStatus(dex: Client, flowId: string, status: string): Promise<void> {
  for (const deadline = Date.now() + 25_000; ; ) {
    const current = await statusOf(dex, flowId);
    if (current === status) {
      return;
    }
    if (Date.now() > deadline) {
      throw new Error(`${flowId} is ${current || "not started"}, not ${status}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

export async function stopQuietly(dex: Client, flowId: string): Promise<void> {
  try {
    await dex.stopFlow(flowId, { reason: "the test is done with it" });
  } catch (error) {
    if (!(error instanceof FlowNotActiveOrNotFoundError)) {
      throw error;
    }
  }
}

/**
 * Calls an RPC as a Trigger delivery does: a lock conflict (a Step of the item holds the lock for a moment)
 * is retried with the same request ID, as the Trigger's durable inbox redelivers the event.
 */
async function deliver<T>(call: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await call();
    } catch (error) {
      if (!(error instanceof RpcLockConflictError) || attempt >= 50) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

/** A button click as the buttonClicked Trigger delivers it to the item. */
export function click(flow: RoadmapItemFlow, dex: Client, actionId: string, userId: string, round: number, eventId: string, issueNumber = 1, requestId = `click-${eventId}`) {
  const input = { eventId, actionId, userId, value: buttonValue(issueNumber, round) };
  return deliver(() => dex.invokeRPCWithOptions(flow.receiveClick, `item-${issueNumber}`, input, { requestId }));
}

/** A thread reply as the threadReplyCreated Trigger delivers it to the item. */
export function reply(flow: RoadmapItemFlow, dex: Client, userId: string, text: string, eventId: string, issueNumber = 1) {
  return deliver(() => dex.invokeRPCWithOptions(flow.receiveThreadReply, `item-${issueNumber}`, { eventId, userId, text }, { requestId: `reply-${eventId}` }));
}

/**
 * Starts item #1 already labelled needs-research and waits until its gate is
 * posted: the quick scan answered, the fake worker on roadmap-research
 * delivered the report, and the item waits for a decision.
 */
export async function reachGate(env: { dex: Client; application: { readonly flows: readonly { getFlowType(): string }[] }; startWorker(queue: string): Promise<void> }) {
  await env.startWorker("roadmap-research");
  const flow = itemFlow(env.application);
  await env.dex.startFlow(flow, "item-1", issueStart(["bet", "needs-research"]), { requestId: "test-item-1" });
  const record = await waitItem(env.dex, flow, "item-1", (state) => state.phase === "decide" && state.threads.includes(GATE_TS));
  await waitStep(env.dex, "item-1", "AwaitDecision");
  return { flow, ...record };
}

/** Every text the item posted to Slack, oldest first, with its buttons' action IDs. */
export function slackPosts(mocks: Mocks): { readonly text: string; readonly threadTs?: string; readonly actions: readonly string[] }[] {
  const posts: { text: string; threadTs?: string; actions: string[]; at: number }[] = [];
  let order = 0;
  for (const call of mocks.slack.postButtonMessage().calls()) {
    posts.push({ text: call.input.text, threadTs: call.input.threadTimestamp, actions: (call.input.buttons ?? []).map((button) => button.actionId), at: order++ });
  }
  for (const call of mocks.slack.postThreadReply().calls()) {
    posts.push({ text: call.input.text, threadTs: call.input.threadTimestamp, actions: [], at: order++ });
  }
  for (const call of mocks.slack.postChannelMessage().calls()) {
    posts.push({ text: call.input.text, actions: [], at: order++ });
  }
  return posts;
}

export function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}

export { ACTIONS };
