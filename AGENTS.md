# Roadmap engine: developer notes

The Dex application that runs the roadmap process in `README.md`. The design
is `docs/design/roadmap-engine.md` (decisions R1–R12). Dex `node-ts-v1`, TypeScript on Node.js 22.

## Files

| File | What it holds |
| --- | --- |
| `src/roadmap-item-flow.ts` | `RoadmapItemFlow`, one per bet (`item-<issue number>`): the Steps of design section 4, the outbox, the RPCs the Slack Triggers, the schedule, the quick scan and the research worker call |
| `src/roadmap-schedule-flow.ts` | `RoadmapScheduleFlow` (`roadmap-schedule`): the 15-minute poll of open `bet` issues, item starts and label signals, item summaries and the thread index, the digests |
| `src/digest-render.ts` | The weekly digest, weekly agenda, monthly reminder and the three signals, as pure functions of the item summaries |
| `src/item-render.ts` | Every Slack and GitHub text an item writes |
| `src/texts.ts` | The texts that follow an item's language, English and Chinese side by side, and `itemLanguage` (how that language is chosen) |
| `src/roadmap-types.ts` | Item state, decisions, button values, the thread-edit parser, the Approve rule |
| `src/quick-scan-agent.ts` | The hosted quick-scan agent (Dex Agents built-in loop, Anthropic model, connector tools) |
| `src/research-contract.ts` | The deep-research contract and `RoadmapResearchFlow` (task queue `roadmap-research`) |
| `src/brief-contract.ts` | The brief contract and `RoadmapBriefFlow` (`brief-item-<issue>-v<version>-<propose|publish>`, task queue `roadmap-research`): the item's `notes`/`brief` Attributes, `StartBriefTask` and `submitBriefResult` drive it; the worker's `research-worker/src/brief.ts` writes the draft on `brief/item-<issue>` and the adopted brief on the base branch |
| `src/project-board.ts` | The board's field names and how a Dex value and a board value are shown, for the sync and the drift check |
| `src/slack-triggers.ts` | One Slack runner: `buttonClicked` (gate buttons), `threadReplyCreated` (commands and field edits) and `channelThreadCreated` (`idea:` messages, filed by the schedule's `fileIdea`) |
| `src/settings.ts`, `src/model.ts` | Application settings and the model client |
| `src/application.ts` | Wires the Flows, connections, API and Triggers |
| `src/main.ts`, `src/dex.ts`, `src/runtime.ts`, `src/http.ts`, `apptest/apptest.ts` | The platform contract from the template; keep them |

## Flows and their state

- **Dex is the source of truth.** The item's stage, fields and decision log
  are Flow Attributes (`item`, `decisions`). GitHub (comments, the stage label,
  the board) and Slack are views the outbox writes. A board field edited by
  hand is overwritten at the next write; the weekly digest lists the
  differences it sees.
- The item's fields of design section 4 live together in the `item` Attribute
  so one lock covers a decision; `decisions` is the append-only log.
- **Waits keep absolute deadlines** (`item.deadlines`), so a Step that waits
  again after an unrelated event never restarts its Timer.
- **Events.** Clicks, thread edits, the scan and the research result reach the
  item through RPCs that check the phase and round, then publish to the
  `item-events` Channel the waiting Step consumes. A click on an older gate
  (an older round) never decides.
- **Outbox.** Every GitHub, Slack, board and schedule write is an entry with a
  key; `ProcessOutbox` skips a key already written (`sent-keys`), so a retried
  Step or a repeated event never posts twice. An uncertain write is recorded in
  `outbox-failures` and never resent. A Step that queues something also moves to
  `ProcessOutbox {}`; that start does nothing while the queue already runs
  (`ProcessOutbox {continue: true}` is the queue's own chain).
- **Items report to the schedule** (`recordItem`) after each change: the digests
  read only those summaries, and the thread index maps every Slack thread an
  item opened to the item, so a reply reaches it.
- Terminal stages (Scale, Killed) set `finishing`; the Flow completes once the
  outbox drained.

## Board sync (GitHub Projects)

With `PROJECT_SYNC_ENABLED=true` every state change queues a `board` outbox
entry; the github connector's Projects operations (0.3.0, connection
`roadmap-github-projects`) run as Steps:

- `PlanBoardSync` compares the fields of `project-board.ts` `boardFields` with
  `board-state.shown`, the values the Flow last wrote, and plans only the
  changed ones. A value the board refused (`board-state.refused`) is skipped
  until it changes; a paused item (`board-state.pausedUntil`) is skipped.
- `AddProjectItem` runs once per item (GitHub answers the existing item for an
  issue already on the board); `RecordProjectItem` keeps `itemId`.
- `NextBoardField` → `SetProjectField` (by field name) → `RecordBoardField`, one
  field at a time.
- `fieldNotFound`, `optionNotFound`, `fieldTypeMismatch`:
  `RecordBoardFieldProblem` logs a `board` decision (the weekly digest lists it
  under "Board sync problems") and remembers the refused value; no retry.
- `insufficientScope`, `authorizationRevoked`: `PauseBoardSync` logs a `board`
  decision and pauses the item's sync for 24 hours.
- `notFound` (the item was removed from the board), `providerRejected`,
  `defect`: `RecordBoardWriteFailure` records it in `outbox-failures`; the next
  change writes again (after `notFound`, it adds the item again).

The schedule's digest run reads the board with `ListBoardItems` (100 items a
page, at most 20 pages) and lists every field whose board value differs from the
item's summary under "Board fields edited by hand"; Dex wins at the next write.
If the board cannot be read the digest says why and skips the comparison.


