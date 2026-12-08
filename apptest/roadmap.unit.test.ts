// Unit tests of the pure rules: thread edits, button values, the Approve
// check, the settings, and the Slack Trigger filters. No engine.
import { test } from "node:test";
import { strict as assert } from "node:assert";

import { approvalProblems, buttonValue, labelsFor, parseButtonValue, parseFieldEdits } from "../src/roadmap-types.ts";
import { readSettings } from "../src/settings.ts";

const REQUIRED = { ROADMAP_SLACK_CHANNEL_ID: "C0123456789", ROADMAP_DECIDERS: "U0AAAAAAAA1", ROADMAP_REPOSITORY: "your-org/roadmap" };
import { newClickFilter, newIdeaFilter, newReplyFilter, resolveClickFlow, toIdeaInput } from "../src/slack-triggers.ts";
import { detectLanguage, itemLanguage } from "../src/texts.ts";
import { DEFAULT_SCHEDULE, isFirstMonday, localTimeOn, nextOccurrence, validateSchedule } from "../src/schedule-time.ts";

test("thread replies edit the gate fields line by line", () => {
  const { edits, refused } = parseFieldEdits("Looks right.\nKill date: 2027-02-15\n*appetite*: 2 weeks\nhorizon: next\nhealth: sideways\nevidence: 9% weekly use");
  assert.deepEqual(edits, [
    { field: "killDate", value: "2027-02-15" },
    { field: "appetite", value: "2 weeks" },
    { field: "horizon", value: "Next" },
    { field: "evidence", value: "9% weekly use" },
  ]);
  assert.equal(refused.length, 1);
  assert.match(refused[0]!, /health is one of/);
  assert.deepEqual(parseFieldEdits("kill date: 15 Feb").edits, []);
  assert.deepEqual(parseFieldEdits("great idea: ship it").edits, []);
});

test("button values carry the item and the gate round", () => {
  assert.equal(buttonValue(12, 3), "item-12:3");
  assert.deepEqual(parseButtonValue("item-12:3"), { flowId: "item-12", round: 3 });
  assert.equal(parseButtonValue("item-0:1"), undefined);
  assert.equal(parseButtonValue("launch-1:1"), undefined);
});

test("Approve needs a keep metric and a future kill date", () => {
  assert.deepEqual(approvalProblems({}, "2026-12-03"), ["a keep metric", "a kill date"]);
  assert.deepEqual(approvalProblems({ keepMetric: "x", killDate: "2026-12-03" }, "2026-12-03"), ["a kill date after today (it is 2026-12-03)"]);
  assert.deepEqual(approvalProblems({ keepMetric: "x", killDate: "2027-02-15" }, "2026-12-03"), []);
});

test("the stage label replaces the previous one and keeps the others", () => {
  assert.deepEqual(labelsFor(["bet", "stage:idea", "needs-research"], "Decide"), ["bet", "needs-research", "stage:decide"]);
});

test("settings require the channel, the deciders and the repository", () => {
  assert.throws(() => readSettings(() => undefined), /ROADMAP_SLACK_CHANNEL_ID/);
  assert.throws(() => readSettings((name) => ({ ...REQUIRED, ROADMAP_DECIDERS: undefined })[name]), /ROADMAP_DECIDERS/);
  assert.throws(() => readSettings((name) => ({ ...REQUIRED, ROADMAP_REPOSITORY: undefined })[name]), /ROADMAP_REPOSITORY/);
  const settings = readSettings((name) => (REQUIRED as Record<string, string | undefined>)[name]);
  assert.deepEqual(settings.deciders, ["U0AAAAAAAA1"]);
  assert.deepEqual(settings.repository, { owner: "your-org", name: "roadmap" });
  assert.deepEqual(settings.project, { owner: "your-org", number: 1 });
  assert.equal(settings.projectSyncEnabled, false);
  assert.deepEqual(readSettings((name) => ({ ...REQUIRED, ROADMAP_DECIDERS: "U0AAAAAAA1, U0BBBBBBB2" })[name]).deciders, ["U0AAAAAAA1", "U0BBBBBBB2"]);
  assert.throws(() => readSettings((name) => ({ ...REQUIRED, ROADMAP_DECIDERS: "alice" })[name]), /ROADMAP_DECIDERS/);
});

