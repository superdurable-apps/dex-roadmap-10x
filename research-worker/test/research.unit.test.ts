// Unit tests of the research worker with a fake claude and a fake gh: no
// Claude, GitHub or Dex call leaves this machine.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import type { ResearchTask } from "../../src/research-contract.ts";
import { researchReportProblems } from "../../src/research-contract.ts";
import { ClaudeRunError, ClaudeTimeoutError, claudeArgs, extractObject, parseAnswer, runProcess } from "../src/claude.ts";
import { readDexSettings, readResearchSettings, type ResearchSettings } from "../src/config.ts";
import { blobUrl, reportBranch, reportPath, reportSlug } from "../src/naming.ts";
import { ANSWER_SCHEMA, answerSchema, buildPrompt } from "../src/prompt.ts";
import { ghPrOpener, ghRunner } from "../src/publish.ts";
import { renderReport } from "../src/report.ts";
import { ClaudeResearchRunner } from "../src/runner.ts";

const FAKE_CLAUDE = fileURLToPath(new URL("./fixtures/fake-claude.mjs", import.meta.url));
const FAKE_GH = fileURLToPath(new URL("./fixtures/fake-gh.mjs", import.meta.url));

const TASK: ResearchTask = {
  itemFlowId: "item-12",
  issueNumber: 12,
  issueUrl: "https://github.com/your-org/roadmap/issues/12",
  title: "Team handoff notes",
  body: "### Idea\nTeam members hand off tasks with a shared notes page.\n### Where it came from\nCustomer calls.",
  quickScan: "HN: 3 threads ask for handoff notes. Competitors: two note apps.",
  round: 1,
};

const settings = (overrides: Partial<ResearchSettings> = {}): ResearchSettings => ({
  ...readResearchSettings({ ROADMAP_REPOSITORY: "your-org/roadmap" }),
  claudeBin: FAKE_CLAUDE,
  ghBin: FAKE_GH,
  heartbeatMs: 50,
  ...overrides,
});

function scratch(): string {
  return mkdtempSync(join(tmpdir(), "research-worker-test-"));
}

const noBeat = async () => {};

// --- prompt -----------------------------------------------------------------

