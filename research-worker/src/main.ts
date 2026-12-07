// The research worker process: `node src/main.ts` (run.sh sources its env).
// It pulls roadmap-research until SIGTERM or SIGINT, then drains.
import { readDexSettings, readResearchSettings } from "./config.ts";
import { ClaudeBriefRunner } from "./brief.ts";
import { ghPrOpener, ghRunner } from "./publish.ts";
import { ClaudeResearchRunner } from "./runner.ts";
import { startResearchWorker } from "./worker.ts";

const REGISTER_TIMEOUT_MS = 60_000;

const dex = readDexSettings(process.env);
const research = readResearchSettings(process.env);
const gh = ghRunner(research.ghBin, process.env);
const runner = new ClaudeResearchRunner(research, ghPrOpener(gh));
const briefRunner = new ClaudeBriefRunner(research, gh);
const stop = new Promise<string>((resolve) => {
  process.once("SIGTERM", () => resolve("SIGTERM"));
  process.once("SIGINT", () => resolve("SIGINT"));
});
const running = await startResearchWorker(dex, runner, research.repository, briefRunner);
try {
  await running.worker.waitPullRegistered({ timeoutMs: REGISTER_TIMEOUT_MS });
} catch (error) {
  console.error(JSON.stringify({ msg: "the research worker could not register on roadmap-research", error: String(error).slice(0, 500) }));
  await running.close();
  process.exit(1);
}
console.log(
  JSON.stringify({
    msg: "research worker ready",
    server: dex.serverAddress,
    tls: dex.tls,
    auth: dex.apiKey ? "api_key" : "none",
    taskQueue: "roadmap-research",
    claude: research.claudeBin,
    timeoutMs: research.timeoutMs,
    maxTurns: research.maxTurns,
    maxBudgetUsd: research.maxBudgetUsd,
    repository: research.repository,
  }),
);
const signal = await stop;
console.log(JSON.stringify({ msg: "research worker stopping", signal }));
await running.close();
process.exit(0);
