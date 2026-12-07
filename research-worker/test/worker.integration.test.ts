// The research worker process against a local Dex (dexcli dev), with the fake
// claude and the fake gh: it registers on roadmap-research, completes one
// RoadmapResearchFlow with a report, and turns a failed run into outcome
// unknown. Set DEX_FLOW_SERVICE_ADDRESS to the dev stack's gRPC address; the
// test skips without it. See README.md "Tests".
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { Client, Registry, openBlobCache } from "@superdurable/dex";

import { RESEARCH_TASK_QUEUE, notTheResearchWorker, researchFlowId, type ResearchResult, type ResearchTask, type RoadmapResearchFlow } from "../../src/research-contract.ts";
import { researchApplication } from "../src/worker.ts";

const ADDRESS = process.env.DEX_FLOW_SERVICE_ADDRESS;
const WORKER_MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const FAKE_CLAUDE = fileURLToPath(new URL("./fixtures/fake-claude.mjs", import.meta.url));
const FAKE_GH = fileURLToPath(new URL("./fixtures/fake-gh.mjs", import.meta.url));
const WAIT_MS = 60_000;

test("the worker process completes RoadmapResearchFlow on roadmap-research", { skip: ADDRESS ? false : "set DEX_FLOW_SERVICE_ADDRESS to a dexcli dev stack", timeout: 180_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "research-worker-it-"));
  const ghLog = join(dir, "gh.jsonl");
  const run = Date.now().toString(36);
  const worker = startWorkerProcess({
    DEX_FLOW_SERVICE_ADDRESS: ADDRESS!,
    DEX_API_KEY: "",
    DEX_BLOB_CACHE_DIR: join(dir, "worker-blobs"),
    CLAUDE_BIN: FAKE_CLAUDE,
    GH_BIN: FAKE_GH,
    FAKE_CLAUDE_DELAY_MS: "1500",
    FAKE_GH_LOG: ghLog,
    RESEARCH_HEARTBEAT_MS: "300",
    RESEARCH_TIMEOUT_MS: "30000",
  });
  const cache = openBlobCache({ directory: join(dir, "client-blobs"), maxBytes: 64 * 1024 * 1024 });
  const application = await researchApplication(notTheResearchWorker, "your-org/roadmap");
  const client = new Client(new Registry([...application.flows]), cache, { serverAddress: ADDRESS! });
  const flow = application.flows.find((candidate) => candidate.getFlowType() === "RoadmapResearchFlow") as RoadmapResearchFlow;
  try {
    await worker.ready;

    // A report: the fake claude answers, the fake gh opens PR 42.
    const issue = 900_000 + Math.floor(Math.random() * 99_999);
    const good = task(issue, `Integration check ${run}`);
    await client.startFlow(flow, researchFlowId(good), good, { requestId: `start-${researchFlowId(good)}`, taskQueue: RESEARCH_TASK_QUEUE });
    const done = await resultOf(client, researchFlowId(good));
    assert.equal(done.outcome, "done", JSON.stringify(done));
    if (done.outcome === "done") {
      assert.equal(done.round, 1);
      assert.equal(done.prUrl, "https://github.com/your-org/roadmap/pull/42");
      assert.equal(done.reportUrl, `https://github.com/your-org/roadmap/blob/research/item-${issue}-r1/research/${issue}-integration-check-${run}.md`);
      assert.equal(done.proposed.killDate, "2027-03-01");
    }
    const calls = readFileSync(ghLog, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { args: string[] });
    assert.ok(calls.some((call) => call.args[0] === "pr" && call.args[1] === "create" && call.args.includes(`research/item-${issue}-r1`)));

    // A run that ends out of turns: one attempt, then outcome unknown.
    const bad = task(issue + 1, `Out of turns [fake-claude-mode:max-turns] ${run}`);
    await client.startFlow(flow, researchFlowId(bad), bad, { requestId: `start-${researchFlowId(bad)}`, taskQueue: RESEARCH_TASK_QUEUE });
    const unknown = await resultOf(client, researchFlowId(bad));
    assert.equal(unknown.outcome, "unknown", JSON.stringify(unknown));
    if (unknown.outcome === "unknown") {
      assert.match(unknown.detail, /error_max_turns/);
    }
  } finally {
    await client.close();
    cache.close();
    await worker.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

function task(issueNumber: number, title: string): ResearchTask {
  return {
    // No item Flow by this ID: the delivery finds none and completes, as for an item killed meanwhile.
    itemFlowId: `item-${issueNumber}`,
    issueNumber,
    issueUrl: `https://github.com/your-org/roadmap/issues/${issueNumber}`,
    title,
    body: "### Idea\nAn integration check of the research worker.",
    quickScan: "",
    round: 1,
  };
}

async function resultOf(client: Client, flowId: string): Promise<ResearchResult> {
  const result = await client.waitForFlow(flowId, WAIT_MS);
  assert.ok(result.isTerminal, `${flowId} ended: ${result.status} ${result.errorMessage ?? ""}`);
  return result.singleOutput<ResearchResult>();
}

/** Runs src/main.ts as the research machine would; ready resolves on its "research worker ready" line. */
function startWorkerProcess(env: Record<string, string>): { ready: Promise<void>; stop(): Promise<void> } {
  const child: ChildProcess = spawn(process.execPath, [WORKER_MAIN], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  const ready = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`the worker did not become ready:\n${output}`)), WAIT_MS);
    child.stdout!.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
      if (output.includes('"msg":"research worker ready"')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.stderr!.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`the worker exited with ${code}:\n${output}`));
    });
  });
  ready.catch(() => {});
  return {
    ready,
    stop: () =>
      new Promise<void>((resolve) => {
        if (child.exitCode !== null) {
          resolve();
          return;
        }
        child.once("exit", (code) => {
          if (code !== 0) {
            console.error(`the worker exited with ${code}:\n${output}`);
          }
          resolve();
        });
        child.kill("SIGTERM");
      }),
  };
}