test("the language defaults to English, accepts zh and refuses anything else", () => {
  const withLanguage = (language: string | undefined) => readSettings((name) => ({ ...REQUIRED, ROADMAP_LANGUAGE: language })[name]);
  assert.equal(withLanguage(undefined).language, "en");
  assert.equal(withLanguage("").language, "en");
  assert.equal(withLanguage("en").language, "en");
  assert.equal(withLanguage(" zh ").language, "zh");
  assert.throws(() => withLanguage("fr"), /ROADMAP_LANGUAGE must be en .* or zh .*"fr"/);
  assert.throws(() => withLanguage("ZH"), /ROADMAP_LANGUAGE/);
});

test("an item's language comes from its idea's title, with ROADMAP_LANGUAGE as the fallback", () => {
  assert.equal(detectLanguage("团队交接笔记"), "zh");
  assert.equal(detectLanguage("Team handoff notes"), "en");
  assert.equal(detectLanguage("做一个周报工具"), "zh");
  assert.equal(detectLanguage(""), undefined);
  assert.equal(detectLanguage("  ??? 2027 -- !! "), undefined);
  const en = { language: "en" as const };
  const zh = { language: "zh" as const };
  assert.equal(itemLanguage({ title: "" }, zh), "zh");
  assert.equal(itemLanguage({ title: "123" }, en), "en");
  // An item from before the field existed: its stored title decides.
  assert.equal(itemLanguage({ title: "Team handoff notes" }, zh), "en");
  assert.equal(itemLanguage({ title: "做一个周报工具" }, en), "zh");
  // The stored language wins over the title and the setting.
  assert.equal(itemLanguage({ title: "Team handoff notes", language: "zh" }, en), "zh");
});

test("the Trigger filters admit only the engine's buttons and thread replies in #roadmap", () => {
  const click = (over: Record<string, string>) => ({ id: "e1", payload: { teamId: "T", channelId: "C1", messageTimestamp: "1.1", threadTimestamp: "1.1", userId: "U1", actionId: "roadmap-approve", value: "item-1:1", actionTimestamp: "2.2", ...over } });
  const admit = newClickFilter("C1");
  assert.equal(admit(click({}) as never), true);
  assert.equal(admit(click({ channelId: "C2" }) as never), false);
  assert.equal(admit(click({ actionId: "approve" }) as never), false);
  assert.equal(admit(click({ value: "nonsense" }) as never), false);
  assert.equal(resolveClickFlow(click({}) as never), "item-1");
  const message = (over: Record<string, string>) => ({ id: "m1", payload: { teamId: "T", channelId: "C1", timestamp: "1.2", threadTimestamp: "1.1", userId: "U1", text: "mvp: x", ...over } });
  const replies = newReplyFilter("C1");
  assert.equal(replies(message({}) as never), true);
  assert.equal(replies(message({ threadTimestamp: "1.2" }) as never), false);
  assert.equal(replies(message({ channelId: "C2" }) as never), false);
});

test("kill dates arrive at 08:00 Los Angeles time; the first Monday is in the first week", () => {
  assert.equal(localTimeOn("2027-02-15", "08:00", "America/Los_Angeles").toISOString(), "2027-02-15T16:00:00.000Z");
  assert.equal(localTimeOn("2027-07-15", "08:00", "America/Los_Angeles").toISOString(), "2027-07-15T15:00:00.000Z");
  assert.equal(isFirstMonday("2026-12-07"), true);
  assert.equal(isFirstMonday("2026-12-14"), false);
  assert.equal(isFirstMonday("2026-12-01"), false);
});

test("board values map to exactly one setProjectItemField value and back", async () => {
  const { projectFieldInput } = await import("../src/roadmap-item-flow.ts");
  const { boardFields, projectItemView, shownValue } = await import("../src/project-board.ts");
  const base = { owner: "o", projectNumber: 1, itemId: "I", fieldName: "F" };
  assert.deepEqual(projectFieldInput({ ...base, value: { option: "Decide" } }), { ...base, singleSelectOptionName: "Decide" });
  assert.deepEqual(projectFieldInput({ ...base, value: { date: "2027-02-15" } }), { ...base, date: "2027-02-15" });
  assert.deepEqual(projectFieldInput({ ...base, value: { clear: true } }), { ...base, clear: true });
  const fields = boardFields({ stage: "Learn", appetite: "2 weeks" });
  assert.equal(fields.length, 9);
  assert.deepEqual(fields.find(([name]) => name === "Kill date")![1], { clear: true });
  const view = projectItemView({
    url: "u",
    fieldValues: [
      { fieldName: "Stage", kind: "singleSelect", singleSelectOptionName: "Learn" },
      { fieldName: "Kill date", kind: "date", date: "2027-02-15" },
      { fieldName: "Points", kind: "number", number: 3 },
      { fieldName: "Sprint", kind: "iteration", iterationTitle: "Iteration 4" },
    ],
  });
  assert.deepEqual(view, { issueUrl: "u", fields: { Stage: "Learn", "Kill date": "2027-02-15", Points: "3", Sprint: "Iteration 4" } });
  assert.equal(shownValue({ option: "Learn" }), view.fields.Stage);
});

