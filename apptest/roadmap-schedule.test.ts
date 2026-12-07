// The schedule on a real engine: a new bet starts its item Flow, a new
// needs-research label reaches the item, a reply in an item's thread reaches
// the item through the schedule's thread index, and the digests say what the
// design asks for.
import { newTriggerContext } from "@superdurable/connectors-sdk";
import { createIssueCreated, listProjectItemsListed } from "@superdurable/connector-github/mock";

import { apptest } from "./apptest.ts";
import {
  GATE_TS,
  BOB,
  ROOT_TS,
  STRANGER,
  ALICE,
  assert,
  issueStart,
  itemFlow,
  reply,
  newMocks,
  options,
  scheduleFlow,
  slackPosts,
  stopQuietly,
  waitItem,
  waitStatus,
  waitStep,
} from "./support.ts";
import { DEFAULT_SCHEDULE, SCHEDULE_FLOW_ID } from "../src/roadmap-schedule-flow.ts";
import { newReplyTarget } from "../src/slack-triggers.ts";
import type { ItemSummary } from "../src/roadmap-types.ts";

{
  // The first poll lists bet #1; the second lists it with needs-research added.
  const mocks = newMocks([[issueStart(["bet"])], [issueStart(["bet", "needs-research"])]]);
  apptest(
    "TestNewBetStartsAnItemAndNeedsResearchStartsTheScan",
    async (env) => {
      await env.startWorker("roadmap-research");
      const schedule = scheduleFlow(env.application);
      const items = itemFlow(env.application);
      await env.dex.startFlow(schedule, SCHEDULE_FLOW_ID, DEFAULT_SCHEDULE, { requestId: "test-schedule", ignoreAlreadyStarted: true });
      const idea = await waitItem(env.dex, items, "item-1", (state) => state.stage === "Idea" && state.threadTs === ROOT_TS);
      assert(idea.item.title === "Team handoff notes" && idea.item.issueUrl.endsWith("/issues/1"), `the item did not read the issue: ${JSON.stringify(idea.item)}`);
      await waitStep(env.dex, "item-1", "WaitForResearch");
      // The item reported itself: the schedule knows its thread.
      await env.eventually(10_000, async () => (await env.dex.invokeRPC(schedule.resolveThread, SCHEDULE_FLOW_ID, ROOT_TS)) === 1);
      // A second poll sees the new label and signals the item, which starts validating.
      await env.dex.invokeRPC(schedule.requestPoll, SCHEDULE_FLOW_ID, "test");
      const validating = await waitItem(env.dex, items, "item-1", (state, decisions) => state.stage !== "Idea" && decisions.some((decision) => decision.action === "research-requested" && decision.who === "github"));
      assert(validating.item.labels.includes("needs-research"), "the item does not hold the new labels");
      // Polling again starts nothing new: one item Flow per issue.
      await env.dex.invokeRPC(schedule.requestPoll, SCHEDULE_FLOW_ID, "again");
      await env.eventually(10_000, async () => mocks.github.listIssues().calls().length >= 3);
      const starts = (await env.dex.searchFlows("", 100)).flows.filter((flow) => flow.flowType === "RoadmapItemFlow");
      assert(starts.length === 1, `expected one item Flow, found ${starts.length}`);
      assert(mocks.github.listIssues().calls().every((call) => call.input.labels?.join() === "bet" && call.input.state === "open"), "the poll did not ask for open bets");
      await stopQuietly(env.dex, "item-1");
      await stopQuietly(env.dex, "item-1-scan");
      await stopQuietly(env.dex, SCHEDULE_FLOW_ID);
    },
    options(mocks),
  );
}

