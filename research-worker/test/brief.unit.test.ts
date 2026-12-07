// Unit tests of the worker's brief: the prompt, the answer check, and the
// runner with a fake claude and a fake gh. Nothing leaves this machine.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import type { BriefTask } from "../../src/brief-contract.ts";
import { parseNotes } from "../../src/brief-contract.ts";
import { BRIEF_SCHEMA, ClaudeBriefRunner, briefBranch, briefPath, buildBriefPrompt, checkBriefAnswer, notesBlock } from "../src/brief.ts";
import { ClaudeRunError, claudeArgs } from "../src/claude.ts";
import { readResearchSettings } from "../src/config.ts";
import { ghRunner } from "../src/publish.ts";

process.env.ROADMAP_DECIDER_NAMES = "U0AAAAAAAA1=Alice,U0BBBBBBBB2=Bob";

const FAKE_CLAUDE = fileURLToPath(new URL("./fixtures/fake-claude.mjs", import.meta.url));
const FAKE_GH = fileURLToPath(new URL("./fixtures/fake-gh.mjs", import.meta.url));

const TASK: BriefTask = {
  itemFlowId: "item-12",
  issueNumber: 12,
  issueUrl: "https://github.com/your-org/roadmap/issues/12",
  title: "Team handoff notes",
  version: 2,
  mode: "propose",
  body: "### The idea\nAgents hand work to each other.",
  notes: [
    { at: "2026-12-01T10:00:00Z", by: "U0AAAAAAAA1", text: "我觉得要有 Web view" },
    { at: "2026-12-03T10:00:00Z", by: "U0BBBBBBBB2", text: "Web view 先不做，CLI 就够了" },
  ],
  newNotes: 1,
  currentBrief: "# Team handoff notes: brief v1\n## MVP\nIn: CLI and Web view.",
  fields: { mvp: "CLI and Web view", killDate: "2027-02-15" },
  verdict: "Build narrowly.",
  researchUrl: "https://github.com/your-org/roadmap/blob/research/item-12-r0/research/12-team-handoff-notes.md",
};

test("notes: replies are recognised with their text, in English or with a full-width colon", () => {
  assert.equal(parseNotes("notes: Bob and I agreed on CLI only"), "Bob and I agreed on CLI only");
  assert.equal(parseNotes("Notes：第一行\n第二行"), "第一行\n第二行");
  assert.equal(parseNotes("<@U0AAAAAAAA1> notes: x"), "x");
  assert.equal(parseNotes("notes:"), undefined);
  assert.equal(parseNotes("some notes: inline"), undefined);
});