test("one-word thread replies name the same decisions as the buttons", async () => {
  const { commandAction } = await import("../src/roadmap-item-flow.ts");
  const { ACTIONS } = await import("../src/roadmap-types.ts");
  assert.equal(commandAction("approve", "decide"), ACTIONS.approve);
  assert.equal(commandAction("  Not now. ", "decide"), ACTIONS.notNow);
  assert.equal(commandAction("<@U0AAAAAAAA1> change scope", "decide"), ACTIONS.changeScope);
  assert.equal(commandAction("kill", "decide"), ACTIONS.kill);
  assert.equal(commandAction("kill", "review"), ACTIONS.reviewKill);
  assert.equal(commandAction("skip deep research", "deep-research"), ACTIONS.skipDeep);
  assert.equal(commandAction("kill date: 2027-02-15", "decide"), undefined);
  assert.equal(commandAction("approve this please", "decide"), undefined);
});

test("idea: messages parse into a title and a body, and only top-level ones in #roadmap are admitted", async () => {
  const { parseIdea, ideaIssueBody } = await import("../src/roadmap-schedule-flow.ts");
  assert.deepEqual(parseIdea("idea: Dark mode\nTwo people's agents pass work.\nFrom a call."), { title: "Dark mode", body: "Two people's agents pass work.\nFrom a call." });
  assert.deepEqual(parseIdea("  IDEA:  Shared runbooks  "), { title: "Shared runbooks", body: "" });
  assert.deepEqual(parseIdea("idea:"), { title: "", body: "" });
  assert.equal(parseIdea("an idea: not at the start"), undefined);
  assert.equal(parseIdea("ideas are cheap"), undefined);
  assert.match(ideaIssueBody({ body: "", by: "U1" }), /### The idea[\s\S]*### Where it came from[\s\S]*U1/);
  const message = (over: Record<string, string>) => ({ id: "m1", payload: { teamId: "T", channelId: "C1", timestamp: "1.2", threadTimestamp: "", userId: "U1", text: "idea: x", ...over } });
  const admit = newIdeaFilter("C1");
  assert.equal(admit(message({}) as never), true);
  assert.equal(admit(message({ threadTimestamp: "1.2" }) as never), true);
  assert.equal(admit(message({ threadTimestamp: "1.1" }) as never), false);
  assert.equal(admit(message({ channelId: "C2" }) as never), false);
  assert.equal(admit(message({ text: "hello" }) as never), false);
  assert.deepEqual(toIdeaInput(message({}) as never), { eventId: "m1", userId: "U1", threadTs: "1.2", text: "idea: x" });
});

test("help names what can be replied at each stage", async () => {
  const { helpText, isHelpRequest } = await import("../src/item-render.ts");
  assert.equal(isHelpRequest("help"), true);
  assert.equal(isHelpRequest("<@U0AAAAAAAA1> Help?"), true);
  assert.equal(isHelpRequest("?"), true);
  assert.equal(isHelpRequest("help me decide"), false);
  const state = { issueNumber: 1, title: "T", issueUrl: "", stage: "Idea", phase: "idea", labels: [], stageSince: "", round: 0, deadlines: {}, evidence: [], threads: [], version: 1 } as never;
  assert.match(helpText(state), /`research`[\s\S]*`kill`[\s\S]*idea: <title>/);
  assert.match(helpText({ ...(state as object), stage: "Decide", phase: "decide" } as never), /`approve`, `change scope`, `not now` or `kill`/);
});

test("a reply that starts with a command applies it, and the words after a separator are its context, as typed", async () => {
  const { parseCommand, commandAction, commandWithoutSeparator } = await import("../src/roadmap-item-flow.ts");
  const { ACTIONS } = await import("../src/roadmap-types.ts");
  const { contextComment } = await import("../src/item-render.ts");
  const why = "we are building a community post watch for Reddit and Hacker News first, validate first before using paid API for X";
  assert.deepEqual(parseCommand(`change scope - ${why}`), { word: "change scope", context: why });
  assert.deepEqual(parseCommand(`<@U0AAAAAAAA1> Kill: nobody asked twice`), undefined); // kill: is the kill date field
  assert.deepEqual(parseCommand("kill, nobody asked twice"), { word: "kill", context: "nobody asked twice" });
  assert.deepEqual(parseCommand("Approve.\nkill date: 2027-03-01\nship it"), { word: "approve", context: "kill date: 2027-03-01\nship it" });
  assert.deepEqual(parseCommand("not now — after the launch"), { word: "not now", context: "after the launch" });
  assert.deepEqual(parseCommand("confirm: 同意"), { word: "confirm", context: "同意" });
  assert.deepEqual(parseCommand("skip deep research. the scan is enough"), { word: "skip deep research", context: "the scan is enough" });
  assert.deepEqual(parseCommand("Not now."), { word: "not now", context: "" });
  // A space is not a separator: discussion that starts with a command word is not a command.
  for (const text of ["kill switch first", "research shows people want it", "approve this please", "keep metric: weekly users", "kill date: 2027-02-15", "approved", "change scope?"]) {
    assert.equal(parseCommand(text), undefined, text);
  }
  assert.equal(commandAction(`change scope - ${why}`, "decide"), ACTIONS.changeScope);
  assert.equal(commandAction("kill\nnot worth it", "review"), ACTIONS.reviewKill);
  // ...but a command of the phase followed by a space and words gets a hint, not silence.
  assert.equal(commandWithoutSeparator(`change scope ${why}`, "decide"), "change scope");
  assert.equal(commandWithoutSeparator("kill date is too soon", "decide"), undefined);
  assert.equal(commandWithoutSeparator("research shows people want it", "decide"), undefined);
  // The issue comment quotes every line unchanged, Slack's escapes undone.
  const comment = contextComment("change scope", "U1", "2026-12-08T10:00:00Z", "Reddit &amp; HN first\n<@U2> agrees &lt;3");
  assert.equal(comment, "**Roadmap `change scope`: context** (2026-12-08, by Slack user U1, verbatim from the Slack thread)\n\n> Reddit & HN first\n> <@U2> agrees <3");
});

test("a reply that reads like a mistyped command is answered with the command, never applied", async () => {
  const { nearMissCommand } = await import("../src/roadmap-item-flow.ts");
  assert.equal(nearMissCommand("aprove", "decide"), "approve");
  assert.equal(nearMissCommand("<@U0AAAAAAAA1> lets approve it!", "decide"), "approve");
  assert.equal(nearMissCommand("ok, not now", "decide"), "not now");
  assert.equal(nearMissCommand("reserch", "idea"), "research");
  assert.equal(nearMissCommand("let's kill it", "later"), "kill");
  assert.equal(nearMissCommand("revist", "later"), "revisit");
  // Discussion, negations, other phases' commands and field lines stay silent.
  assert.equal(nearMissCommand("don't kill it yet", "decide"), undefined);
  assert.equal(nearMissCommand("I think we should approve this after the call with Bob tomorrow", "decide"), undefined);
  assert.equal(nearMissCommand("approve", "idea"), undefined);
  assert.equal(nearMissCommand("kill date 2027-03-01", "decide"), undefined);
  assert.equal(nearMissCommand("sounds good", "decide"), undefined);
  assert.equal(nearMissCommand("approve or kill?", "decide"), undefined);
});

test("the digest is weekly: Mondays at 09:00 Los Angeles time", () => {
  const at = (iso: string) => nextOccurrence(new Date(iso), DEFAULT_SCHEDULE).at.toISOString();
  // Friday evening -> Monday 09:00 PST (17:00Z)
  assert.equal(at("2026-12-05T03:00:00Z"), "2026-12-07T17:00:00.000Z");
  // Monday 08:00, when a wait from the older daily schedule fires -> the same Monday 09:00
  assert.equal(at("2026-12-07T16:00:00Z"), "2026-12-07T17:00:00.000Z");
  // Monday after 09:00 -> the next Monday
  assert.equal(at("2026-12-07T18:00:00Z"), "2026-12-14T17:00:00.000Z");
  // daylight saving time: 09:00 PDT is 16:00Z
  assert.equal(at("2027-07-08T00:00:00Z"), "2027-07-12T16:00:00.000Z");
  assert.throws(() => validateSchedule({ ...DEFAULT_SCHEDULE, weekday: 7 }), /weekday/);
});
