// The brief on a real engine with a fake brief worker on roadmap-research:
// notes: proposes a brief, confirm adopts it (fields and all) and publishes
// it, notes that arrive while a proposal is written get another proposal,
// and brief shows where things stand. An item writes in the language of its
// idea's title: the first test's title is Chinese, the others' English (the
// last one with ROADMAP_LANGUAGE=zh, which is only the fallback).
import { apptest } from "./apptest.ts";
import {
  FakeBriefRunner,
  FakeResearchRunner,
  BOB,
  REPORT,
  STRANGER,
  ALICE,
  assert,
  issueStart,
  itemFlow,
  newMocks,
  options,
  reachGate,
  reply,
  slackPosts,
  stopQuietly,
  waitItem,
} from "./support.ts";

{
  const mocks = newMocks([[]]);
  const briefs = new FakeBriefRunner();
  apptest(
    "TestNotesProposeABriefAndConfirmAdoptsIt",
    async (env) => {
      await env.startWorker("roadmap-research");
      const items = itemFlow(env.application);
      await env.dex.startFlow(items, "item-1", issueStart(["bet"], 1, "团队交接笔记"), { requestId: "test-item-1" });
      const started = await waitItem(env.dex, items, "item-1", (state) => state.threadTs !== undefined);
      assert(started.item.language === "zh", `a Chinese title did not make a Chinese item: ${started.item.language}`);
      const posted = (pattern: RegExp) => env.eventually(15_000, async () => slackPosts(mocks).some((post) => pattern.test(post.text)));

      // Nothing to confirm yet, and someone else's notes count for nothing.
      await reply(items, env.dex, ALICE, "confirm", "c0");
      await posted(/没有待确认的 brief 提案/);
      await reply(items, env.dex, STRANGER, "notes: make it a mobile app", "s1");

      // A decider's notes propose v1.
      await reply(items, env.dex, BOB, "notes: Web view 先不做，CLI 就够了。\nkill date 推到三月中", "n1");
      await posted(/收到 notes，正在写 brief v1 的提案/);
      await posted(/Brief v1 提案[\s\S]*只做 CLI（1 条 notes）[\s\S]*Web view moved out of scope[\s\S]*\*MVP:\* CLI handoff only[\s\S]*回复 `confirm` 采用/);
      const first = briefs.tasks[0]!;
      assert(first.mode === "propose" && first.notes.length === 1 && first.notes[0]!.by === BOB && first.newNotes === 1, `unexpected task: ${JSON.stringify(first)}`);
      assert(first.notes[0]!.text.startsWith("Web view 先不做"), "the notes lost their text");
      assert(first.language === "zh", `the brief task does not carry ROADMAP_LANGUAGE: ${first.language}`);
      // The proposal changed nothing yet.
      assert((await waitItem(env.dex, items, "item-1", () => true)).item.mvp === undefined, "a proposal wrote a field before confirm");

      // confirm adopts it: the fields change through the same checks as a reply, and the brief is published.
      await reply(items, env.dex, ALICE, "Confirm.", "c1");
      const adopted = await waitItem(env.dex, items, "item-1", (state) => state.mvp === "CLI handoff only" && state.killDate === "2027-03-15");
      assert(adopted.decisions.some((decision) => decision.action === "brief" && decision.who === ALICE), "the adoption is not in the log");
      await posted(/已采用 brief v1。字段已更新/);
      await posted(/Brief v1 已存到 GitHub：<https:\/\/github\.com\/your-org\/roadmap\/blob\/main\/briefs\/1\.md\|briefs>/);
      const publish = briefs.tasks.find((task) => task.mode === "publish")!;
      assert(publish.version === 1 && publish.markdown === "# brief v1", `unexpected publish: ${JSON.stringify(publish)}`);

      // Notes while a proposal is being written get another proposal that includes them.
      let release!: () => void;
      briefs.gate = new Promise((resolve) => (release = resolve));
      await reply(items, env.dex, ALICE, "notes: 第一个用户是我们自己", "n2");
      await posted(/正在写 brief v2 的提案/);
      await reply(items, env.dex, BOB, "notes: 同意", "n3");
      await posted(/正在生成的提案完成后，会再出一版/);
      release();
      await posted(/Brief v3 提案[\s\S]*3 条 notes/);
      const third = briefs.tasks.filter((task) => task.mode === "propose").at(-1)!;
      assert(third.version === 3 && third.newNotes === 2 && third.currentBrief === "# brief v1", `unexpected third task: ${JSON.stringify(third)}`);

      // brief shows the brief in force and the proposal waiting.
      await reply(items, env.dex, BOB, "brief", "b1");
      await posted(/\*Brief v1\*[\s\S]*全文：<https:\/\/github\.com\/your-org\/roadmap\/blob\/main\/briefs\/1\.md\|briefs>[\s\S]*v3 提案在等 `confirm`/);
      await stopQuietly(env.dex, "item-1");
    },
    options(mocks, { briefRunner: briefs }),
  );
}