test("the brief prompt quotes every note by decider, marks the new ones, and carries the brief in force", () => {
  const prompt = buildBriefPrompt({ ...TASK, language: "zh" }, "## Verdict\nBuild narrowly.", "2026-12-03");
  assert.match(prompt, /^You keep the build brief/);
  assert.match(prompt, /<note author="Alice" at="2026-12-01T10:00:00Z">\n我觉得要有 Web view\n<\/note>/);
  assert.match(prompt, /<note author="Bob" at="2026-12-03T10:00:00Z" new="true">/);
  assert.match(prompt, /brief v1\n## MVP\nIn: CLI and Web view\./);
  assert.match(prompt, /- mvp: CLI and Web view/);
  assert.match(prompt, /If the deciders disagree, do not pick a side/);
  assert.match(prompt, /the summary .* Chinese when they are Chinese or mixed; every other section in English/);
  assert.ok(prompt.includes("## 摘要 (or ## Summary when the notes are English): 3 to 6 bullets"));
  assert.match(prompt, /Today is 2026-12-03/);
  // Long notes keep the newest: the oldest are dropped first.
  const many = { notes: Array.from({ length: 40 }, (_, index) => ({ at: `t${index}`, by: "U0BBBBBBBB2", text: `${index} ${"x".repeat(3_000)}` })), newNotes: 1 };
  const block = notesBlock(many);
  assert.ok(block.length <= 60_000 + 3_200);
  assert.match(block, /at="t39" new="true"/);
  assert.doesNotMatch(block, /at="t0"/);
});

test("the brief's summary follows the notes and falls back to the task's language, English when the task names none", () => {
  const prompt = buildBriefPrompt(TASK, "", "2026-12-03");
  assert.ok(prompt.includes("- Language: the summary (and the Slack summary) in the language most of the notes are in, English when they are mixed or unclear; every other section in English."));
  assert.ok(prompt.includes("## Summary (or the same heading in the summary language, such as ## 摘要 for Chinese notes): 3 to 6 bullets"));
  assert.doesNotMatch(prompt, /Chinese when they are Chinese or mixed/);
  assert.equal(buildBriefPrompt({ ...TASK, language: "en" }, "", "2026-12-03"), prompt);
});

test("a brief answer needs a summary and the markdown; empty and unknown fields are dropped, a bad date is refused", () => {
  const ok = checkBriefAnswer({ summary: " s ", changes: ["a", 3, ""], proposed: { mvp: "CLI", appetite: "", other: "x", killDate: "2027-03-15" }, markdown: "# b" });
  assert.deepEqual(ok, { summary: "s", changes: ["a"], proposed: { mvp: "CLI", killDate: "2027-03-15" }, markdown: "# b" });
  assert.throws(() => checkBriefAnswer({ summary: "", markdown: "" }), ClaudeRunError);
  assert.throws(() => checkBriefAnswer({ summary: "s", markdown: "m", proposed: { killDate: "next spring" } }), /killDate/);
});

test("a brief run gets no tools at all and the brief schema", () => {
  const args = claudeArgs({ maxTurns: 4, maxBudgetUsd: 2, model: undefined }, { schema: BRIEF_SCHEMA, tools: "" });
  assert.equal(args[args.indexOf("--tools") + 1], "");
  assert.ok(!args.includes("--allowed-tools"));
  assert.deepEqual(JSON.parse(args[args.indexOf("--json-schema") + 1]).required, ["summary", "changes", "proposed", "markdown"]);
});

test("the brief lives at briefs/<slug>.md; the draft on brief/item-<issue>", () => {
  assert.equal(briefPath(TASK), "briefs/12-team-handoff-notes.md");
  assert.equal(briefBranch(TASK), "brief/item-12");
});

test("propose writes the draft on its branch; publish writes the base branch", async () => {
  const dir = mkdtempSync(join(tmpdir(), "brief-test-"));
  const claudeLog = join(dir, "claude.json");
  const ghLog = join(dir, "gh.jsonl");
  const saved = { ...process.env };
  Object.assign(process.env, { FAKE_CLAUDE_LOG: claudeLog, FAKE_GH_LOG: ghLog, FAKE_CLAUDE_MODE: "structured" });
  try {
    const settings = { ...readResearchSettings({ ROADMAP_REPOSITORY: "your-org/roadmap" }), claudeBin: FAKE_CLAUDE, ghBin: FAKE_GH, heartbeatMs: 50 };
    const runner = new ClaudeBriefRunner(settings, ghRunner(FAKE_GH, process.env), () => "2026-12-03");
    const proposal = await runner.propose(TASK, async () => {}, new AbortController().signal);
    assert.match(proposal.summary, /CLI/);
    assert.deepEqual(proposal.proposed, { mvp: "CLI handoff between two people", killDate: "2027-03-15" });
    assert.equal(proposal.draftUrl, "https://github.com/your-org/roadmap/blob/brief/item-12/briefs/12-team-handoff-notes.md");
    const claude = JSON.parse(readFileSync(claudeLog, "utf8"));
    assert.match(claude.stdin, /new="true"/);
    let calls = readFileSync(ghLog, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { args: string[]; stdin: string });
    const put = calls.find((call) => call.args.includes("PUT"))!;
    assert.equal(JSON.parse(put.stdin).branch, "brief/item-12");
    rmSync(ghLog, { force: true });
    const published = await runner.publish({ ...TASK, mode: "publish", markdown: "# final" }, async () => {});
    assert.equal(published.url, "https://github.com/your-org/roadmap/blob/main/briefs/12-team-handoff-notes.md");
    calls = readFileSync(ghLog, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { args: string[]; stdin: string });
    assert.ok(!calls.some((call) => call.args.includes("POST")), "publishing on the base branch creates no branch");
    const body = JSON.parse(calls.find((call) => call.args.includes("PUT"))!.stdin);
    assert.equal(body.branch, "main");
    assert.equal(Buffer.from(body.content, "base64").toString("utf8"), "# final\n");
  } finally {
    process.env = saved;
    rmSync(dir, { recursive: true, force: true });
  }
});
