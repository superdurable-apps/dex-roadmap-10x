// Puts the report on its own branch and opens the pull request, with the gh CLI.
import { execFile } from "node:child_process";

/** One report to publish. */
export interface ReportFile {
  readonly repository: string;
  readonly baseBranch: string;
  readonly branch: string;
  readonly path: string;
  readonly content: string;
  readonly commitMessage: string;
  readonly prTitle: string;
  readonly prBody: string;
}

/** Where the published report is. */
export interface Published {
  readonly prUrl: string;
}

/** Publishes a report; the tests pass a fake. */
export interface PrOpener {
  open(report: ReportFile): Promise<Published>;
}

/** Runs gh with args and optional stdin; resolves stdout, rejects with stderr. */
export type GhRun = (args: readonly string[], input?: string) => Promise<string>;

/** gh at bin, with GH_PROMPT_DISABLED so it never waits for a person. */
export function ghRunner(bin: string, env: NodeJS.ProcessEnv): GhRun {
  return (args, input) =>
    new Promise((resolve, reject) => {
      const child = execFile(bin, [...args], { env: { ...env, GH_PROMPT_DISABLED: "1", NO_COLOR: "1" }, timeout: 60_000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
        if (error) {
          reject(new GhError(`gh ${args.slice(0, 3).join(" ")}: ${(stderr || error.message).trim().slice(0, 500)}`));
        } else {
          resolve(stdout);
        }
      });
      child.stdin?.end(input ?? "");
    });
}

export class GhError extends Error {
  public override readonly name = "GhError";
}

/**
 * The real opener: branch from the base branch's head, write the file with
 * the contents API, then open the PR. Each part tolerates a run that already
 * did it (the branch, the file, an open PR on the branch), so a repeated
 * delivery of the same report ends at the same PR.
 */
export function ghPrOpener(gh: GhRun): PrOpener {
  return {
    async open(report) {
      const repo = report.repository;
      const baseSha = (await gh(["api", `repos/${repo}/git/ref/heads/${report.baseBranch}`, "--jq", ".object.sha"])).trim();
      try {
        await gh(["api", "-X", "POST", `repos/${repo}/git/refs`, "-f", `ref=refs/heads/${report.branch}`, "-f", `sha=${baseSha}`]);
      } catch (error) {
        if (!/Reference already exists/i.test(String(error))) {
          throw error;
        }
      }
      let existingSha: string | undefined;
      try {
        existingSha = (await gh(["api", `repos/${repo}/contents/${report.path}?ref=${encodeURIComponent(report.branch)}`, "--jq", ".sha"])).trim() || undefined;
      } catch (error) {
        if (!/Not Found|404/i.test(String(error))) {
          throw error;
        }
      }
      const body = {
        message: report.commitMessage,
        content: Buffer.from(report.content, "utf8").toString("base64"),
        branch: report.branch,
        ...(existingSha ? { sha: existingSha } : {}),
      };
      await gh(["api", "-X", "PUT", `repos/${repo}/contents/${report.path}`, "--input", "-"], JSON.stringify(body));
      const open = (await gh(["pr", "list", "--repo", repo, "--head", report.branch, "--state", "open", "--json", "url", "--jq", ".[0].url // empty"])).trim();
      if (open !== "") {
        return { prUrl: open };
      }
      const created = await gh(["pr", "create", "--repo", repo, "--base", report.baseBranch, "--head", report.branch, "--title", report.prTitle, "--body", report.prBody]);
      const prUrl = created.trim().split("\n").reverse().find((line) => /^https:\/\/github\.com\/.+\/pull\/\d+$/.test(line.trim()));
      if (prUrl === undefined) {
        throw new GhError(`gh pr create printed no pull request URL: ${created.slice(0, 300)}`);
      }
      return { prUrl: prUrl.trim() };
    },
  };
}
