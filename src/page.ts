/** The status page: when the schedule last polled the bets and posted a digest. Items live in Dex Web, GitHub and Slack. */
export const page = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Roadmap engine</title>
<style>
  :root { --bg: #fbfaf7; --fg: #1d1d1b; --muted: #6b6a66; --accent: #1f5f4a; }
  @media (prefers-color-scheme: dark) { :root { --bg: #161615; --fg: #ecebe6; --muted: #a09e97; --accent: #6fbf9f; } }
  body { margin: 0; background: var(--bg); color: var(--fg); font: 16px/1.5 system-ui, sans-serif; }
  main { max-width: 720px; margin: 0 auto; padding: 24px 16px 48px; }
  h1 { font-size: 24px; margin: 0 0 8px; }
  .muted { color: var(--muted); }
  dt { font-weight: 600; margin-top: 10px; }
  button { font: inherit; padding: 8px 14px; border-radius: 8px; border: 1px solid var(--accent); background: var(--accent); color: var(--bg); cursor: pointer; }
</style>
</head>
<body>
<main>
  <h1>Roadmap engine</h1>
  <p class="muted">Items, gates and decisions live in Slack #roadmap, the GitHub board and Dex Web. This page only shows the schedule's health.</p>
  <dl id="status"><dt>Loading…</dt></dl>
  <p><button id="poll">Check for new bets now</button> <span class="muted" id="note"></span></p>
</main>
<script>
const row = (label, value) => "<dt>" + label + "</dt><dd>" + String(value ?? "never").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]) + "</dd>";
async function load() {
  const { schedule } = await (await fetch("/api/status")).json();
  document.getElementById("status").innerHTML = schedule
    ? row("Last poll of the bets", schedule.lastPollAt) + row("Poll error", schedule.lastPollError ?? "none") + row("Last digest", schedule.lastDigestAt) + row("Next digest", schedule.nextDigestAt) + row("Last start or post error", schedule.lastStartError ?? "none")
    : "<dt>The schedule has not started.</dt>";
}
document.getElementById("poll").addEventListener("click", async () => {
  const response = await fetch("/api/poll", { method: "POST" });
  document.getElementById("note").textContent = response.ok ? "Queued." : "Could not queue a poll.";
});
load().catch(() => { document.getElementById("status").innerHTML = "<dt>Could not read the status.</dt>"; });
</script>
</body>
</html>
`;
