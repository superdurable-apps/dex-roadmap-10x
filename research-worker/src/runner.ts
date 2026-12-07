// The research worker's ResearchRunner: one bounded claude -p run, then a PR
// adding research/<slug>.md. One attempt: any failure throws, and the Flow
// reports the outcome as unknown.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ResearchReport, ResearchRunner, ResearchTask } from "../../src/research-contract.ts";

import { RESEARCH_TOOLS, claudeArgs, parseAnswer, runProcess } from "./claude.ts";
import type { ResearchSettings } from "./config.ts";
import { blobUrl, reportBranch, reportPath } from "./naming.ts";
import { answerSchema, buildPrompt, taskLanguage } from "./prompt.ts";
import type { PrOpener } from "./publish.ts";
import { renderReport } from "./report.ts";

/** Secrets of the worker that the claude process never needs. */
const WITHHELD_FROM_CLAUDE = ["DEX_API_KEY", "GH_TOKEN", "GITHUB_TOKEN"];

export class ClaudeResearchRunner implements ResearchRunner {
  private readonly settings: ResearchSettings;
  private readonly opener: PrOpener;
  private readonly today: () => string;

  public constructor(settings: ResearchSettings, opener: PrOpener, today: () => string = () => new Date().toISOString().slice(0, 10)) {
    this.settings = settings;
    this.opener = opener;
    this.today = today;
  }

  public async run(task: ResearchTask, heartbeat: (progress: string) => Promise<void>, signal: AbortSignal): Promise<ResearchReport> {
    const today = this.today();
    await heartbeat(`researching issue #${task.issueNumber}, round ${task.round}`);
    // An empty working directory: no CLAUDE.md or project files reach the session.
    const cwd = mkdtempSync(join(tmpdir(), "roadmap-research-"));
    let stdout: string;
    try {
      const env = { ...process.env };
      for (const name of WITHHELD_FROM_CLAUDE) {
        delete env[name];
      }
      stdout = await runProcess(
        this.settings.claudeBin,
        claudeArgs(this.settings, { schema: answerSchema(taskLanguage(task)), tools: RESEARCH_TOOLS }),
        buildPrompt(task, { maxSearches: this.settings.maxSearches, today }),
        { cwd, env, timeoutMs: this.settings.timeoutMs, heartbeatMs: this.settings.heartbeatMs, heartbeat, signal },
      );
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
    const { answer, stats } = parseAnswer(stdout);
    console.log(JSON.stringify({ msg: "research answered", issue: task.issueNumber, round: task.round, turns: stats.turns, costUsd: stats.costUsd }));
    await heartbeat("opening the research pull request");
    const branch = reportBranch(task);
    const path = reportPath(task);
    const { prUrl } = await this.opener.open({
      repository: this.settings.repository,
      baseBranch: this.settings.baseBranch,
      branch,
      path,
      content: renderReport(task, answer, stats, today),
      commitMessage: `Research for #${task.issueNumber}: ${task.title} (round ${task.round})`,
      prTitle: `Research: ${task.title} (#${task.issueNumber}, round ${task.round})`,
      prBody: [`Research for ${task.issueUrl}, round ${task.round}.`, "", "## Verdict", "", answer.verdict, "", `Refs #${task.issueNumber}`].join("\n"),
    });
    return {
      reportUrl: blobUrl(this.settings.repository, branch, path),
      prUrl,
      verdict: answer.verdict,
      proposed: answer.proposed,
      ...(answer.summary ? { summary: answer.summary } : {}),
    };
  }
}
