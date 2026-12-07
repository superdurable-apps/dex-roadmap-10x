// Where one research task's report lands in the repository: the file
// research/<slug>.md on the branch research/item-<issue>-r<round>.
import type { ResearchTask } from "../../src/research-contract.ts";

const MAX_TITLE_SLUG = 48;

/**
 * The report's file name without .md: the issue number, then the title in
 * lowercase ASCII words joined by hyphens, cut at a word within 48 characters.
 * A title with no ASCII words (a Chinese title, say) gives item-<issue>. A
 * second round gets -r<round>, so merging it never collides with the first.
 */
export function reportSlug(task: Pick<ResearchTask, "issueNumber" | "title" | "round">): string {
  const words = task.title
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word !== "");
  let title = "";
  for (const word of words) {
    const next = title === "" ? word : `${title}-${word}`;
    if (next.length > MAX_TITLE_SLUG) {
      break;
    }
    title = next;
  }
  if (title === "" && words.length > 0) {
    title = words[0].slice(0, MAX_TITLE_SLUG);
  }
  const base = title === "" ? `item-${task.issueNumber}` : `${task.issueNumber}-${title}`;
  return task.round > 1 ? `${base}-r${task.round}` : base;
}

/** The branch of one research task: research/item-<issue>-r<round>. */
export function reportBranch(task: Pick<ResearchTask, "issueNumber" | "round">): string {
  return `research/item-${task.issueNumber}-r${task.round}`;
}

/** The report's path in the repository. */
export function reportPath(task: Pick<ResearchTask, "issueNumber" | "title" | "round">): string {
  return `research/${reportSlug(task)}.md`;
}

/** The report file's GitHub page on its branch, the reportUrl of the minimal worker. */
export function blobUrl(repository: string, branch: string, path: string): string {
  return `https://github.com/${repository}/blob/${branch.split("/").map(encodeURIComponent).join("/")}/${path}`;
}
