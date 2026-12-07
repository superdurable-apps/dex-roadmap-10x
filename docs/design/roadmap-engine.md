# Roadmap engine: design

## 1. Goal

Run the roadmap described in the [README](../../README.md) with as little human bookkeeping as possible:

- Every big feature or product idea goes through market validation before a decision.
- A decision gate records whether we build it, how much (appetite), what the MVP is, the keep metric, the kill date and the scale condition.
- On the kill date, the item comes back for an evidence review whose default is kill.
- The team sees the state of everything weekly in Slack and in a 30-minute meeting, and can measure itself with three signals.

People keep working where they already work: **GitHub** (issues, the Projects board) and **Slack** (`#roadmap`). A Dex application does the part people forget: reminders, follow-ups, deadlines, and the record of who decided what.

### Non-goals

- A public roadmap or voting board.
- Tracking build work. That stays in sub-issues and PRs in the owning repos.

## 2. Design decisions

IDs stay stable as code comments cite them; R5 applied only to the first deployment and is left out.

| ID | Decision |
|---|---|
| R1 | GitHub Projects is the board; a Dex application is the engine. |
| R2 | Items, research reports and briefs live in one repository (`ROADMAP_REPOSITORY`). |
| R3 | Digests and decision threads go to one Slack channel, `#roadmap`. |
| R4 | Any decider can approve at a gate; another decider can veto within 24 hours. |
| R6 | The engine runs hosted on Dex Cloud. Deep validation research runs on a separate worker on a machine you control. |
| R7 | Process rules come from Addy Osmani, "Your Ambition is your Agent's Bottleneck" (2026-12-01): keep metric and kill date before building, kill by default, prototype instead of meeting, multiplier question, three signals, an impossible list. |
| R8 | The engine code lives in the same repository as the items. App files sit at the root because Dex Apps import needs `dex-app.yaml` and `.dex/template.json` there. |
| R9 | The quick scan uses an Anthropic model (app secret `ANTHROPIC_API_KEY`). |
| R10 | Evidence for a Review is typed into the Slack thread. An analytics source may come later. |
| R11 | The digest is weekly, Mondays 09:00 America/Los_Angeles, together with the meeting agenda. |
| R12 | Decisions are one-word replies in an item's thread (`approve`, `change scope`, `not now`, `kill`, `veto`, `keep`, `extend`, `revisit`, `research`, `skip`), with the same checks as the buttons, because a Slack app without Interactivity never receives button clicks. |

## 3. Architecture

```mermaid
flowchart LR
  subgraph GitHub["GitHub: your-org/roadmap"]
    I[Issues labelled bet]
    P[Roadmap project fields]
    R[research/*.md]
  end
  subgraph Cloud["Dex Cloud: roadmap-engine (Live)"]
    S[RoadmapScheduleFlow\none per app]
    F[RoadmapItemFlow\none per item]
  end
  subgraph Machine["research machine"]
    W[Research worker\nqueue roadmap-research]
  end
  SL[Slack #roadmap]
  S -- "every 15 min: find new bets" --> I
  S -- "start / signal" --> F
  F -- "writes Stage, Health, Kill date" --> P
  F -- "decision comments, labels" --> I
  F -- "deep research Step" --> W
  W -- "report page + PR" --> R
  F -- "gate message" --> SL
  SL -- "buttonClicked, threadReplyCreated" --> F
  S -- "weekly digest" --> SL
```

**Source of truth.** Dex holds the item's stage, fields and decision log. GitHub fields and Slack messages are views the Flow writes. A person who edits a Project field by hand is overwritten at the next write; the digest says so when it notices a difference.

### Where the workers run

- **Engine Worker:** the application's Worker on Dex Cloud, TypeScript (`node-ts-v1` build profile), published to Live on a Dex Cloud server. Nobody's laptop is involved.
- **Research worker:** a separate Dex Worker process on a machine you control. It connects to the same Dex Server with an API key, polls only the `roadmap-research` task queue, and runs headless Claude Code. If that machine is offline, the research Step waits in the queue and starts when the worker comes back.

## 4. RoadmapItemFlow

One Flow per item. Flow ID `item-<issue number>`, for example `item-1`.

### State (Attributes)

`stage`, `title`, `issueNumber`, `appetite`, `mvp`, `keepMetric`, `killDate`, `scaleCondition`, `horizon`, `health`, `researchUrl`, `verdict`, and `decisions` (an append-only list of `{at, who, action, note}`).

### Steps