test("the prompt carries the issue, the form answers, the quick scan and the limits", () => {
  const prompt = buildPrompt(TASK, { maxSearches: 4, today: "2026-12-03" });
  assert.match(prompt, /Issue #12: Team handoff notes/);
  assert.match(prompt, /issues\/12/);
  assert.match(prompt, /Team members hand off tasks with a shared notes page\./);
  assert.match(prompt, /HN: 3 threads ask for handoff notes/);
  assert.match(prompt, /at most 4 web searches/);
  assert.match(prompt, /Today is 2026-12-03/);
  assert.match(prompt, /Research round: 1/);
  assert.ok(prompt.indexOf("<idea>") < prompt.indexOf("Team members hand off") && prompt.indexOf("Team members hand off") < prompt.indexOf("</idea>"));
  for (const field of ["verdict", "evidence", "proposed", "reportMarkdown", "killDate", "keepMetric", "scaleCondition", "appetite", "mvp"]) {
    assert.ok(prompt.includes(`"${field}"`), `the prompt names ${field}`);
  }
});

test("the prompt says when the quick scan did not finish, and clips a long body", () => {
  const prompt = buildPrompt({ ...TASK, quickScan: "  ", body: "x".repeat(10_000) }, { maxSearches: 2, today: "2026-12-03" });
  assert.match(prompt, /\(the quick scan did not finish\)/);
  assert.match(prompt, /\[\.\.\. cut at 6000 characters\]/);
  assert.ok(prompt.length < 9_000);
});

test("the summary is asked for in the task's language, English when the task names none", () => {
  const english = buildPrompt(TASK, { maxSearches: 4, today: "2026-12-03" });
  assert.ok(english.includes('- "summary": 3 to 5 short lines in English: the conclusion first (build or not, how much), then the main reasons.'));
  assert.doesNotMatch(english, /Chinese/);
  assert.equal(buildPrompt({ ...TASK, language: "en" }, { maxSearches: 4, today: "2026-12-03" }), english);
  const chinese = buildPrompt({ ...TASK, language: "zh" }, { maxSearches: 4, today: "2026-12-03" });
  assert.ok(chinese.includes('- "summary": 3 to 5 short lines in Simplified Chinese: the conclusion first (build or not, how much), then the main reasons. Everything else stays in English.'));
  assert.equal(ANSWER_SCHEMA.properties.summary.description, "3 to 5 short lines in English: the conclusion first, then why.");
  assert.deepEqual(answerSchema("en"), ANSWER_SCHEMA);
  assert.equal(answerSchema("zh").properties.summary.description, "3 to 5 short lines in Chinese (简体中文): the conclusion first, then why.");
});

test("the report's summary heading follows the task's language", () => {
  const answer = { summary: "Build a narrow version.", verdict: "Build it.", evidence: [], proposed: { appetite: "2 weeks", mvp: "Sharing", keepMetric: "10 rooms", killDate: "2027-03-01", scaleCondition: "Half active" }, reportMarkdown: "" };
  const stats = { turns: 3, costUsd: 0.1, durationMs: undefined };
  assert.match(renderReport(TASK, answer, stats, "2026-12-03"), /\n## Summary\n\nBuild a narrow version\.\n\n## Verdict/);
  assert.match(renderReport({ ...TASK, language: "zh" }, answer, stats, "2026-12-03"), /\n## 中文摘要\n\nBuild a narrow version\.\n\n## Verdict/);
  assert.doesNotMatch(renderReport(TASK, answer, stats, "2026-12-03"), /中文摘要/);
});

test("claude runs with only the web tools, bounded turns and budget, and the answer schema", () => {
  const args = claudeArgs({ maxTurns: 8, maxBudgetUsd: 2, model: undefined });
  const after = (flag: string) => args[args.indexOf(flag) + 1];
  assert.equal(args[0], "-p");
  assert.equal(after("--output-format"), "json");
  assert.equal(after("--max-turns"), "8");
  assert.equal(after("--max-budget-usd"), "2");
  assert.equal(after("--tools"), "WebSearch,WebFetch");
  assert.equal(after("--allowed-tools"), "WebSearch,WebFetch");
  assert.equal(after("--permission-mode"), "dontAsk");
  assert.ok(args.includes("--restricted") && args.includes("--strict-mcp-config") && args.includes("--no-session-persistence"));
  assert.deepEqual(JSON.parse(after("--json-schema")), ANSWER_SCHEMA);
  assert.ok(!args.some((arg) => /Bash|Write|Edit/.test(arg)));
  assert.ok(!args.includes("--model"));
  assert.equal(claudeArgs({ maxTurns: 8, maxBudgetUsd: 2, model: "sonnet" }).at(-1), "sonnet");
});

// --- parsing ----------------------------------------------------------------

const ANSWER = {
  verdict: "Build it narrowly.",
  evidence: [
    { point: "Demand on HN.", url: "https://news.ycombinator.com/item?id=1" },
    { point: "No URL here.", url: "not a url" },
  ],
  proposed: { appetite: "2 weeks", mvp: "Sharing", keepMetric: "10 rooms", killDate: "2027-03-01", scaleCondition: "Half active" },
  reportMarkdown: "## Why\nBecause.",
};
const envelope = (fields: Record<string, unknown>) => JSON.stringify({ type: "result", subtype: "success", is_error: false, num_turns: 4, total_cost_usd: 0.3, ...fields });

test("a structured_output answer parses, with the run's turns and cost", () => {
  const { answer, stats } = parseAnswer(envelope({ result: "", structured_output: ANSWER }));
  assert.equal(answer.verdict, "Build it narrowly.");
  assert.equal(answer.proposed.killDate, "2027-03-01");
  assert.deepEqual(answer.evidence, [{ point: "Demand on HN.", url: "https://news.ycombinator.com/item?id=1" }], "evidence without a URL is dropped");
  assert.deepEqual(stats, { costUsd: 0.3, turns: 4, durationMs: undefined });
});

test("an answer in the result text parses: bare, fenced, or wrapped in prose", () => {
  for (const result of [JSON.stringify(ANSWER), "```json\n" + JSON.stringify(ANSWER) + "\n```", `Here you go: ${JSON.stringify(ANSWER)} Done.`]) {
    assert.equal(parseAnswer(envelope({ result })).answer.proposed.mvp, "Sharing");
  }
});

test("the envelope is found after warning lines on stdout", () => {
  const stdout = `warning: something\n${envelope({ result: JSON.stringify(ANSWER) })}\n`;
  assert.equal(parseAnswer(stdout).answer.verdict, "Build it narrowly.");
});

test("malformed answers fail with what is wrong", () => {
  assert.throws(() => parseAnswer(envelope({ result: "I could not find enough evidence." })), /not a JSON object/);
  assert.throws(() => parseAnswer(envelope({ result: "{not json" })), ClaudeRunError);
  assert.throws(() => parseAnswer(envelope({ result: JSON.stringify({ ...ANSWER, verdict: "" }) })), /verdict must be a non-empty string/);
  assert.throws(() => parseAnswer(envelope({ result: JSON.stringify({ ...ANSWER, proposed: { ...ANSWER.proposed, killDate: "2027-02-30" } }) })), /killDate must be a date/);
  assert.throws(() => parseAnswer(envelope({ result: JSON.stringify({ ...ANSWER, proposed: undefined }) })), /proposed must be an object/);
  assert.throws(() => parseAnswer(envelope({ subtype: "error_max_turns", is_error: true })), /error_max_turns/);
  assert.throws(() => parseAnswer(""), /claude wrote no JSON result/);
  assert.throws(() => parseAnswer("Error: not logged in"), /claude wrote no JSON result/);
  assert.throws(() => extractObject("[1, 2]"), /not a JSON object/);
});

// --- the process ------------------------------------------------------------

test("the fake claude's answer comes back through the process, with heartbeats while it runs", async () => {
  const cwd = scratch();
  const beats: string[] = [];
  try {
    const stdout = await runProcess(FAKE_CLAUDE, [], "prompt", {
      cwd,
      env: { ...process.env, FAKE_CLAUDE_MODE: "structured", FAKE_CLAUDE_DELAY_MS: "300" },
      timeoutMs: 10_000,
      heartbeatMs: 50,
      heartbeat: async (progress) => void beats.push(progress),
      signal: new AbortController().signal,
    });
    assert.equal(parseAnswer(stdout).answer.proposed.appetite, "2 weeks");
    assert.ok(beats.length >= 2, `heartbeats while it ran: ${beats.length}`);
    assert.match(beats[0], /^claude running for \d+ s$/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("a run past its time limit is killed and fails as a timeout", async () => {
  const cwd = scratch();
  const started = Date.now();
  try {
    await assert.rejects(
      runProcess(FAKE_CLAUDE, [], "prompt", {
        cwd,
        env: { ...process.env, FAKE_CLAUDE_MODE: "hang" },
        timeoutMs: 300,
        heartbeatMs: 1_000,
        heartbeat: noBeat,
        signal: new AbortController().signal,
      }),
      (error) => error instanceof ClaudeTimeoutError && /300 ms limit/.test(error.message),
    );
    // The fake ignores TERM, so the KILL after the grace ends it.
    assert.ok(Date.now() - started < 15_000);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("a cancelled Step stops the process", async () => {
  const cwd = scratch();
  const controller = new AbortController();
  try {
    const run = runProcess(FAKE_CLAUDE, [], "prompt", {
      cwd,
      env: { ...process.env, FAKE_CLAUDE_MODE: "structured", FAKE_CLAUDE_DELAY_MS: "10000" },
      timeoutMs: 60_000,
      heartbeatMs: 1_000,
      heartbeat: noBeat,
      signal: controller.signal,
    });
    setTimeout(() => controller.abort("stopFlow"), 100);
    await assert.rejects(run, /the research was cancelled: stopFlow/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("a failed CLI reports its own error: out of turns, or not JSON at all", async () => {
  const cwd = scratch();
  const options = (mode: string) => ({ cwd, env: { ...process.env, FAKE_CLAUDE_MODE: mode }, timeoutMs: 10_000, heartbeatMs: 1_000, heartbeat: noBeat, signal: new AbortController().signal });
  try {
    await assert.rejects(runProcess(FAKE_CLAUDE, [], "p", options("max-turns")), /error_max_turns/);
    await assert.rejects(runProcess(FAKE_CLAUDE, [], "p", options("garbage")), /exited with 2: Error: not logged in/);
    await assert.rejects(runProcess(join(cwd, "no-such-claude"), [], "p", options("structured")), /start .*no-such-claude/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

// --- naming -----------------------------------------------------------------

test("slugs, branches and URLs follow the issue and the round", () => {
  assert.equal(reportSlug(TASK), "12-team-handoff-notes");
  assert.equal(reportSlug({ ...TASK, round: 2 }), "12-team-handoff-notes-r2");
  assert.equal(reportSlug({ ...TASK, title: "  Café: GitHub → Slack sync!! (v2)  " }), "12-cafe-github-slack-sync-v2");
  assert.equal(reportSlug({ ...TASK, title: "团队交接笔记" }), "item-12");
  assert.equal(reportSlug({ ...TASK, title: "" , round: 3 }), "item-12-r3");
  const long = reportSlug({ ...TASK, title: "a very long title that keeps going well past the limit of the slug words" });
  assert.ok(long.length <= "12-".length + 48, long);
  assert.ok(!long.endsWith("-"));
  assert.equal(reportSlug({ ...TASK, title: "x".repeat(80) }), `12-${"x".repeat(48)}`);
  assert.equal(reportBranch(TASK), "research/item-12-r1");
  assert.equal(reportBranch({ ...TASK, round: 2 }), "research/item-12-r2");
  assert.equal(reportPath(TASK), "research/12-team-handoff-notes.md");
  assert.equal(
    blobUrl("your-org/roadmap", "research/item-12-r1", "research/12-team-handoff-notes.md"),
    "https://github.com/your-org/roadmap/blob/research/item-12-r1/research/12-team-handoff-notes.md",
  );
});

// --- the runner -------------------------------------------------------------

test("the runner researches with the fake claude, opens the PR with the fake gh, and returns a valid report", async () => {
  const dir = scratch();
  const claudeLog = join(dir, "claude.json");
  const ghLog = join(dir, "gh.jsonl");
  const saved = { ...process.env };
  Object.assign(process.env, { FAKE_CLAUDE_MODE: "fenced", FAKE_CLAUDE_LOG: claudeLog, FAKE_GH_LOG: ghLog, DEX_API_KEY: "dex-secret-for-test" });
  const beats: string[] = [];
  try {
    const research = settings();
    const runner = new ClaudeResearchRunner(research, ghPrOpener(ghRunner(research.ghBin, process.env)), () => "2026-12-03");
    const report = await runner.run({ ...TASK, language: "zh" }, async (progress) => void beats.push(progress), new AbortController().signal);
    assert.deepEqual(researchReportProblems(report), []);
    assert.equal(report.prUrl, "https://github.com/your-org/roadmap/pull/42");
    assert.equal(report.reportUrl, "https://github.com/your-org/roadmap/blob/research/item-12-r1/research/12-team-handoff-notes.md");
    assert.equal(report.proposed.killDate, "2027-03-01");
    assert.match(beats[0], /researching issue #12, round 1/);
    assert.equal(beats.at(-1), "opening the research pull request");

    const claude = JSON.parse(readFileSync(claudeLog, "utf8"));
    assert.match(claude.stdin, /Issue #12: Team handoff notes/);
    assert.match(claude.stdin, /"summary": 3 to 5 short lines in Simplified Chinese/);
    assert.deepEqual(JSON.parse(claude.argv[claude.argv.indexOf("--json-schema") + 1]), answerSchema("zh"));
    assert.equal(claude.dexKey, null, "the Dex API key never reaches claude");
    assert.match(claude.cwd, /roadmap-research-/);

    const calls = readFileSync(ghLog, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { args: string[]; stdin: string });
    assert.deepEqual(
      calls.map((call) => call.args.slice(0, 3).join(" ")),
      [
        "api repos/your-org/roadmap/git/ref/heads/main --jq",
        "api -X POST",
        "api repos/your-org/roadmap/contents/research/12-team-handoff-notes.md?ref=research%2Fitem-12-r1 --jq",
        "api -X PUT",
        "pr list --repo",
        "pr create --repo",
      ],
    );
    assert.ok(calls[1].args.includes("ref=refs/heads/research/item-12-r1"));
    const put = JSON.parse(calls[3].stdin);
    assert.equal(put.branch, "research/item-12-r1");
    assert.equal(put.sha, undefined);
    const markdown = Buffer.from(put.content, "base64").toString("utf8");
    assert.match(markdown, /^# Team handoff notes — research/);
    assert.match(markdown, /## 中文摘要\n\n结论：做一个窄版本。/);
    assert.match(markdown, /## Verdict\n\nBuild a narrow version/);
    assert.match(report.summary ?? "", /^结论/);
    assert.match(markdown, /- A popular request asks for handoff notes\. \(\[source\]\(https:\/\/example\.com\/issue\/1\)\)/);
    assert.match(markdown, /- \*\*Kill date:\*\* 2027-03-01/);
    assert.match(markdown, /#### Why/);
    const create = calls[5].args;
    assert.equal(create[create.indexOf("--head") + 1], "research/item-12-r1");
    assert.match(create[create.indexOf("--body") + 1], /Refs #12/);
  } finally {
    process.env = saved;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an existing branch is reused; a bad answer opens no PR", async () => {
  const dir = scratch();
  const ghLog = join(dir, "gh.jsonl");
  const saved = { ...process.env };
  try {
    Object.assign(process.env, { FAKE_CLAUDE_MODE: "structured", FAKE_GH_LOG: ghLog, FAKE_GH_BRANCH_EXISTS: "1" });
    const research = settings();
    const runner = new ClaudeResearchRunner(research, ghPrOpener(ghRunner(research.ghBin, process.env)), () => "2026-12-03");
    assert.equal((await runner.run(TASK, noBeat, new AbortController().signal)).prUrl, "https://github.com/your-org/roadmap/pull/42");

    rmSync(ghLog, { force: true });
    process.env.FAKE_CLAUDE_MODE = "missing-field";
    await assert.rejects(runner.run(TASK, noBeat, new AbortController().signal), /killDate must be a date/);
    assert.throws(() => readFileSync(ghLog), /ENOENT/, "no gh call after a bad answer");
  } finally {
    process.env = saved;
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- config -----------------------------------------------------------------

test("settings come from the environment with small defaults", () => {
  const research = readResearchSettings({ ROADMAP_REPOSITORY: "your-org/roadmap" });
  assert.equal(research.timeoutMs, 600_000);
  assert.equal(research.maxTurns, 8);
  assert.equal(research.repository, "your-org/roadmap");
  assert.equal(readResearchSettings({ ROADMAP_REPOSITORY: "your-org/roadmap", RESEARCH_TIMEOUT_MS: "1000", RESEARCH_MAX_TURNS: "3", CLAUDE_BIN: "/x/claude" }).maxTurns, 3);
  assert.throws(() => readResearchSettings({ ROADMAP_REPOSITORY: "your-org/roadmap", RESEARCH_MAX_TURNS: "zero" }), /RESEARCH_MAX_TURNS must be a positive number/);
  assert.throws(() => readResearchSettings({ ROADMAP_REPOSITORY: "roadmap" }), /owner\/name/);
  assert.throws(() => readResearchSettings({}), /ROADMAP_REPOSITORY/);

  assert.throws(() => readDexSettings({}), /DEX_FLOW_SERVICE_ADDRESS/);
  const local = readDexSettings({ DEX_FLOW_SERVICE_ADDRESS: "127.0.0.1:8996" });
  assert.equal(local.tls, false);
  assert.equal(local.apiKey, undefined);
  const cloud = readDexSettings({
    DEX_FLOW_SERVICE_ADDRESS: "<serverID>.engine.dex.superdurable.io:443",
    DEX_API_KEY: "k",
    DEX_TOKEN_URL: "https://auth.engine.dex.superdurable.io/v1/token",
    DEX_SERVER_ID: "<serverID>",
  });
  assert.equal(cloud.tls, true);
  assert.equal(cloud.apiKey?.serverId, "<serverID>");
  assert.throws(() => readDexSettings({ DEX_FLOW_SERVICE_ADDRESS: "h:443", DEX_API_KEY: "k" }), /DEX_TOKEN_URL and DEX_SERVER_ID/);
});
