// The item's lifecycle on a real engine, with mock Slack and GitHub, a
// scripted quick-scan model and a fake research worker on roadmap-research:
// research reaches the gate; Approve holds for the veto window and then
// Learn; a veto returns to the gate; only the deciders count; the kill date
// starts the review; and a review nobody decides kills the item.
import { apptest } from "./apptest.ts";
import {
  ACTIONS,
  FakeResearchRunner,
  BOB,
  REPORT,
  REVIEW_TS,
  ROOT_TS,
  STRANGER,
  ALICE,
  assert,
  boardWrites,
  click,
  fireTimer,
  newMocks,
  options,
  reachGate,
  reply,
  slackPosts,
  statusOf,
  stopQuietly,
  waitItem,
  waitStatus,
  waitStep,
} from "./support.ts";

{
  const mocks = newMocks();
  const runner = new FakeResearchRunner();
  apptest(
    "TestResearchPostsTheGate",
    async (env) => {
      const { item, decisions } = await reachGate(env);
      // The research ran once, on the research worker's queue, with the quick scan.
      assert(runner.tasks.length === 1 && runner.tasks[0]!.quickScan.includes("120 points"), `the research task did not carry the quick scan: ${JSON.stringify(runner.tasks)}`);
      assert((await statusOf(env.dex, "research-item-1-0")) === "completed", "the research Flow did not complete");
      assert((await statusOf(env.dex, "item-1-scan")) === "cancelled", "the quick-scan session was left running");
      // The proposal fills the gate fields, and the decision log says where they came from.
      assert(item.stage === "Decide" && item.round === 1 && item.killDate === "2027-02-15" && item.keepMetric === REPORT.proposed.keepMetric, `gate fields: ${JSON.stringify(item)}`);
      assert(item.researchUrl === REPORT.reportUrl && item.verdict === REPORT.verdict, "the report link and verdict are missing");
      assert(decisions.map((decision) => decision.action).join(",") === "intake,research-requested,quick-scan,research-result", `decisions: ${decisions.map((d) => d.action)}`);
      const posts = slackPosts(mocks);
      // Plain messages only: the Slack app gets no button clicks, so each message names the reply.
      assert(mocks.slack.postButtonMessage().calls().length === 0, "the item posted a button message");
      const root = posts.find((post) => post.text.includes("is a new bet"));
      assert(root !== undefined && root.threadTs === undefined && root.text.includes("`research`"), "the item's thread was not opened with the research reply");
      const scan = posts.find((post) => post.text.includes("Quick scan"));
      assert(scan?.threadTs === ROOT_TS && scan.text.includes("120 points"), `the quick scan was not posted in the item's thread: ${JSON.stringify(scan)}`);
      const gate = posts.find((post) => post.text.includes("Decision gate"));
      assert(gate !== undefined && gate.threadTs === undefined, "the gate was not posted to the channel");
      assert(["`approve`", "`change scope`", "`not now`", "`kill`"].every((word) => gate.text.includes(word)), `the gate does not name the replies: ${gate.text}`);
      assert(gate.text.includes(REPORT.proposed.mvp) && gate.text.includes("2027-02-15") && gate.text.includes(REPORT.verdict.slice(0, 30)), "the gate does not show the proposal");
      // The board and the issue's stage label follow the stage. The issue is added to the board once, and a
      // field is written only when its shown value changes.
      await env.eventually(10_000, async () => boardWrites(mocks).some((write) => write.fieldName === "Stage" && write.value === "Decide"));
      await env.eventually(10_000, async () => mocks.github.replaceIssueLabels().calls().some((call) => call.input.labels?.includes("stage:decide") === true));
      await env.eventually(10_000, async () => boardWrites(mocks).some((write) => write.fieldName === "Kill date" && write.value === "2027-02-15"));
      const added = mocks.projects.addProjectItem().calls();
      assert(added.length === 1 && added[0]!.input.contentUrl === item.issueUrl && added[0]!.input.projectNumber === 1 && added[0]!.input.owner === "your-org", `the issue was not added to the board once: ${JSON.stringify(added.map((call) => call.input))}`);
      const lastWritten = new Map<string, string>();
      for (const write of boardWrites(mocks)) {
        assert(lastWritten.get(write.fieldName) !== write.value, `the board field ${write.fieldName} was written again with the same value ${write.value}`);
        lastWritten.set(write.fieldName, write.value);
      }
      await stopQuietly(env.dex, "item-1");
    },
    options(mocks, { runner }),
  );
}

