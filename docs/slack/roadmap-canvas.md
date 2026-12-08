# How to use #roadmap

Only the deciders (ROADMAP_DECIDERS) can drive items. Everything else in this channel is discussion.

*(paste lifecycle.png here: the lifecycle on top, the brief loop at the bottom)*

## Add an idea

Post a **new message** (not a thread reply):

```
idea: Dark mode for the dashboard
Users keep asking for it on calls.
Came up on the Acme call.
```

The first line is the title; anything below becomes the description. The engine files the GitHub issue and replies in your message's thread. That thread is the item from now on.

## Move an item: reply in its thread

| Stage | Reply | What happens |
|---|---|---|
| Idea | `research` | Quick scan in the thread, then deep research (report as a GitHub PR) |
| Idea | `kill` | Dropped now |
| Validate | `skip` | Go to the gate without deep research |
| Decide (the gate) | `approve` | Learn starts in 24 h unless another decider replies `veto` |
| Decide | `change scope` | Edit fields, then the gate posts again |
| Decide | `not now` | Parked in Later after 24 h |
| Decide | `kill` | Killed after 24 h |
| Learn | *(nothing)* | Log progress with `evidence: …`; reminder 7 days before the kill date |
| Review (kill date) | `keep` · `extend` · `kill` | Scale · more time (set `kill date:` first) · Killed |
| Later | `revisit` · `kill` | Back to the gate · Killed |
| Any | `help` | What works for this item right now |

## Steer the MVP and the brief: paste your discussion

Talked it over somewhere else? Paste the result in the item's thread:

```
notes: Bob 和我聊了一下：Web view 先不做，CLI 就够了。
第一个用户就是我们自己。kill date 推到三月中。
```

Chat logs, memos and bullet points all work, in Chinese or English. In 1 to 3 minutes the thread shows a **brief proposal**: a summary, what changed, the fields it would set, and a link to the full draft.

| Reply | What happens |
|---|---|
| `notes: …` again | A new proposal that also takes this into account |
| `confirm` | Adopt it: MVP and the other fields update, and the brief is saved in GitHub (`briefs/`) |
| `brief` | Show the brief in force, as a refresher |

Your notes beat the research. If the deciders disagree, the brief lists it under "Decisions needed" instead of picking a side.

Language: an item's messages and its research summary follow the language of the idea. Write the idea's title in Chinese and the item answers in Chinese; write it in English and it answers in English. The brief's summary follows the language of your notes; when they are mixed, it uses the item's language. The details are in English. The `ROADMAP_LANGUAGE` setting is only the fallback, English by default.

## Edit a field: one per line, `name: value`

```
appetite: 3 weeks
mvp: a toggle in settings
keep metric: 20% of weekly users turn it on
kill date: 2027-02-15
health: At risk
evidence: 4 of 6 pilot users handed off daily
```

Other fields: `scale condition`, `horizon` (Now / Next / Later), `build repo` (owner/name). Health is On track / At risk / Off track.

## Good to know

- A reply starts with the command. Add why after a dash or a line break (`kill - no one asked twice`): the command applies and the context is posted on the issue as typed. A typo like `aprove` gets a "Did you mean `approve`?" reply and changes nothing.
- Research reports live in GitHub: `your-org/roadmap`, folder `research/`. The gate message links them.
- The board: GitHub Projects → Roadmap (your-org). It updates itself.
- Weekly digest here on Mondays at 9:00 PT, with the decisions agenda.