{
  const mocks = newMocks([[]]);
  apptest(
    "TestThreadRepliesReachTheirItemThroughTheTrigger",
    async (env) => {
      await env.startWorker("roadmap-research");
      const schedule = scheduleFlow(env.application);
      const items = itemFlow(env.application);
      await env.dex.startFlow(schedule, SCHEDULE_FLOW_ID, DEFAULT_SCHEDULE, { requestId: "test-schedule" });
      await env.dex.startFlow(items, "item-1", issueStart(["bet", "needs-research"]), { requestId: "test-item-1" });
      await waitItem(env.dex, items, "item-1", (state) => state.phase === "decide" && state.threads.includes(GATE_TS));
      await env.eventually(10_000, async () => (await env.dex.invokeRPC(schedule.resolveThread, SCHEDULE_FLOW_ID, GATE_TS)) === 1);
      const target = newReplyTarget(env.dex, schedule, items, "C0ROADMAP01");
      const context = newTriggerContext(new AbortController().signal);
      const event = (id: string, userId: string, threadTimestamp: string, text: string) => ({
        id,
        payload: { teamId: "T1", channelId: "C0ROADMAP01", timestamp: `17647000${id.length}.000900`, threadTimestamp, userId, text },
      });
      // A decider's reply in the gate's thread edits the item.
      await target.handleTrigger(context as never, event("reply-1", BOB, GATE_TS, "appetite: 3 weeks") as never);
      await waitItem(env.dex, items, "item-1", (state) => state.appetite === "3 weeks");
      // Someone else's reply, and a reply in a thread no item owns, change nothing.
      await target.handleTrigger(context as never, event("reply-2", STRANGER, ROOT_TS, "appetite: 6 months") as never);
      await target.handleTrigger(context as never, event("reply-3", ALICE, "1700000000.000001", "appetite: 6 months") as never);
      const after = await waitItem(env.dex, items, "item-1", () => true);
      assert(after.item.appetite === "3 weeks", `an unowned or disallowed reply edited the item: ${after.item.appetite}`);
      assert(after.decisions.filter((decision) => decision.action === "edit").length === 1, "the log holds edits nobody allowed made");
      await env.eventually(10_000, async () => slackPosts(mocks).some((post) => post.text.includes("Updated: `appetite: 3 weeks`")));
      await stopQuietly(env.dex, "item-1");
      await stopQuietly(env.dex, SCHEDULE_FLOW_ID);
    },
    options(mocks),
  );
}

{
  const mocks = newMocks([[]]);
  const IDEA_TS = "1764700500.000100";
  mocks.github.createIssue().default(
    createIssueCreated({ owner: "your-org", repository: "roadmap", title: "Dark mode", number: 7, url: "https://github.com/your-org/roadmap/issues/7", state: "open", createdAt: new Date().toISOString(), labels: ["bet"] }),
  );
  apptest(
    "TestSlackIdeaFilesABetOnItsOwnThread",
    async (env) => {
      await env.startWorker("roadmap-research");
      const schedule = scheduleFlow(env.application);
      const items = itemFlow(env.application);
      await env.dex.startFlow(schedule, SCHEDULE_FLOW_ID, DEFAULT_SCHEDULE, { requestId: "test-schedule" });
      const file = (eventId: string, userId: string, threadTs: string, text: string) =>
        env.dex.invokeRPCWithOptions(schedule.fileIdea, SCHEDULE_FLOW_ID, { eventId, userId, threadTs, text }, { requestId: `idea-${eventId}` });
      // Someone who is not a decider files nothing.
      const refused = await file("e0", STRANGER, "1764700400.000100", "idea: Not mine");
      assert(refused.accepted === false, "a stranger's idea was accepted");
      // A decider's idea becomes issue #7, labelled bet, and its message becomes the item's thread.
      const accepted = await file("e1", ALICE, IDEA_TS, "idea: Dark mode\nTwo people's agents pass work with context.");
      assert(accepted.accepted === true, `the decider's idea was refused: ${JSON.stringify(accepted)}`);
      const filed = await waitItem(env.dex, items, "item-7", (state) => state.stage === "Idea" && state.threadTs === IDEA_TS);
      assert(filed.item.title === "Dark mode" && filed.item.issueUrl.endsWith("/issues/7"), `the item did not take the new issue: ${JSON.stringify(filed.item)}`);
      assert(filed.decisions.some((decision) => decision.action === "intake" && decision.who === ALICE), "the log does not say who filed it");
      const creates = mocks.github.createIssue().calls();
      assert(creates.length === 1 && creates[0]!.input.title === "Dark mode" && creates[0]!.input.labels?.join() === "bet", `unexpected issue writes: ${JSON.stringify(creates.map((call) => call.input))}`);
      assert(String(creates[0]!.input.body).includes("Two people's agents pass work with context."), "the issue body lost the idea's detail");
      // The item answers under the idea message instead of posting a new thread.
      await env.eventually(10_000, async () => slackPosts(mocks).some((post) => post.threadTs === IDEA_TS && post.text.includes("is a new bet")));
      assert(mocks.slack.postButtonMessage().calls().length === 0, "the item posted its own top-level thread");
      assert((await env.dex.invokeRPC(schedule.resolveThread, SCHEDULE_FLOW_ID, IDEA_TS)) === 7, "replies under the idea would not reach the item");
      // A redelivery of the same message files nothing more.
      const again = await file("e1-redelivered", ALICE, IDEA_TS, "idea: Dark mode");
      assert(again.accepted === false && mocks.github.createIssue().calls().length === 1, "a redelivered idea was filed twice");
      // An empty idea is answered, not filed.
      await file("e2", BOB, "1764700600.000100", "idea:");
      await env.eventually(10_000, async () => slackPosts(mocks).some((post) => post.threadTs === "1764700600.000100" && post.text.includes("Nothing filed")));
      // A poll that now lists #7 does not start it twice.
      mocks.github.listIssues().default(
        (await import("@superdurable/connector-github/mock")).listIssuesListed({
          issues: [{ number: 7, nodeId: "I_7", title: "Dark mode", body: "", bodyTruncated: false, state: "open", url: filed.item.issueUrl, labels: ["bet"], comments: 0, createdAt: "", updatedAt: "" }],
          nextPage: 0,
        }),
      );
      await env.dex.invokeRPC(schedule.requestPoll, SCHEDULE_FLOW_ID, "after-idea");
      await env.eventually(10_000, async () => mocks.github.listIssues().calls().length >= 2);
      const flows = (await env.dex.searchFlows("", 100)).flows.filter((flow) => flow.flowType === "RoadmapItemFlow");
      assert(flows.length === 1, `expected one item Flow, found ${flows.length}`);
      // A typo is answered with the command, and nothing moves.
      await reply(items, env.dex, ALICE, "reserch", "n1", 7);
      await env.eventually(10_000, async () => slackPosts(mocks).some((post) => post.threadTs === IDEA_TS && post.text.includes("Did you mean `research`")));
      assert((await waitItem(env.dex, items, "item-7", () => true)).item.phase === "idea", "a near miss moved the item");
      // help says what to reply now; kill drops the idea at once.
      await reply(items, env.dex, BOB, "help", "h1", 7);
      await env.eventually(10_000, async () => slackPosts(mocks).some((post) => post.text.includes("is at *Idea*") && post.text.includes("`research`")));
      await reply(items, env.dex, ALICE, "kill", "k1", 7);
      const killed = await waitItem(env.dex, items, "item-7", (state) => state.phase === "killed");
      assert(killed.decisions.some((decision) => decision.action === "kill" && decision.who === ALICE), "the drop is not in the log");
      await waitStatus(env.dex, "item-7", "completed");
      await stopQuietly(env.dex, SCHEDULE_FLOW_ID);
    },
    options(mocks),
  );
}