| Step | Does | Waits for | Moves to |
|---|---|---|---|
| Intake | Reads the issue, sets `stage = Idea`, adds the issue to the project. | — | Wait for research |
| WaitForResearch | — | the `needs-research` label (signalled by the schedule), or a `research` reply | QuickScan |
| QuickScan | Hosted Dex Agent with the hackernews and web-feed connectors (Reddit optional): demand signals and obvious competitors in minutes. Posts a summary to the item's Slack thread. | — | DeepResearch, or Decide if a decider replies "skip deep research" |
| DeepResearch | Sends the research task to the `roadmap-research` queue (section 5). | the task result; a 48-hour Timer posts a reminder, it does not fail | Decide |
| Decide | Posts the gate message to `#roadmap`: verdict, proposed appetite, MVP, keep metric, kill date, scale condition, answered by the replies `approve`, `change scope`, `not now`, `kill` (or buttons when Interactivity is on). Free-text replies in the thread edit fields. | a button click from an allowed decider; a 3-day Timer re-posts a reminder | VetoWindow |
| VetoWindow | Records the decision and tells another decider. | 24-hour Timer, or a **Veto** click by another decider | Learn / Later / Killed, or back to Decide on veto |
| Learn | Requires keep metric and kill date to be set. Creates the build sub-issue in the owning repo when the gate named one. | Timer until `killDate`; a 7-day-before reminder | Review |
| Review | Posts the evidence review: keep metric, what we measured (entered in the thread), answered by `keep`, `extend` or `kill`. | a decision; with no decision after 7 days the item is killed and the digest says so | Scale, Learn (extend once, new kill date required), Killed |
| Scale / Later / Killed | Terminal or long wait. Killed posts its `NOT-DOING.md` line as an issue comment. Later waits for a "revisit" click. | — | — |

Every Step that writes to GitHub or Slack goes through an outbox with an idempotency key so a retried Step never posts twice.

### Who can decide

The allowed deciders are the Slack user IDs in `ROADMAP_DECIDERS`, checked against the sender of every reply or click. Dex Web does not verify identity yet, so decisions are not taken from Dex Web; it is where you look at an item's history.

## 5. Deep research worker

**Input:** issue number, title, body, the questions from the issue form, and the quick-scan summary.

**What it runs:** headless Claude Code: demand signals (HN, GitHub, forums), competitor landscape from official sources, repo analysis when relevant, then a verdict with a proposed appetite, MVP, keep metric, kill date and scale condition.

**Output:**
- A report file, linked from the issue.
- A PR to this repo adding `research/<slug>.md` with the verdict and proposed gate fields.
- A structured result back to the Flow: `{reportUrl, prUrl, verdict, proposed: {appetite, mvp, keepMetric, killDate, scaleCondition}}`.

**Failure and cost:**
- One attempt per task. A run can take an hour, so the worker heartbeats.
- If the worker dies mid-run, the Step reports outcome unknown and the gate message says so, rather than running again silently.
- A per-run budget cap is set in the worker's config.

## 6. Schedule and digests

`RoadmapScheduleFlow` is one long-lived Flow:

- **Every 15 minutes:**
  - Lists open issues labelled `bet` and starts a Flow for any new one.
  - Signals `needs-research` labels it has not seen.
  - The GitHub connector has no Trigger for issues, so this polls.
- **Weekly digest, Mondays 09:00 America/Los_Angeles (R11):**
  - New items and signals.
  - Items waiting at Decide for more than 3 days.
  - Kill dates within 7 days.
  - The week's decisions.
  - Any GitHub field edited by hand.
- **Weekly, Monday 09:00, with the digest:** the agenda for the 30-minute meeting (every item at Decide or Review) and the three signals.
- **Monthly, first Monday:**
  - Reminds us to rerun `IMPOSSIBLE.md` and review `NOT-DOING.md`.
  - The rerun itself is done by a person for now.

## 7. Three signals

All three are computed from the Flows' decision logs, not typed in:

- **Evidence to decision:** time from the research result to the gate decision, median over the last 30 days.
- **Killed on time:** of the items whose Review ended in Kill or should have, the share killed within 7 days of the kill date.
- **Revert rate:** share of merged PRs linked to Learn or Scale items that were reverted. Needs the github connector to list PRs and detect reverts. We start with the first two; revert rate comes in a later PR.

## 8. Known limits

- The GitHub connector has no issue Trigger, so the schedule polls every 15 minutes.
- No released github operation is marked for agent use, so the quick scan reads GitHub pages through the web feed connector.
- Slack button clicks need a Socket Mode connection; thread replies work without it.
- Dex Web does not verify identity yet, so decisions are taken only from Slack.
- Revert rate shows "not measured yet": it needs the github connector to list PRs and detect reverts.
- Killed items get their `NOT-DOING.md` line as an issue comment, to copy in a PR by hand.
