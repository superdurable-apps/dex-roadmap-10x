#!/usr/bin/env node
// A stand-in for gh that answers the calls ghPrOpener makes and appends each
// call ({args, stdin}) as one JSON line to FAKE_GH_LOG. FAKE_GH_BRANCH_EXISTS=1
// answers the branch creation as GitHub does for an existing branch.
import { appendFileSync } from "node:fs";

const args = process.argv.slice(2);
let stdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => (stdin += chunk));
process.stdin.on("end", () => {
  if (process.env.FAKE_GH_LOG) {
    appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify({ args, stdin }) + "\n");
  }
  const joined = args.join(" ");
  if (args[0] === "api" && /git\/ref\/heads\//.test(joined)) {
    console.log("0123456789abcdef0123456789abcdef01234567");
  } else if (args[0] === "api" && /git\/refs/.test(joined)) {
    if (process.env.FAKE_GH_BRANCH_EXISTS === "1") {
      console.error("gh: Reference already exists (HTTP 422)");
      process.exit(1);
    }
    console.log("{}");
  } else if (args[0] === "api" && args.includes("PUT")) {
    console.log("{}");
  } else if (args[0] === "api" && /contents\//.test(joined)) {
    console.error("gh: Not Found (HTTP 404)");
    process.exit(1);
  } else if (args[0] === "pr" && args[1] === "list") {
    console.log("");
  } else if (args[0] === "pr" && args[1] === "create") {
    console.log("https://github.com/your-org/roadmap/pull/42");
  } else {
    console.error(`fake gh: unexpected call ${joined}`);
    process.exit(9);
  }
});
