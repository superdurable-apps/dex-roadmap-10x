import { loadFromEnvironment, type LoadedProject } from "@superdurable/connectors-sdk/projectconfig";
import { Connection as GitHubConnectionClass, ProjectsAuthMethodID, newProjectConnection as newGitHubConnection, type Connection as GitHubConnection } from "@superdurable/connector-github";
import { newProjectConnection as newHackerNewsConnection, type Connection as HackerNewsConnection } from "@superdurable/connector-hackernews";
import { newProjectConnection as newRedditConnection, type Connection as RedditConnection } from "@superdurable/connector-reddit";
import { newProjectConnection as newSlackConnection, type Connection as SlackConnection } from "@superdurable/connector-slack";
import { newProjectConnection as newWebFeedConnection, type Connection as WebFeedConnection } from "@superdurable/connector-web-feed";
import type { ModelClient } from "@superdurable/dex-agents/builtin-loop";

import { RoadmapBriefFlow, notTheBriefWorker, type BriefRunner } from "./brief-contract.ts";
import { DexClientHolder } from "./dex-client-holder.ts";
import { configuredModelClient, unconfiguredModel } from "./model.ts";
import { page } from "./page.ts";
import { createQuickScanAgent } from "./quick-scan-agent.ts";
import { RoadmapResearchFlow, notTheResearchWorker, type ResearchRunner } from "./research-contract.ts";
import { roadmapRoutes } from "./roadmap-api.ts";
import { GITHUB_CONNECTION, GITHUB_PROJECTS_CONNECTION, RoadmapItemFlow, SLACK_CONNECTION, itemBriefSink, itemResultSink } from "./roadmap-item-flow.ts";
import { DEFAULT_SCHEDULE, RoadmapScheduleFlow, SCHEDULE_FLOW_ID } from "./roadmap-schedule-flow.ts";
import type { Application, ApplicationMode } from "./runtime.ts";
import { localSettingsFile, readSettings, type RoadmapSettings, type SettingLookup } from "./settings.ts";
import { startSlackTriggers } from "./slack-triggers.ts";

/** The read-only connections of the quick scan. */
export const HACKER_NEWS_CONNECTION = "roadmap-hacker-news";
export const REDDIT_CONNECTION = "roadmap-reddit";
export const WEB_FEED_CONNECTION = "roadmap-web-feed";

/** What the application loads with: the mode, and in API tests what the test replaces. */
export interface ApplicationOptions {
  readonly mode: ApplicationMode;
  /** The quick scan's model instead of the configured one; API tests pass a ScriptedModelClient. */
  readonly model?: ModelClient;
  /** The Project configuration; API tests pass one with mock connections. */
  readonly project?: LoadedProject;
  /** The settings instead of the Project's Configuration. */
  readonly settings?: RoadmapSettings;
  /** The deep-research runner: the research worker's process passes the real one, API tests a fake. */
  readonly researchRunner?: ResearchRunner;
  /** The brief runner: the research worker's process passes the real one, API tests a fake. */
  readonly briefRunner?: BriefRunner;
  readonly connections?: Partial<{
    slack: SlackConnection;
    github: GitHubConnection;
    githubProjects: GitHubConnection;
    hackerNews: HackerNewsConnection;
    reddit: RedditConnection;
    webFeed: WebFeedConnection;
  }>;
}

/** Placeholder settings of a process that runs no Step or RPC (the web process): only the Worker reads the real ones. */
const WEB_SETTINGS: RoadmapSettings = {
  slackChannelId: "",
  deciders: [],
  repository: { owner: "your-org", name: "roadmap" },
  projectSyncEnabled: false,
  project: { owner: "your-org", number: 1 },
  language: "en",
};

/**
 * The Flows (schedule, item, quick-scan session, research), the API and the
 * page. Steps and RPCs run on the Worker, so only the Worker reads the
 * settings and the model key; only the web process runs the Slack Triggers.
 */