{
  const mocks = newMocks();
  apptest(
    "TestApproveHoldsForTheVetoWindowThenLearns",
    async (env) => {
      const { flow } = await reachGate(env);
      // The gate names a build repository; the edit is acknowledged in the thread.
      const edited = await reply(flow, env.dex, BOB, "build repo: your-org/product\nsounds good", "reply-1");
      assert(edited.accepted, `the edit was refused: ${JSON.stringify(edited)}`);
      const approved = await click(flow, env.dex, ACTIONS.approve, ALICE, 1, "click-approve");
      assert(approved.accepted, `Alice's Approve was refused: ${JSON.stringify(approved)}`);
      // The same click again, past Dex's request-ID window, is a duplicate the item itself recognizes.
      const again = await click(flow, env.dex, ACTIONS.approve, ALICE, 1, "click-approve", 1, "click-approve-late");
      assert(again.duplicate === true, "a redelivered click was applied twice");
      const veto = await waitItem(env.dex, flow, "item-1", (state) => state.phase === "veto");
      assert(veto.item.pending?.action === "approve" && veto.item.pending.by === ALICE, "the pending decision is not Alice's Approve");
      await waitStep(env.dex, "item-1", "VetoWindow");
      await env.eventually(10_000, async () => slackPosts(mocks).some((post) => post.text.includes("`veto`") && post.text.includes(`<@${BOB}>`)));
      await env.eventually(10_000, async () => mocks.github.createIssueComment().calls().some((call) => call.input.body.includes("Roadmap decision: approve")));
      // Nobody vetoes within 24 hours: Learn, with the build issue in the named repository.
      await fireTimer(env.dex, "item-1", "VetoWindow", "veto-window");
      const learn = await waitItem(env.dex, flow, "item-1", (state, decisions) => state.stage === "Learn" && decisions.some((decision) => decision.action === "confirmed"));
      assert(learn.item.buildRepository === "your-org/product", "the build repository edit was lost");
      await env.eventually(10_000, async () => mocks.github.createIssue().calls().some((call) => call.input.owner === "your-org" && call.input.repository === "product"));
      await env.eventually(10_000, async () => slackPosts(mocks).some((post) => post.text.includes("your-org/product#42")));
      await waitStep(env.dex, "item-1", "AwaitKillReminder");
      assert(mocks.github.createIssue().calls().length === 1, "the build issue was filed more than once");
      await stopQuietly(env.dex, "item-1");
    },
    options(mocks),
  );
}

{
  const mocks = newMocks();
  apptest(
    "TestCommandWithContext",
    async (env) => {
      const { flow } = await reachGate(env);
      const why = "we are building a community post watch for Reddit and Hacker News first, validate first before using paid API for X";
      // A command, a dash and context: the command applies and the context is posted on the issue as typed.
      const scoped = await reply(flow, env.dex, ALICE, `change scope - ${why}`, "reply-scope");
      assert(scoped.accepted, `change scope with context was refused: ${JSON.stringify(scoped)}`);
      await env.eventually(10_000, async () => mocks.github.createIssueComment().calls().some((call) => call.input.body.endsWith(`> ${why}`) && call.input.body.includes("`change scope`")));
      await env.eventually(10_000, async () => slackPosts(mocks).some((post) => post.text.includes("asked to change the scope")));
      const waiting = await waitItem(env.dex, flow, "item-1", (state) => state.awaitingScope === true);
      assert(waiting.decisions.some((decision) => decision.action === "context" && decision.note === `change scope: ${why}`), "the context is not in the decision log");
      // A command with field lines in its context edits them first: the gate posts again with the new MVP.
      await reply(flow, env.dex, BOB, "change scope\nmvp: Reddit and HN watch\nX later", "reply-scope-2");
      await env.eventually(10_000, async () => slackPosts(mocks).filter((post) => post.text.includes("Decision gate")).length === 2);
      const gates = slackPosts(mocks).filter((post) => post.text.includes("Decision gate"));
      assert(gates[1]!.text.includes("Reddit and HN watch"), `the second gate lacks the new MVP: ${gates[1]!.text}`);
      // A command word, a space and more words is not applied; the thread gets a hint.
      const spaced = await reply(flow, env.dex, ALICE, "kill it is not worth the X bill", "reply-spaced");
      assert(!spaced.accepted, "a command without a separator was applied");
      await env.eventually(10_000, async () => slackPosts(mocks).some((post) => post.text.includes("put a dash or a line break after it")));
      await stopQuietly(env.dex, "item-1");
    },
    options(mocks),
  );
}