{
  const mocks = newMocks([[]]);
  const briefs = new FakeBriefRunner();
  const runner = new FakeResearchRunner("report", { ...REPORT, summary: "Build a narrow version: read-only sharing first." });
  apptest(
    "TestEnglishIsTheDefaultLanguage",
    async (env) => {
      const items = itemFlow(env.application);
      await reachGate(env);
      const posted = (pattern: RegExp) => env.eventually(15_000, async () => slackPosts(mocks).some((post) => pattern.test(post.text)));
      // The gate shows the research summary under an English label, and the research task asked for English.
      await posted(/Decision gate[\s\S]*\*Summary:\*\nBuild a narrow version: read-only sharing first\./);
      assert(runner.tasks[0]?.language === "en", `the research task did not ask for English: ${JSON.stringify(runner.tasks[0])}`);

      await reply(items, env.dex, ALICE, "confirm", "c0");
      await posted(/There is no brief proposal to confirm\. Send `notes:` here with the discussion first\./);
      await reply(items, env.dex, BOB, "notes: CLI first, the Web view later.", "n1");
      await posted(/Got the notes\. Writing the brief v1 proposal; it usually takes 1 to 3 minutes\./);
      await posted(/\*Brief v1 proposal\*[\s\S]*\*Changes:\*[\s\S]*\*Fields `confirm` will update:\*[\s\S]*\*MVP:\* CLI handoff only[\s\S]*Full text: <[^|]+\|draft>[\s\S]*Reply `confirm` to adopt it/);
      assert(briefs.tasks[0]?.language === "en", `the brief task did not ask for English: ${JSON.stringify(briefs.tasks[0])}`);

      await reply(items, env.dex, ALICE, "confirm", "c1");
      await posted(/Adopted brief v1\. Fields updated: `[^`]+`(, `[^`]+`)*\. Saving it to GitHub\./);
      await posted(/Brief v1 is saved to GitHub: <https:\/\/github\.com\/your-org\/roadmap\/blob\/main\/briefs\/1\.md\|briefs>/);
      await reply(items, env.dex, BOB, "brief", "b1");
      await posted(/\*Brief v1\*[\s\S]*Full text: <[^|]+\|briefs>[\s\S]*\*Current fields:\*/);
      assert(!slackPosts(mocks).some((post) => /[\u4e00-\u9fff]/.test(post.text.replace(/v\d+ 摘要：只做 CLI（\d+ 条 notes）/, ""))), "an English item posted Chinese text of its own");
      await stopQuietly(env.dex, "item-1");
    },
    options(mocks, { runner, briefRunner: briefs }),
  );
}

{
  const mocks = newMocks([[]]);
  const briefs = new FakeBriefRunner();
  apptest(
    "TestAnEnglishIdeaWritesEnglishWhateverTheSetting",
    async (env) => {
      await env.startWorker("roadmap-research");
      const items = itemFlow(env.application);
      await env.dex.startFlow(items, "item-1", issueStart(["bet"]), { requestId: "test-item-1" });
      const started = await waitItem(env.dex, items, "item-1", (state) => state.threadTs !== undefined);
      assert(started.item.language === "en", `an English title did not make an English item: ${started.item.language}`);
      const posted = (pattern: RegExp) => env.eventually(15_000, async () => slackPosts(mocks).some((post) => pattern.test(post.text)));
      await reply(items, env.dex, ALICE, "confirm", "c0");
      await posted(/There is no brief proposal to confirm\./);
      await reply(items, env.dex, BOB, "notes: 先做 CLI，Web view 以后再说。", "n1");
      await posted(/Got the notes\. Writing the brief v1 proposal/);
      await posted(/\*Brief v1 proposal\*[\s\S]*Reply `confirm` to adopt it/);
      assert(briefs.tasks[0]?.language === "en", `the brief task did not carry the item's language: ${JSON.stringify(briefs.tasks[0])}`);
      assert(!slackPosts(mocks).some((post) => /没有待确认|收到 notes|提案/.test(post.text)), "an English item used the zh setting's texts");
      await stopQuietly(env.dex, "item-1");
    },
    options(mocks, { briefRunner: briefs, language: "zh" }),
  );
}
