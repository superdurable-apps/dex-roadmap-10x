# Dex Roadmap 10x

A roadmap for a team whose agents build faster than it can meet. Ideas go into Slack, an agent researches each one, and the team decides in the thread: build it to learn, park it, or kill it. Every bet gets a keep metric and a kill date before anyone builds, and comes back on that date for a review whose default is kill.

The method is adapted from Addy Osmani, "Your Ambition is your Agent's Bottleneck" (2026-12-01). The engine is a [Dex](https://superdurable.io) application: each idea is a durable Flow that waits days or weeks for research, decisions and kill dates without losing its place.

- **Slack** (`#roadmap`) is where people work: post `idea: …`, reply `research`, `approve`, `kill`, `notes: …`.
- **GitHub** is the record: an issue per bet, research reports and briefs as PRs, and a Projects board kept in step.
- **Dex** holds each item's state and decision log, and sends the weekly digest on Mondays.

Setup is in [Setup](#setup) below; developer notes are in [AGENTS.md](AGENTS.md).

## The route every item takes

| Stage | What happens | Leaves the stage when |
|---|---|---|
| Idea | One line plus where it came from. Anyone files it with the "New idea" form. | Someone adds `needs-research`. |
| Validate | Market validation: demand signals, competitors, repo facts, a verdict. The report goes in `research/<slug>.md` (and may link a page). | The report is done. |
| Decide | Decision gate at the weekly meeting: build or not, how much (appetite), what the MVP is, the keep metric, the kill date, the scale condition. | All of those fields are filled, or the item is Killed. |
| Learn | Build for learning: prototypes first, marked experimental, small blast radius. Work is sub-issues in the owning repo. | The kill date arrives. |
| Review | Evidence review on the kill date. **Default is kill.** Extending needs a written reason. | Keep, extend once, or kill. |
| Scale | Build for maintaining. It is now a product commitment. | Done. |
| Killed | Write one line in `NOT-DOING.md`. Killing on time is a success. | |

## Rules

1. **Write the keep metric and kill date before building.** "If 15% of requesters use it weekly after 30 days, we keep it" — dated, before launch.
2. **When build time is shorter than meeting time, skip the meeting.** Prototype instead; the prototype is the spec and the learning log is the PRD.
3. **Ask the multiplier question once per item:** if this were 10x or 100x cheaper to build, what would we do differently? Divide the estimate by 30 and list what is in the way: real constraints, old process, missing checks.
4. **Code is cheap, promises are not.** Separate building to learn from building to maintain.
5. **What we choose not to build is the product.** Keep `NOT-DOING.md` honest.

## Cadence

- **Weekly digest** (agent, Monday 09:00 Los Angeles time, 5 minutes to read): new ideas and signals since the last digest, items stuck at Decide for more than 3 days, kill dates within 7 days, the week's decisions.
- **Weekly** (the deciders, 30 minutes): clear the Decide column, review due evidence, set Health on every active item.
- **Monthly** (agent): rerun `IMPOSSIBLE.md` and `NOT-DOING.md` against current models.

Decision gate: any decider can approve; another decider can veto within 24 hours.

## Three signals

- **Evidence to decision:** days from the research report to the decision.
- **Killed on time:** of the items that missed their keep metric, the share killed in the week of their kill date.
- **Revert rate:** share of shipped changes that were reverted. If it climbs, add checks before adding items.

## Project fields

Stage · Horizon (Now / Next / Later) · Appetite · MVP · Keep metric · Kill date · Scale condition · Health (On track / At risk / Off track) · Research (link).


## Engine

A Dex application in this repository (the files at the root: `dex-app.yaml`, `src/`, `apptest/`) does the bookkeeping. Developer notes are in [AGENTS.md](AGENTS.md).

- **Slack drives every item.** The deciders run the whole lifecycle from `#roadmap`; GitHub stays the record. Reply `help` in any item's thread for what can be typed at its stage. A reply that starts with a command applies it: the command alone, or the command, a dash, colon, comma or line break, and context (`change scope - Reddit and HN first`). The context is kept in the decision log and posted on the issue, the board card, as typed; `field: value` lines in it edit the fields too. A space alone does not separate ("kill switch" is discussion), and `kill:`/`keep:` stay field edits; a command followed by a space and words gets a hint instead. Any other reply is discussion and changes nothing. A short reply that looks like a mistyped command (`aprove`, "let's kill it") gets a "Did you mean `kill`?" answer and is not applied.
- **New bets.** Post `idea: <title>` at the top of `#roadmap` (lines after the first become the issue body). The engine files the issue labelled `bet`, and the message becomes the item's thread. Only the deciders can add ideas this way. An issue labelled `bet` some other way (the New idea form) is picked up by the 15-minute poll, which opens a new thread for it.
- **Validate.** Reply `research` in the item's thread (or add `needs-research` on the issue) to run a quick scan (Hacker News and public pages) into the thread, then deep research on the research worker. `skip` goes straight to the gate. `kill` drops an idea before research.
- **Decide.** The gate message shows the verdict and the proposed fields. Reply in its thread with `approve`, `change scope`, `not now` or `kill`. Only the deciders decide. Approve needs a keep metric and a kill date. Another decider can reply `veto` within 24 hours. With no decision, a reminder follows every 3 days. A parked item comes back with `revisit`, or is dropped with `kill`.
- **Brief.** The requirements starting point of an item, at `briefs/<slug>.md`. Paste raw discussion (a chat log, a memo, bullet points) in the item's thread as `notes: …`: the research worker on the research machine rewrites the brief from every note, the research and the fields, and the thread shows a proposal (summary, changes, the fields it would set, a draft link). `confirm` adopts it: its fields are written like a reply's, and the brief is saved on `main`. More `notes:` before `confirm` give a new proposal. `brief` shows the brief in force. Deciders' notes beat the research; a disagreement between deciders is listed under Decisions needed, never decided. An item's messages follow the language of its idea: a title with Chinese gets Chinese, an English title gets English. The brief's summary follows the notes; mixed notes use the item's language. The details are in English. Research reports start with a summary in the item's language. `ROADMAP_LANGUAGE` is only the fallback, English by default.
- **Edit fields** by replying in the item's thread, one per line: `appetite: 2 weeks`, `mvp: ...`, `keep metric: ...`, `kill date: 2027-02-15`, `scale condition: ...`, `horizon: Now`, `health: At risk`, `build repo: your-org/app`, `evidence: ...`.
- **Learn → Review.** A reminder comes 7 days before the kill date. On the kill date the evidence review asks for `keep`, `extend` (reply with a new kill date first) or `kill`. With no decision in 7 days the item is killed.
- **Killed** items get the `NOT-DOING.md` line as an issue comment, to copy in a PR, until the github connector can open one.
- **Every decision** is recorded in Dex (Dex Web shows each item's history), as a comment on the issue, and as a `stage:*` label.
- **Digests.** Weekly, Mondays at 09:00 Los Angeles time, with the meeting agenda, which adds the evidence-to-decision and killed-on-time signals. The first Monday adds a reminder to rerun `IMPOSSIBLE.md` and review `NOT-DOING.md`.
- **The board.** With `PROJECT_SYNC_ENABLED=true` the engine adds each bet to the Roadmap project and keeps Stage, Horizon, Health, Appetite, MVP, Keep metric, Scale condition, Research and Kill date in step with Dex, writing only fields that changed. It uses its own GitHub connection, `roadmap-github-projects` (the *GitHub OAuth, projects and repository issues* method). A field the board cannot take (a missing field or option) is noted in the item's thread log and the weekly digest. A missing scope pauses that item's sync for a day. The weekly digest also lists fields edited by hand on the board; the next change from Dex overwrites them. With the setting off, the fields are set by hand. To turn the sync on, bind `roadmap-github-projects` to a GitHub connection of that method in Dex Cloud Setup and set `PROJECT_SYNC_ENABLED=true`.
- **No model key.** Without `ANTHROPIC_API_KEY` the quick scan is skipped with a note in the thread and the item goes straight to deep research.

## Setup

You need a Dex Cloud project, a Slack workspace, a GitHub repository for the bets (it can be this one, forked) and, for deep research, a machine with Claude Code and `gh`.

1. **Fork or copy this repository.** The bets, research reports and briefs are written to it, so it is usually private.
2. **Import it in Dex Cloud** (Dex Apps import reads `dex-app.yaml` and `.dex/template.json` at the root).
3. **Connections** in Dex Cloud Setup: `roadmap-slack` (a Slack app with a bot token in `#roadmap`; an `xapp-` token and Interactivity if you want buttons), `roadmap-github` (issue write on the repository), `roadmap-hacker-news`, `roadmap-web-feed`. Optional: `roadmap-github-projects` for the board sync.
4. **Settings:** `ROADMAP_SLACK_CHANNEL_ID`, `ROADMAP_DECIDERS` (Slack user IDs), `ROADMAP_REPOSITORY` (owner/name), and the secret `ANTHROPIC_API_KEY` for the quick scan. The full table is in [AGENTS.md](AGENTS.md#settings-and-secrets).
5. **Publish** a version to Live. The schedule Flow starts by itself and polls every 15 minutes.
6. **Research worker:** on a machine you control, copy `research-worker/env.example` to a mode-600 env file, fill it in, and start `research-worker/run.sh`. See [research-worker/README.md](research-worker/README.md).
7. Paste [docs/slack/roadmap-canvas.md](docs/slack/roadmap-canvas.md) into the channel canvas so everyone knows the commands.

Tests: `make bootstrap && make check-static && make test-app`.

## License

MIT, see [LICENSE](LICENSE).