{
  const mocks = newMocks();
  apptest(
    "TestVetoReturnsToTheGate",
    async (env) => {
      const { flow } = await reachGate(env);
      await click(flow, env.dex, ACTIONS.kill, BOB, 1, "click-kill");
      await waitItem(env.dex, flow, "item-1", (state) => state.phase === "veto");
      await waitStep(env.dex, "item-1", "VetoWindow");
      // The decider who decided cannot veto it; another decider can.
      const own = await click(flow, env.dex, ACTIONS.veto, BOB, 1, "click-own-veto");
      assert(!own.accepted, "a decider vetoed their own decision");
      const vetoed = await click(flow, env.dex, ACTIONS.veto, ALICE, 1, "click-veto");
      assert(vetoed.accepted, `Alice's veto was refused: ${JSON.stringify(vetoed)}`);
      const back = await waitItem(env.dex, flow, "item-1", (state) => state.phase === "decide" && state.round === 2);
      assert(back.decisions.some((decision) => decision.action === "veto" && decision.who === ALICE), "the veto is not in the decision log");
      await waitStep(env.dex, "item-1", "AwaitDecision");
      // A second gate is posted; a click on the first one no longer decides.
      await env.eventually(10_000, async () => slackPosts(mocks).filter((post) => post.text.includes("Decision gate")).length === 2);
      const stale = await click(flow, env.dex, ACTIONS.approve, ALICE, 1, "click-stale");
      assert(!stale.accepted, "a click on the old gate decided");
      // With PROJECT_SYNC_ENABLED off the board is never touched.
      assert(mocks.projects.addProjectItem().calls().length === 0 && mocks.projects.setProjectItemField().calls().length === 0, "project sync is off but the board was written");
      await stopQuietly(env.dex, "item-1");
    },
    options(mocks, { projectSync: false }),
  );
}

{
  const mocks = newMocks();
  apptest(
    "TestOnlyDecidersDecideAndApproveNeedsTheRule1Fields",
    async (env) => {
      const { flow } = await reachGate(env);
      const stranger = await click(flow, env.dex, ACTIONS.approve, STRANGER, 1, "click-stranger");
      assert(!stranger.accepted && /ROADMAP_DECIDERS/.test(stranger.reason ?? ""), `a stranger's click was accepted: ${JSON.stringify(stranger)}`);
      const strangerEdit = await reply(flow, env.dex, STRANGER, "kill date: 2030-01-01", "reply-stranger");
      assert(!strangerEdit.accepted, "a stranger edited a field");
      // Clearing the keep metric is not possible by edit, so a new item state without one is tested through a
      // past kill date: Approve refuses and says what is missing.
      await reply(flow, env.dex, ALICE, "kill date: 2020-01-01", "reply-past");
      await waitItem(env.dex, flow, "item-1", (state) => state.killDate === "2020-01-01");
      await click(flow, env.dex, ACTIONS.approve, ALICE, 1, "click-approve-early");
      await env.eventually(10_000, async () => slackPosts(mocks).some((post) => post.text.includes("Approve needs a kill date after today")));
      const still = await waitItem(env.dex, flow, "item-1", (state) => state.phase === "decide");
      assert(still.item.killDate === "2020-01-01" && still.item.pending === undefined, "the refused Approve changed the item");
      assert(!still.decisions.some((decision) => decision.action === "approve"), "a refused Approve was logged as a decision");
      await waitStep(env.dex, "item-1", "AwaitDecision");
      await stopQuietly(env.dex, "item-1");
    },
    options(mocks),
  );
}

