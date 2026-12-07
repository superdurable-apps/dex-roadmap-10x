import { readFileSync, statSync } from "node:fs";

/** Looks up one setting by name; undefined when it is not configured. */
export type SettingLookup = (name: string) => string | undefined;

/** A language the engine and the research worker write in. */
export type RoadmapLanguage = "en" | "zh";

export const LANGUAGES: readonly RoadmapLanguage[] = ["en", "zh"];

/** The application settings of the engine, from the Project's Configuration (dex-app.yaml declares each). */
export interface RoadmapSettings {
  /** The #roadmap channel: every gate, thread and digest goes there. Required. */
  readonly slackChannelId: string;
  /** Slack user IDs whose clicks and thread edits count; everyone else is ignored. */
  readonly deciders: readonly string[];
  /** The repository whose issues labelled `bet` are the roadmap items, as owner/name. */
  readonly repository: { readonly owner: string; readonly name: string };
  /** Whether the Flows write the GitHub Projects board and the digest compares it (needs the roadmap-github-projects connection). */
  readonly projectSyncEnabled: boolean;
  /** The board: the organization login and the project number. */
  readonly project: { readonly owner: string; readonly number: number };
  /** The fallback language: for an item whose idea's title has no letters to judge, and for texts tied to no item. English by default. */
  readonly language: RoadmapLanguage;
}

export const SETTING_NAMES = {
  channel: "ROADMAP_SLACK_CHANNEL_ID",
  deciders: "ROADMAP_DECIDERS",
  repository: "ROADMAP_REPOSITORY",
  projectSync: "PROJECT_SYNC_ENABLED",
  projectOwner: "ROADMAP_PROJECT_OWNER",
  projectNumber: "ROADMAP_PROJECT_NUMBER",
  language: "ROADMAP_LANGUAGE",
} as const;

/**
 * Reads and checks the settings. A missing channel throws a message a person
 * can act on, so a Worker never starts without somewhere to post.
 */
export function readSettings(lookup: SettingLookup): RoadmapSettings {
  const slackChannelId = (lookup(SETTING_NAMES.channel) ?? "").trim();
  if (!/^[CG][A-Z0-9]{6,}$/.test(slackChannelId)) {
    throw new Error(`${SETTING_NAMES.channel} must be the Slack channel ID of #roadmap, such as C0123456789; it is ${slackChannelId ? `"${slackChannelId}"` : "not set"}`);
  }
  const deciderText = lookup(SETTING_NAMES.deciders);
  const deciders = (deciderText ?? "").split(/[\s,]+/).filter((id) => id !== "");
  if (deciders.length === 0 || deciders.some((id) => !/^[UW][A-Z0-9]{6,}$/.test(id))) {
    throw new Error(`${SETTING_NAMES.deciders} must list the Slack user IDs of the people who decide, separated by commas, such as U0123456789,U0987654321`);
  }
  const repositoryText = (lookup(SETTING_NAMES.repository) ?? "").trim();
  const [owner, name, ...rest] = repositoryText.split("/");
  if (!owner || !name || rest.length > 0) {
    throw new Error(`${SETTING_NAMES.repository} must be owner/name, such as your-org/roadmap`);
  }
  const projectNumber = Number(lookup(SETTING_NAMES.projectNumber) ?? "1");
  if (!Number.isInteger(projectNumber) || projectNumber < 1) {
    throw new Error(`${SETTING_NAMES.projectNumber} must be a positive whole number`);
  }
  const languageText = (lookup(SETTING_NAMES.language) ?? "").trim() || "en";
  if (!(LANGUAGES as readonly string[]).includes(languageText)) {
    throw new Error(`${SETTING_NAMES.language} must be en (English, the default) or zh (Chinese); it is "${languageText}"`);
  }
  return {
    slackChannelId,
    deciders,
    repository: { owner, name },
    projectSyncEnabled: /^(1|true|yes|on)$/i.test((lookup(SETTING_NAMES.projectSync) ?? "").trim()),
    project: { owner: (lookup(SETTING_NAMES.projectOwner) ?? "").trim() || owner, number: projectNumber },
    language: languageText as RoadmapLanguage,
  };
}

/**
 * Reads the settings of a local run from a mode-0600 env file, for a Worker
 * that runs against a local Dex Web connections file, whose Project
 * Configuration holds no application settings. The values stay in memory;
 * they never enter process.env, a Flow or a log.
 */
export function localSettingsFile(path: string): SettingLookup {
  const status = statSync(path);
  if (!status.isFile() || (status.mode & 0o077) !== 0) {
    throw new Error("the local settings file must be a regular file of mode 0600");
  }
  const values = new Map<string, string>();
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const match = /^\s*([A-Z][A-Z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (match !== null) {
      values.set(match[1]!, match[2]!.replace(/^"(.*)"$/, "$1"));
    }
  }
  return (name) => values.get(name) || undefined;
}
