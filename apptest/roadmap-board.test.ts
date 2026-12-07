// The board sync through the github connector's Projects Steps (mocked): the
// issue is added once and only changed fields are written; a value the board
// has no option for is noted and not retried; a connection without the
// project scope pauses the item's sync.
import { setProjectItemFieldOptionNotFound, addProjectItemInsufficientScope } from "@superdurable/connector-github/mock";

import { apptest } from "./apptest.ts";
import { BOARD_ITEM_ID, BOB, ALICE, assert, boardWrites, newMocks, options, reachGate, reply, stopQuietly, waitItem } from "./support.ts";

{
  const mocks = newMocks();
  apptest(
    "TestBoardSyncAddsTheItemOnceAndWritesOnlyChangedFields",
    async (env) => {
      const { flow } = await reachGate(env);
      await env.eventually(15_000, async () => boardWrites(mocks).some((write) => write.fieldName === "Stage" && write.value === "Decide"));
      await env.eventually(15_000, async () => (await waitItem(env.dex, flow, "item-1", () => true)).item.version > 0 && mocks.projects.setProjectItemField().calls().length >= 6);
      const before = boardWrites(mocks).length;
      // A decider changes one field: the next sync writes that field alone, to the item it already has.
      await reply(flow, env.dex, BOB, "appetite: 3 weeks", "reply-appetite");
      await env.eventually(15_000, async () => boardWrites(mocks).some((write) => write.fieldName === "Appetite" && write.value === "3 weeks"));
      await waitItem(env.dex, flow, "item-1", () => true);
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      const after = boardWrites(mocks).slice(before);
      assert(JSON.stringify(after) === JSON.stringify([{ fieldName: "Appetite", value: "3 weeks" }]), `the edit wrote more than the changed field: ${JSON.stringify(after)}`);
      assert(mocks.projects.addProjectItem().calls().length === 1, "the issue was added to the board more than once");
      assert(mocks.projects.setProjectItemField().calls().every((call) => call.input.itemId === BOARD_ITEM_ID && call.input.projectNumber === 1), "a field write named another item or project");
      // Every field of the README's board was written once its value was known.
      const fields = new Set(boardWrites(mocks).map((write) => write.fieldName));
      for (const field of ["Stage", "Appetite", "MVP", "Keep metric", "Scale condition", "Research", "Kill date"]) {
        assert(fields.has(field), `the board field ${field} was never written`);
      }
      await stopQuietly(env.dex, "item-1");
    },
    options(mocks),
  );
}

{
  const mocks = newMocks();
  // The board's Stage field has no "Decide" option.
  mocks.projects.setProjectItemField().when(
    (input) => input.fieldName === "Stage" && input.singleSelectOptionName === "Decide",
    setProjectItemFieldOptionNotFound({ itemId: BOARD_ITEM_ID, fieldName: "Stage", cleared: false }),
  );
  apptest(
    "TestBoardOptionNotFoundIsNotedAndNotRetried",
    async (env) => {
      const { flow } = await reachGate(env);
      const noted = await waitItem(env.dex, flow, "item-1", (_state, decisions) => decisions.some((decision) => decision.action === "board"));
      const note = noted.decisions.find((decision) => decision.action === "board")!;
      assert(note.note.includes('no option Stage "Decide"') && note.note.includes("optionNotFound"), `the note does not say what the board refused: ${note.note}`);
      // The other fields are still written.
      await env.eventually(15_000, async () => boardWrites(mocks).some((write) => write.fieldName === "Kill date" && write.value === "2027-02-15"));
      // Another change does not send the refused value again.
      await reply(flow, env.dex, ALICE, "mvp: a smaller MVP", "reply-mvp");
      await env.eventually(15_000, async () => boardWrites(mocks).some((write) => write.fieldName === "MVP" && write.value === "a smaller MVP"));
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      const refused = mocks.projects.setProjectItemField().calls().filter((call) => call.input.fieldName === "Stage" && call.input.singleSelectOptionName === "Decide");
      assert(refused.length === 1, `the refused Stage value was sent ${refused.length} times`);
      const logged = (await waitItem(env.dex, flow, "item-1", () => true)).decisions.filter((decision) => decision.action === "board");
      assert(logged.length === 1, `the problem was noted ${logged.length} times`);
      await stopQuietly(env.dex, "item-1");
    },
    options(mocks),
  );
}

{
  const mocks = newMocks();
  mocks.projects.addProjectItem().default(addProjectItemInsufficientScope({}));
  apptest(
    "TestBoardWithoutProjectScopePausesTheItemsSync",
    async (env) => {
      const { flow } = await reachGate(env);
      const paused = await waitItem(env.dex, flow, "item-1", (_state, decisions) => decisions.some((decision) => decision.action === "board" && decision.note.includes("paused")));
      assert(paused.decisions.filter((decision) => decision.action === "board").length === 1, "the pause was noted more than once");
      const tries = mocks.projects.addProjectItem().calls().length;
      // Later changes do not try the board again while the sync is paused.
      await reply(flow, env.dex, ALICE, "appetite: 4 weeks", "reply-paused");
      await waitItem(env.dex, flow, "item-1", (state) => state.appetite === "4 weeks");
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      assert(mocks.projects.addProjectItem().calls().length === tries && tries === 1, `the paused board was tried again: ${mocks.projects.addProjectItem().calls().length}`);
      assert(mocks.projects.setProjectItemField().calls().length === 0, "a field was written without a board item");
      await stopQuietly(env.dex, "item-1");
    },
    options(mocks),
  );
}
