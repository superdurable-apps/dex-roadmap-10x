// The texts the engine writes for people in an item's language, both languages
// side by side, and how that language is chosen. Callers pass plain(), already
// clipped values; the Slack link of the item comes in as `link`.
import type { ItemState } from "./roadmap-types.ts";
import type { RoadmapLanguage, RoadmapSettings } from "./settings.ts";

/**
 * The language of a piece of text: zh when it holds any Chinese character,
 * en when it holds Latin letters and no Chinese, undefined when there is
 * nothing to judge (empty, digits or symbols only).
 */
export function detectLanguage(text: string): RoadmapLanguage | undefined {
  if (/\p{Script=Han}/u.test(text)) {
    return "zh";
  }
  return /\p{Script=Latin}/u.test(text) ? "en" : undefined;
}

/**
 * The language of everything the engine writes for one item: the language
 * stored at Intake, else (an item started before it was stored) the language
 * of its title, else ROADMAP_LANGUAGE.
 */
export function itemLanguage(state: Pick<ItemState, "title" | "language">, settings: Pick<RoadmapSettings, "language">): RoadmapLanguage {
  return state.language ?? detectLanguage(state.title) ?? settings.language;
}

export interface Texts {
  /** Gate: the label above the research summary. */
  readonly summaryLabel: string;
  /** Brief proposal. */
  readonly proposalHeading: (version: number) => string;
  readonly changesLabel: string;
  readonly confirmFieldsLabel: string;
  readonly fullText: (url: string, label: string) => string;
  readonly draftLabel: string;
  readonly anotherProposalComing: string;
  readonly howToAnswer: string;
  /** Reply to `brief`. */
  readonly noBrief: (link: string) => string;
  readonly currentFieldsLabel: string;
  readonly proposalWaiting: (version: number) => string;
  readonly proposalRunning: (version: number) => string;
  /** Notes acknowledgements. */
  readonly notesQueued: string;
  readonly notesReceived: (version: number) => string;
  /** confirm with nothing to adopt. */
  readonly confirmWhileRunning: string;
  readonly nothingToConfirm: string;
  /** confirm adopted a proposal: the field lines written and the ones refused. */
  readonly adopted: (version: number, lines: readonly string[], refused: readonly string[]) => string;
  /** The brief worker's result. */
  readonly saved: (version: number, url: string) => string;
  readonly proposeFailed: (version: number, detail: string) => string;
  readonly publishFailed: (version: number, detail: string) => string;
}

export const TEXTS: Readonly<Record<RoadmapLanguage, Texts>> = {
  en: {
    summaryLabel: "*Summary:*",
    proposalHeading: (version) => `*Brief v${version} proposal*`,
    changesLabel: "*Changes:*",
    confirmFieldsLabel: "*Fields `confirm` will update:*",
    fullText: (url, label) => `Full text: <${url}|${label}>`,
    draftLabel: "draft",
    anotherProposalComing: "More notes came in meanwhile, so the next proposal is on its way. Wait for it before you confirm.",
    howToAnswer: "Reply `confirm` to adopt it, or send more `notes: …` to add or correct; the next version builds on this one.",
    noBrief: (link) => `${link} has no brief yet. Send \`notes:\` here with the discussion and the first proposal follows.`,
    currentFieldsLabel: "*Current fields:*",
    proposalWaiting: (version) => `The v${version} proposal waits for \`confirm\`.`,
    proposalRunning: (version) => `The v${version} proposal is being written.`,
    notesQueued: "Got the notes. When the proposal being written is done, another one follows with these notes in it.",
    notesReceived: (version) => `Got the notes. Writing the brief v${version} proposal; it usually takes 1 to 3 minutes.`,
    confirmWhileRunning: "A new proposal is still being written. Wait for it before you confirm.",
    nothingToConfirm: "There is no brief proposal to confirm. Send `notes:` here with the discussion first.",
    adopted: (version, lines, refused) => {
      const fieldsLine = lines.length > 0 ? `Fields updated: ${lines.map((line) => `\`${line}\``).join(", ")}.` : "No field changed.";
      const refusedLine = refused.length > 0 ? ` Not written: ${refused.join("; ")}.` : "";
      return `Adopted brief v${version}. ${fieldsLine}${refusedLine} Saving it to GitHub.`;
    },
    saved: (version, url) => `Brief v${version} is saved to GitHub: <${url}|briefs>`,
    proposeFailed: (version, detail) => `Brief v${version} could not be written (${detail}). Send \`notes:\` again to retry.`,
    publishFailed: (version, detail) => `Brief v${version} is adopted, but saving it to GitHub failed (${detail}). Reply \`brief\` to see it.`,
  },
  zh: {
    summaryLabel: "*摘要：*",
    proposalHeading: (version) => `*Brief v${version} 提案*`,
    changesLabel: "*改动：*",
    confirmFieldsLabel: "*confirm 后会更新的字段：*",
    fullText: (url, label) => `全文：<${url}|${label}>`,
    draftLabel: "草稿",
    anotherProposalComing: "期间又收到了新的 notes，下一版提案马上会来；等它出来再 confirm。",
    howToAnswer: "回复 `confirm` 采用；或者再发 `notes: …` 补充、纠正，会在这一版的基础上改。",
    noBrief: (link) => `${link} 还没有 brief。在这里发 \`notes:\` 加上讨论内容，就会生成第一版提案。`,
    currentFieldsLabel: "*当前字段：*",
    proposalWaiting: (version) => `v${version} 提案在等 \`confirm\`。`,
    proposalRunning: (version) => `v${version} 提案正在生成。`,
    notesQueued: "收到 notes。正在生成的提案完成后，会再出一版把这段也加进去。",
    notesReceived: (version) => `收到 notes，正在写 brief v${version} 的提案，通常 1 到 3 分钟。`,
    confirmWhileRunning: "新一版提案还在生成，等它出来再 confirm。",
    nothingToConfirm: "现在没有待确认的 brief 提案。先在这里发 `notes:` 加上讨论内容。",
    adopted: (version, lines, refused) => {
      const fieldsLine = lines.length > 0 ? `字段已更新：${lines.map((line) => `\`${line}\``).join("，")}。` : "字段没有变化。";
      const refusedLine = refused.length > 0 ? ` 未写入：${refused.join("；")}。` : "";
      return `已采用 brief v${version}。${fieldsLine}${refusedLine} 正在存到 GitHub。`;
    },
    saved: (version, url) => `Brief v${version} 已存到 GitHub：<${url}|briefs>`,
    proposeFailed: (version, detail) => `Brief v${version} 没有写出来（${detail}）。再发一次 \`notes:\` 会重试。`,
    publishFailed: (version, detail) => `Brief v${version} 已采用，但存到 GitHub 失败（${detail}）。回复 \`brief\` 可以看内容。`,
  },
};
