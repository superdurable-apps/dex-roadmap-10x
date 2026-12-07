#!/usr/bin/env node
// A stand-in for `claude -p --output-format json`: FAKE_CLAUDE_MODE picks the
// answer, FAKE_CLAUDE_LOG (optional) receives {argv, stdin, cwd} as JSON.
import { writeFileSync } from "node:fs";

let mode = process.env.FAKE_CLAUDE_MODE || "structured";
const answer = {
  summary: "结论：做一个窄版本。\n需求真实，先做只读分享。",
  verdict: "Build a narrow version: demand is real for read-only sharing.",
  evidence: [{ point: "A popular request asks for handoff notes.", url: "https://example.com/issue/1" }],
  proposed: { appetite: "2 weeks", mvp: "Read-only handoff page", keepMetric: "10 weekly active teams", killDate: "2027-03-01", scaleCondition: "Half the rooms active in week 4" },
  reportMarkdown: "## Why\nDemand exists.",
};
const envelope = (fields) => JSON.stringify({ type: "result", subtype: "success", is_error: false, duration_ms: 1200, num_turns: 3, total_cost_usd: 0.12, session_id: "fake", ...fields });

let stdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => (stdin += chunk));
process.stdin.on("end", async () => {
  if (process.env.FAKE_CLAUDE_LOG) {
    writeFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({ argv: process.argv.slice(2), stdin, cwd: process.cwd(), dexKey: process.env.DEX_API_KEY ?? null }));
  }
  // A prompt may pick its own mode, so one worker process can serve several cases.
  mode = /\[fake-claude-mode:([a-z-]+)\]/.exec(stdin)?.[1] ?? (stdin.startsWith("You keep the build brief") ? "brief" : mode);
  const delay = Number(process.env.FAKE_CLAUDE_DELAY_MS || "0");
  if (delay > 0) {
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
  switch (mode) {
    case "brief":
      console.log(
        envelope({
          result: "done",
          structured_output: {
            summary: "MVP 改成只做 CLI 交接。\nWeb view 移到 Later。",
            changes: ["Bob 12/03 notes: Web view moved out of scope"],
            proposed: { mvp: "CLI handoff between two people", killDate: "2027-03-15", appetite: "" },
            markdown: "# Team handoff notes: brief v1\n\n## 摘要\n- 只做 CLI 交接\n\n## MVP: in scope / out of scope\nIn: CLI handoff. Out: Web view.",
          },
        }),
      );
      break;
    case "structured":
      console.log(envelope({ result: "done", structured_output: answer }));
      break;
    case "fenced":
      console.log(envelope({ result: "Here it is:\n```json\n" + JSON.stringify(answer, null, 2) + "\n```\nThanks." }));
      break;
    case "missing-field":
      console.log(envelope({ result: JSON.stringify({ ...answer, proposed: { ...answer.proposed, killDate: "next spring" } }) }));
      break;
    case "prose":
      console.log(envelope({ result: "I could not find enough evidence to answer." }));
      break;
    case "max-turns":
      console.log(envelope({ subtype: "error_max_turns", is_error: true, result: undefined }));
      process.exit(1);
      break;
    case "garbage":
      process.stderr.write("Error: not logged in\n");
      console.log("not json at all");
      process.exit(2);
      break;
    case "hang":
      process.on("SIGTERM", () => {
        // A process that ignores TERM; the runner must KILL it.
      });
      setInterval(() => {}, 1_000);
      break;
    default:
      console.error(`unknown FAKE_CLAUDE_MODE ${mode}`);
      process.exit(3);
  }
});
