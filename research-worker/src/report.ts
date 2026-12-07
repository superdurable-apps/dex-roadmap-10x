// The research/<slug>.md file one run writes, in the shape of a research report.
import type { ResearchTask } from "../../src/research-contract.ts";

import type { ResearchAnswer, RunStats } from "./claude.ts";
import { taskLanguage } from "./prompt.ts";

const SUMMARY_HEADING = { en: "## Summary", zh: "## 中文摘要" } as const;

/** The markdown file of one research run. */
export function renderReport(task: ResearchTask, answer: ResearchAnswer, stats: RunStats, today: string): string {
  const { proposed } = answer;
  const evidence = answer.evidence.length === 0 ? ["- (the run cited no sources)"] : answer.evidence.map((item) => `- ${oneLine(item.point)} ([source](${item.url}))`);
  const cost = [stats.turns === undefined ? undefined : `${stats.turns} turns`, stats.costUsd === undefined ? undefined : `$${stats.costUsd.toFixed(2)}`]
    .filter((part) => part !== undefined)
    .join(", ");
  return [
    `# ${oneLine(task.title)} — research`,
    "",
    `Issue: ${task.issueUrl} (round ${task.round}, ${today}). Minimal automated research by the roadmap research worker${cost ? ` (${cost})` : ""}.`,
    "",
    ...(answer.summary ? [SUMMARY_HEADING[taskLanguage(task)], "", answer.summary, ""] : []),
    "## Verdict",
    "",
    answer.verdict,
    "",
    "## Key evidence",
    "",
    ...evidence,
    "",
    "## Proposed for the decision gate",
    "",
    `- **Appetite:** ${oneLine(proposed.appetite)}`,
    `- **MVP:** ${oneLine(proposed.mvp)}`,
    `- **Keep metric:** ${oneLine(proposed.keepMetric)}`,
    `- **Kill date:** ${proposed.killDate}`,
    `- **Scale condition:** ${oneLine(proposed.scaleCondition)}`,
    ...(answer.reportMarkdown === "" ? [] : ["", "## Report", "", demoteHeadings(answer.reportMarkdown)]),
    "",
  ].join("\n");
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** Keeps the run's own headings below this file's sections. */
function demoteHeadings(markdown: string): string {
  return markdown.replace(/^(#{1,4}) /gm, (_, hashes: string) => `${"#".repeat(Math.min(hashes.length + 2, 6))} `);
}