## Settings and secrets

Declared in `dex-app.yaml` `application.environment`; only the Worker reads them.

| Name | Required | Default |
| --- | --- | --- |
| `ANTHROPIC_API_KEY` (secret) | yes, for the quick scan | |
| `ROADMAP_SLACK_CHANNEL_ID` | yes | |
| `ROADMAP_DECIDERS` | yes | Slack user IDs of the people who decide, such as `U0123456789,U0987654321` |
| `ROADMAP_REPOSITORY` | yes | the repository that holds the bets, such as `your-org/roadmap` |
| `PROJECT_SYNC_ENABLED` | no | `false`; `true` needs the `roadmap-github-projects` connection |
| `ROADMAP_PROJECT_OWNER`, `ROADMAP_PROJECT_NUMBER` | no | the repository's owner, `1` |
| `ROADMAP_MODEL` | no | `claude-opus-5-5` |
| `ROADMAP_LANGUAGE` | no | `en`; `zh` for Chinese. Only the fallback: an item writes in the language of its idea's title (any Chinese character: `zh`; Latin letters and no Chinese: `en`), stored as `item.language` at Intake; this setting is used when the title has nothing to judge |

Connections (Dex Web Setup): `roadmap-slack` (bot token **and** an `xapp-`
app token: clicks reach only Socket Mode; Interactivity on), `roadmap-github`
(method `github-oauth-repository`: issue write on the roadmap repository and on
every repository a gate names as build repository), `roadmap-github-projects`
(method `github-oauth-projects`, scopes `project` and `repo`, on an account that
can edit the Roadmap project; needed only with `PROJECT_SYNC_ENABLED=true`),
`roadmap-hacker-news`,
`roadmap-web-feed`. Reddit is not declared in `dex-app.yaml` (Dex Cloud requires every declared connection before Live, and a Reddit account is optional); to add it, declare `roadmap-reddit` again with its OAuth app and
username; without them the quick scan runs without Reddit). Bindings:
`roadmap-buttons` (channel = #roadmap), `roadmap-replies` (channel =
#roadmap, members = the deciders; the connector requires at least one) and
`roadmap-ideas` (channel = #roadmap, members = the deciders).

Locally the settings come from the mode-0600 env file named by
`ROADMAP_LOCAL_SETTINGS`; never commit it.

## Research worker contract

The deep research runs outside this app's Worker, on the research machine (design
section 5). The worker is `research-worker/` (its README covers setup, settings
and tests); it runs on the root's `node_modules`.

1. The item's `DeepResearch` Step starts `RoadmapResearchFlow` with Flow ID
   `research-item-<issue>-<round>` and `taskQueue: "roadmap-research"`. Only a
   Worker that pulls that queue runs it.
2. The worker process builds the same Flows as `src/application.ts` (pass a
   real `ResearchRunner` as `researchRunner`) and runs
   `new Worker(registry, cache, { pull: { taskQueue: "roadmap-research" } })`
   with an Engine API key.
3. `ResearchRunner.run(task, heartbeat, signal)` receives a `ResearchTask`
   (`itemFlowId`, `issueNumber`, `issueUrl`, `title`, `body` with the issue
   form's answers, `quickScan`, `round`, and `language`, the item's
   language for the summary; missing means `en`) and returns a
   `ResearchReport`:
   `{reportUrl, prUrl, verdict, proposed: {appetite, mvp, keepMetric, killDate (YYYY-MM-DD), scaleCondition}}`.
   It opens the report page and the PR adding `research/<slug>.md` itself, and
   calls `heartbeat` at least every 5 minutes (`HEARTBEAT_TIMEOUT_MS` is 10).
4. `RunResearch` makes **one attempt**. A throw, a missed heartbeat or more
   than 3 hours ends in `ReportOutcomeUnknown`, which delivers
   `{outcome: "unknown", detail}`: the gate says so and nothing reruns silently.
5. `DeliverResearchResult` calls the item's `submitResearchResult` RPC with
   request ID `research-result-<research Flow ID>`. The item checks the result
   (`researchReportProblems`); an invalid one becomes outcome unknown.
6. The per-run budget cap is the worker's own configuration.

The apptests run this contract with `FakeResearchRunner` on a second Worker
that pulls `roadmap-research` (`env.startWorker`).

## Rules

- Strict FDG 2.0: every Step's `execute` returns `goTo`, `goToMany`,
  `gracefulComplete` or `deadEnd` directly, with registered Step targets;
  connector factory configs are literal objects (no spreads); RPC `nextSteps`
  are array literals. `make check-fdg-v2` enforces it.
- The quick-scan session graph is committed:
  `npx --no-install dex-agents-session-graph --flow-type RoadmapQuickScanAgentFlow --permission roadmap.operate --out flow-definitions/roadmap-quick-scan-agent.json`
  after a `@superdurable/dex-agents` update. Never edit it by hand.
- Never rename a Flow type, Step type, Attribute or Channel with open runs;
  items live for months.
- The API has no sign-in: keep it to the schedule's health; item content
  stays in Slack, GitHub and Dex Web.
- `package-lock.json` pins every dependency; change them with
  `npm install --save-exact` and commit the lockfile. All packages share one
  `@superdurable/connectors-sdk` (0.11.0) and `@superdurable/dex` (1.45.17).

## Commands

- `make bootstrap` restores `node_modules`.
- `make check-static` renders the four Flow graphs (needs `dexcli` on PATH),
  type-checks and builds.
- `make test-app` runs the unit tests and the API tests; each API test starts
  its own `dex-server-zd dev` from `DEX_SERVER_ZD_BINARY`. `RUN=<regexp>`
  selects tests by name.

```sh
# dexcli 1.48 or later; dex-server-zd ships next to it.
export DEX_SERVER_ZD_BINARY="$(dirname "$(command -v dexcli)")/dex-server-zd"
make check-static && make test-app
```

Local run against an isolated stack (no credentials means every write fails
safely and is recorded):

```sh
D=~/.dex-dev/roadmap-engine
dexcli dev --dex-port 8993 --web-port 8994 --open=false --connectors-mcp=false \
  --connector-config-dir $D/connectors --zd-data-dir $D/zd \
  --flow-rendering-dir $D/flows --server-log-folder $D/logs
export DEX_FLOW_SERVICE_ADDRESS=127.0.0.1:8993 DEX_CONNECTOR_CONFIG_FILE=$D/connectors/connections.json
ROADMAP_LOCAL_SETTINGS=$D/settings.env node . worker
PORT=8995 node . web
```