/** A summary as an item reports it, with the decision log a test names. */
function summary(number: number, over: Partial<ItemSummary>): ItemSummary {
  return {
    issueNumber: number,
    title: `Bet ${number}`,
    issueUrl: `https://github.com/your-org/roadmap/issues/${number}`,
    stage: "Idea",
    phase: "idea",
    stageSince: new Date().toISOString(),
    decisions: [],
    threads: [],
    version: 1,
    ...over,
  };
}

{
  const mocks = newMocks([[]]);
  // The board lists two pages; issue #3 on the second shows a Stage and an Appetite someone edited by hand.
  const boardItem = (number: number, fields: Record<string, string>) => ({
    itemId: `PVTI_${number}`,
    contentType: "issue",
    isArchived: false,
    updatedAt: new Date().toISOString(),
    number,
    url: `https://github.com/your-org/roadmap/issues/${number}`,
    fieldValues: Object.entries(fields).map(([fieldName, value]) =>
      fieldName === "Stage" ? { fieldId: `F_${fieldName}`, fieldName, kind: "singleSelect", singleSelectOptionName: value } : { fieldId: `F_${fieldName}`, fieldName, kind: "text", text: value },
    ),
    fieldValuesTruncated: false,
  });
  mocks.projects.listProjectItems().respond(
    listProjectItemsListed({ projectId: "PVT_roadmap", items: [boardItem(5, { Stage: "Review", "Keep metric": "two paying teams" })], nextCursor: "page-2" }),
    listProjectItemsListed({ projectId: "PVT_roadmap", items: [boardItem(3, { Stage: "Decide", Appetite: "6 weeks", "Keep metric": "15% weekly use" })], nextCursor: "" }),
  );
  apptest(
    "TestDigestsReportWhatTheDesignAsks",
    async (env) => {
      const schedule = scheduleFlow(env.application);
      await env.dex.startFlow(schedule, SCHEDULE_FLOW_ID, DEFAULT_SCHEDULE, { requestId: "test-schedule" });
      const now = Date.now();
      const at = (daysAgo: number) => new Date(now - daysAgo * 86_400_000).toISOString();
      const day = (daysAhead: number) => new Date(now + daysAhead * 86_400_000).toISOString().slice(0, 10);
      const reports: ItemSummary[] = [
        // New since the last digest, with research requested.
        summary(1, { decisions: [{ at: at(0.1), who: "engine", action: "intake", note: "" }, { at: at(0.05), who: "github", action: "research-requested", note: "" }] }),
        // At the gate for 5 days; approved yesterday by Alice, 2 days after its research result.
        summary(2, {
          stage: "Decide",
          phase: "veto",
          stageSince: at(5),
          verdict: "Build a narrow version.",
          decisions: [{ at: at(2.5), who: "engine", action: "research-result", note: "" }, { at: at(0.5), who: "U0AAAAAAAA1", action: "approve", note: "" }],
        }),
        // In Learn with a kill date in 3 days; its board Appetite was edited by hand.
        summary(3, { stage: "Learn", phase: "learn", killDate: day(3), keepMetric: "15% weekly use", appetite: "2 weeks", decisions: [] }),
        // Killed by default after its review.
        summary(4, {
          stage: "Killed",
          phase: "killed",
          killDate: day(-6),
          decisions: [{ at: at(8), who: "engine", action: "review-started", note: "" }, { at: at(0.2), who: "engine", action: "kill", note: "" }],
        }),
        // In review; the board refused one of its values yesterday.
        summary(5, {
          stage: "Review",
          phase: "review",
          keepMetric: "two paying teams",
          decisions: [{ at: at(0.3), who: "engine", action: "board", note: 'The Roadmap project has no option Horizon "Soon" (optionNotFound).' }],
        }),
      ];
      for (const report of reports) {
        await env.dex.invokeRPC(schedule.recordItem, SCHEDULE_FLOW_ID, report);
      }
      await env.dex.invokeRPC(schedule.requestDigest, SCHEDULE_FLOW_ID, { weekly: true, monthly: true });
      await env.eventually(20_000, async () => mocks.slack.postChannelMessage().calls().length >= 3);
      const [daily, weekly, monthly] = mocks.slack.postChannelMessage().calls().map((call) => call.input.text);
      const expectations: [string, string | undefined, string][] = [
        ["new items", daily, "*New items and signals*"],
        ["new item #1", daily, "|#1> Bet 1 (Idea)"],
        ["research signal", daily, "Bet 1: research requested"],
        ["stuck at the gate", daily, "Bet 2: at the gate for 5 days"],
        ["kill date soon", daily, `Bet 3: kill date ${day(3)}`],
        ["yesterday's decision", daily, "Bet 2: approve by <@U0AAAAAAAA1>"],
        ["auto-kill", daily, "Bet 4: *killed by default*"],
        ["hand edit", daily, '#3 Appetite: the board shows "6 weeks", Dex holds "2 weeks"'],
        ["hand edit of a single select", daily, '#3 Stage: the board shows "Decide", Dex holds "Learn"'],
        ["board problem", daily, 'Bet 5: The Roadmap project has no option Horizon "Soon"'],
        ["agenda gate", weekly, "Bet 2 (in the veto window)"],
        ["agenda review", weekly, "Bet 5: keep metric two paying teams"],
        ["evidence to decision", weekly, "*Evidence to decision:* 2.0 days median (1 decision"],
        ["killed on time", weekly, "*Killed on time:* 100% (1 of 1"],
        ["revert rate later", weekly, "*Revert rate:* not measured yet"],
        ["monthly", monthly, "Rerun `IMPOSSIBLE.md`"],
      ];
      for (const [what, text, expected] of expectations) {
        assert(text?.includes(expected), `the digest lacks ${what} (${expected}):\n${text}`);
      }
      // Both board pages were read; #5 matches on the fields Dex holds, so only the differences are listed.
      const pages = mocks.projects.listProjectItems().calls().map((call) => call.input.cursor ?? "");
      assert(JSON.stringify(pages) === JSON.stringify(["", "page-2"]), `the board pages read: ${JSON.stringify(pages)}`);
      assert(!daily?.includes("#5 Keep metric"), "a field that matches was listed as edited");
      // The same run is never posted twice: a second request is a new run with its own key.
      const status = await env.dex.invokeRPC(schedule.getScheduleStatus, SCHEDULE_FLOW_ID);
      assert(status?.manualRuns === 1 && status.lastDigestAt !== undefined, `schedule status: ${JSON.stringify(status)}`);
      await stopQuietly(env.dex, SCHEDULE_FLOW_ID);
    },
    options(mocks),
  );
}
