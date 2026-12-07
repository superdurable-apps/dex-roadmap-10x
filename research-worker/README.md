# Roadmap research worker

The deep-research worker of the roadmap engine (design section 5, AGENTS.md
"Research worker contract"). It runs on the research machine, pulls only the Dex task
queue `roadmap-research`, and runs each `RoadmapResearchFlow` with a real
`ResearchRunner`:

1. One bounded headless Claude Code run (`claude -p --output-format json`):
   only the WebSearch and WebFetch tools, `--max-turns 8`, a search budget of
   4 in the prompt, `--max-budget-usd 2`, and a 10-minute hard timeout. The
   prompt holds the issue's title, form answers and quick-scan summary; the
   answer is one JSON object (`--json-schema`): a short summary, verdict,
   evidence, proposed gate fields and a short markdown report. The summary is
   in the task's `language` (the item's language, from its idea; English when
   the task has none), under `## Summary` (`## 中文摘要` for `zh`). A brief's
   summary follows the notes and falls back to the task's `language`. The worker heartbeats every minute
   while claude runs.
2. `research/<issue>-<title-slug>.md` (`-r<round>` from round 2) on a new
   branch `research/item-<issue>-r<round>` of `ROADMAP_REPOSITORY`, written
   with `gh api`, and a PR with `gh pr create`.
3. The `ResearchReport` back to the Flow: `prUrl` is the PR, `reportUrl` the
   file's GitHub page on the branch (no artifact page in this minimal version).

One attempt per task: a failed, malformed, out-of-turns or timed-out run
throws, and the Flow reports the outcome as unknown to the item.

This minimal version is sized for a test, not for the full study the design
describes; raise the limits in the env file once it works.

## Layout

| File | What it does |
| --- | --- |
| `src/main.ts` | The process: reads the env, starts the Worker, drains on SIGTERM/SIGINT. |
| `src/worker.ts` | Builds the engine's Flows (`src/application.ts`) with the real runner and a pull Worker on `roadmap-research`. |
| `src/runner.ts` | `ClaudeResearchRunner`: claude run, report file, PR. |
| `src/prompt.ts` | The bounded prompt and the answer's JSON Schema. |
| `src/claude.ts` | CLI arguments, the process with timeout and heartbeats, answer parsing. |
| `src/naming.ts` | Slug, branch, path and blob URL. |
| `src/report.ts` | The markdown of `research/<slug>.md`. |
| `src/publish.ts` | The `gh` PR opener. |
| `run.sh` | Launcher: sources the env file, then `node src/main.ts`. |
| `env.example` | The env file's template. |

The worker has no `node_modules` of its own: it runs on the repository root's,
so it and the engine's Flows share one `@superdurable/dex` (1.45.17, the
`peerDependencies` entry). Do not `npm install` in this folder; the worker
refuses to start if `research-worker/node_modules/@superdurable/dex` exists.

## Setup on the research machine

1. **Node.js 22.19+ or 24** on `PATH` (`run.sh` adds `~/.local/node/bin` and
   `~/.local/bin`). It runs the TypeScript directly (type stripping).
2. **Dependencies**: in the repository root, `make bootstrap` (or `npm ci`).
3. **Claude Code**: `claude` installed (`~/.local/bin/claude`, 2.1.335 or
   newer) and logged in once interactively (`claude`, then `/login`) with the
   subscription that pays for research. `run.sh` unsets `ANTHROPIC_API_KEY`
   and `ANTHROPIC_AUTH_TOKEN` so the login is used; set
   `RESEARCH_KEEP_ANTHROPIC_API_KEY=true` in the env file to use a key instead.
4. **GitHub**: `gh auth login` as an account that can push branches and open
   PRs in `ROADMAP_REPOSITORY`; check with `gh auth status` and
   `gh api repos/your-org/roadmap --jq .permissions.push`.
5. **Env file**: `cp research-worker/env.example ~/.dex/agents/roadmap-research.env`,
   `chmod 600` it, and replace `DEX_API_KEY=REPLACE_ME` with a user API key of
   the Engine (Dex Cloud > the Engine's page > API keys). `run.sh` refuses a
   file that others can read or that still holds the placeholder.
6. **Start**: `research-worker/run.sh` (or `RESEARCH_WORKER_ENV=/path/to.env research-worker/run.sh`).
   It logs `{"msg":"research worker ready",...}` once registered on the queue.

### Which Dex Server

A Dex Cloud Engine has no namespaces: every Worker with an API key of the
Engine shares one space, and a task queue is joined by naming it. A Live app
runs on an Engine of its team, so this worker connects to the Engine the
roadmap app's **Live** deployment is bound to
(`<serverID>.engine.dex.superdurable.io:443`), and pulls
`roadmap-research`. A Preview runs on a loopback engine inside the project's
sandbox, which no outside Worker reaches: publish to Live first.

## Settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `DEX_FLOW_SERVICE_ADDRESS` | required | Engine gRPC address, `host:port`. |
| `DEX_FLOW_SERVICE_TLS` | `true` for port 443 | TLS on the FlowService connection. |
| `DEX_API_KEY`, `DEX_TOKEN_URL`, `DEX_SERVER_ID` | none (no auth) | API key exchange; all three for Dex Cloud. |
| `CLAUDE_BIN` | `claude` | The Claude Code CLI. |
| `RESEARCH_TIMEOUT_MS` | `600000` | Hard limit of one claude run. |
| `RESEARCH_MAX_TURNS` | `8` | `--max-turns`. |
| `RESEARCH_MAX_SEARCHES` | `4` | Search budget stated in the prompt. |
| `RESEARCH_MAX_BUDGET_USD` | `2` | `--max-budget-usd`, the per-run budget cap. |
| `RESEARCH_MODEL` | CLI default | `--model`. |
| `RESEARCH_HEARTBEAT_MS` | `60000` | Heartbeat interval while claude runs (the Step's timeout is 10 minutes). |
| `RESEARCH_MAX_CONCURRENT` | `2` | Worker slots. |
| `GH_BIN` | `gh` | The GitHub CLI. |
| `ROADMAP_REPOSITORY` | `your-org/roadmap` | Where the report PR goes. |
| `RESEARCH_BASE_BRANCH` | `main` | The PR's base. |
| `DEX_BLOB_CACHE_DIR` | `$TMPDIR/roadmap-research-blobs` | The SDK's blob cache. |

## Tests

No test calls Claude, GitHub or Dex Cloud: `test/fixtures/fake-claude.mjs`
and `test/fixtures/fake-gh.mjs` stand in for the CLIs.

```sh
cd research-worker
npm run typecheck
npm test                       # unit tests: prompt, parsing, timeout, naming, runner
```

The integration test runs `src/main.ts` against a local Dex and completes two
`RoadmapResearchFlow`s (a report, and an out-of-turns run that becomes outcome
unknown):

```sh
# dexcli 1.48 or later; dex-server-zd ships next to it.
export DEX_SERVER_ZD_BINARY="$(dirname "$(command -v dexcli)")/dex-server-zd"
CI=1 dexcli dev --dex-port 8996 --web-port 8997 --zd-data-dir ~/.dex-dev/roadmap-research \
  --open=false --connectors-mcp=false --server-log-folder ~/.dex-dev/roadmap-research &
DEX_FLOW_SERVICE_ADDRESS=127.0.0.1:8996 npm run test:integration
kill %1
```