{
  const mocks = newMocks();
  apptest(
    "TestKillDateStartsTheReviewAndSilenceKills",
    async (env) => {
      const { flow } = await reachGate(env);
      await click(flow, env.dex, ACTIONS.approve, BOB, 1, "click-approve");
      await waitStep(env.dex, "item-1", "VetoWindow");
      await fireTimer(env.dex, "item-1", "VetoWindow", "veto-window");
      // Learn: the 7-day reminder, then the kill date.
      await fireTimer(env.dex, "item-1", "AwaitKillReminder", "kill-reminder");
      await env.eventually(10_000, async () => slackPosts(mocks).some((post) => post.text.includes("is in 7 days (2027-02-15)")));
      await reply(flow, env.dex, ALICE, "evidence: 9% of requesters used it weekly", "reply-evidence");
      await fireTimer(env.dex, "item-1", "AwaitKillDate", "kill-date");
      const review = await waitItem(env.dex, flow, "item-1", (state) => state.stage === "Review" && state.threads.includes(REVIEW_TS));
      assert(review.item.round === 2, "the review is not a new round");
      const posted = slackPosts(mocks).find((post) => post.text.includes("Evidence review"));
      assert(posted !== undefined && posted.text.includes("9% of requesters") && posted.text.includes(REPORT.proposed.keepMetric), "the review lacks the keep metric or the evidence");
      assert(["`keep`", "`extend`", "`kill`"].every((word) => posted.text.includes(word)), `the review does not name the replies: ${posted.text}`);
      // Extend once needs a new kill date first.
      await waitStep(env.dex, "item-1", "AwaitReview");
      await click(flow, env.dex, ACTIONS.extend, ALICE, 2, "click-extend");
      await env.eventually(10_000, async () => slackPosts(mocks).some((post) => post.text.includes("Extend once needs a new kill date")));
      // Nobody decides within 7 days: killed by default.
      await waitStep(env.dex, "item-1", "AwaitReview");
      await fireTimer(env.dex, "item-1", "AwaitReview", "review-deadline");
      await waitStatus(env.dex, "item-1", "completed");
      const comments = mocks.github.createIssueComment().calls().map((call) => call.input.body);
      assert(comments.some((body) => body.includes("NOT-DOING.md") && body.includes("| Team handoff notes | Review |")), `no NOT-DOING line: ${comments.join("\n---\n").slice(0, 1_000)}`);
      assert(mocks.github.replaceIssueLabels().calls().some((call) => call.input.labels?.includes("stage:killed") === true), "the issue is not labelled stage:killed");
      assert(slackPosts(mocks).some((post) => post.text.includes("is killed")), "the thread was not told");
    },
    options(mocks),
  );
}

{
  const mocks = newMocks();
  apptest(
    "TestResearchWorkerThatDiesReportsOutcomeUnknown",
    async (env) => {
      const { item, decisions } = await reachGate(env);
      assert(item.researchOutcome === "unknown" && item.verdict === undefined, `the item did not record outcome unknown: ${JSON.stringify(item)}`);
      assert(decisions.some((decision) => decision.action === "research-result" && decision.note.includes("Outcome unknown")), "the log does not say outcome unknown");
      const gate = slackPosts(mocks).find((post) => post.text.includes("Decision gate"));
      assert(gate?.text.includes("outcome unknown") === true, "the gate does not say the outcome is unknown");
      assert((await statusOf(env.dex, "research-item-1-0")) === "completed", "the research Flow did not end after one attempt");
      await stopQuietly(env.dex, "item-1");
    },
    options(mocks, { runner: new FakeResearchRunner("die") }),
  );
}