export async function loadApplication(options: ApplicationOptions): Promise<Application> {
  const project = options.project ?? (await loadFromEnvironment());
  const clients = new DexClientHolder();
  const lookup = options.mode === "worker" ? await applicationSettings(project) : undefined;
  const settings = options.settings ?? (lookup ? readSettings(lookup) : WEB_SETTINGS);
  const model = options.model ?? (lookup ? configuredModelClient(lookup) : unconfiguredModel);
  const connections = options.connections ?? {};
  const slack = connections.slack ?? newSlackConnection(project, SLACK_CONNECTION);
  const github = connections.github ?? newGitHubConnection(project, GITHUB_CONNECTION);
  const githubProjects = connections.githubProjects ?? projectsConnection(project, github, options.mode === "worker" && settings.projectSyncEnabled);
  let itemFlow: RoadmapItemFlow | undefined;
  let scheduleFlow: RoadmapScheduleFlow | undefined;
  const items = () => itemFlow!;
  const scanFlow = createQuickScanAgent(model, clients, items, {
    hackerNews: connections.hackerNews ?? newHackerNewsConnection(project, HACKER_NEWS_CONNECTION),
    reddit: connections.reddit ?? optionalRedditConnection(project),
    webFeed: connections.webFeed ?? newWebFeedConnection(project, WEB_FEED_CONNECTION),
  });
  const researchFlow = new RoadmapResearchFlow(clients, options.researchRunner ?? notTheResearchWorker, itemResultSink(items));
  const briefFlow = new RoadmapBriefFlow(clients, options.briefRunner ?? notTheBriefWorker, itemBriefSink(items));
  itemFlow = new RoadmapItemFlow({
    clients,
    settings,
    slack,
    github,
    githubProjects,
    scanFlow: () => scanFlow,
    researchFlow: () => researchFlow,
    briefFlow: () => briefFlow,
    scanEnabled: model !== unconfiguredModel,
    report: async (client, summary) => {
      await client.invokeRPCWithOptions(scheduleFlow!.recordItem, SCHEDULE_FLOW_ID, summary, { requestId: `report-${summary.issueNumber}-${summary.version}` });
    },
  });
  scheduleFlow = new RoadmapScheduleFlow({ clients, settings, slack, github, githubProjects, itemFlow: items });
  const schedule = scheduleFlow;
  return {
    flows: [schedule, itemFlow, scanFlow, researchFlow, briefFlow],
    routes: (client) => roadmapRoutes(client, schedule),
    page,
    bindClient: (client) => clients.set(client),
    startWebServices: async (client) => {
      // The one schedule starts with the application; a later start finds it running.
      await client.startFlow(schedule, SCHEDULE_FLOW_ID, DEFAULT_SCHEDULE, { requestId: `start-${SCHEDULE_FLOW_ID}`, ignoreAlreadyStarted: true });
      const triggers = startSlackTriggers(project, client, schedule, itemFlow!);
      return { rawRoutes: [{ path: triggers.relayPath, handle: triggers.serveRelay }], stop: triggers.stop };
    },
  };
}

/**
 * The settings of the Project's Configuration. A local run against a Dex Web
 * connections file has none; ROADMAP_LOCAL_SETTINGS then names a mode-0600
 * env file that holds them, and the process environment holds the others.
 */
async function applicationSettings(project: LoadedProject): Promise<SettingLookup> {
  const environment = await project.resolveApplicationEnvironment();
  if (environment.size > 0) {
    return (name) => environment.lookup(name);
  }
  const localFile = process.env.ROADMAP_LOCAL_SETTINGS;
  const fromFile = localFile ? localSettingsFile(localFile) : () => undefined;
  return (name) => fromFile(name) ?? process.env[name];
}

/**
 * The Reddit connection, or none while it is not set up: the released Reddit
 * connector reads its OAuth configuration when the connection is built, so an
 * unconfigured connection would stop the whole application. The quick scan
 * then searches without Reddit.
 */
function optionalRedditConnection(project: LoadedProject): RedditConnection | undefined {
  try {
    return newRedditConnection(project, REDDIT_CONNECTION);
  } catch (error) {
    console.error(JSON.stringify({ msg: "the quick scan runs without Reddit: its connection is not configured", error: String(error).slice(0, 300) }));
    return undefined;
  }
}

/**
 * The Roadmap project's connection (method github-oauth-projects). A Worker
 * that syncs the board needs it set up. While PROJECT_SYNC_ENABLED is false no
 * Step calls it, so a Project that has not set it up gets a stand-in under the
 * same name, bound to the repository connection's operations, and starts.
 */
function projectsConnection(project: LoadedProject, github: GitHubConnection, required: boolean): GitHubConnection {
  try {
    return newGitHubConnection(project, GITHUB_PROJECTS_CONNECTION);
  } catch (error) {
    if (required) {
      throw new Error(`PROJECT_SYNC_ENABLED is true, but the ${GITHUB_PROJECTS_CONNECTION} connection is not set up: authorize it with the ${ProjectsAuthMethodID} method (${String(error).slice(0, 200)})`);
    }
    return new GitHubConnectionClass({ provider: github.reference.provider, name: GITHUB_PROJECTS_CONNECTION }, github.operations);
  }
}
