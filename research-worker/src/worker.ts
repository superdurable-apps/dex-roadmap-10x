// The research worker's Dex side: the engine's own Flows with the real
// ResearchRunner, and one pull Worker on the roadmap-research task queue.
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { GeneratedMock as GitHubMock } from "@superdurable/connector-github/mock";
import { GeneratedMock as HackerNewsMock } from "@superdurable/connector-hackernews/hackernewsmock";
import { GeneratedMock as RedditMock } from "@superdurable/connector-reddit/mock";
import { GeneratedMock as SlackMock } from "@superdurable/connector-slack/mock";
import { GeneratedMock as WebFeedMock } from "@superdurable/connector-web-feed/mock";
import { ConfigurationSchema, LoadedProject } from "@superdurable/connectors-sdk/projectconfig";
import { ApiKeyCredential, Client, Registry, Worker, openBlobCache } from "@superdurable/dex";

import { HACKER_NEWS_CONNECTION, REDDIT_CONNECTION, WEB_FEED_CONNECTION, loadApplication } from "../../src/application.ts";
import type { BriefRunner } from "../../src/brief-contract.ts";
import { RESEARCH_TASK_QUEUE, type ResearchRunner } from "../../src/research-contract.ts";
import { GITHUB_CONNECTION, SLACK_CONNECTION } from "../../src/roadmap-item-flow.ts";
import type { Application } from "../../src/runtime.ts";
import type { RoadmapSettings } from "../../src/settings.ts";

import type { DexSettings } from "./config.ts";

/** The running research worker. */
export interface ResearchWorker {
  readonly worker: Worker;
  readonly client: Client;
  close(): Promise<void>;
}

const BLOB_CACHE_BYTES = 64 * 1024 * 1024;

/**
 * Builds the same Flows as src/application.ts with runner as the research
 * runner and starts a Worker that pulls only roadmap-research: on that queue
 * it runs only RoadmapResearchFlow's Steps. Its Client delivers the result to
 * the item's submitResearchResult RPC.
 */
export async function startResearchWorker(dex: DexSettings, runner: ResearchRunner, repository: string, briefRunner?: BriefRunner): Promise<ResearchWorker> {
  checkOneDexSdk();
  const application = await researchApplication(runner, repository, briefRunner);
  const registry = new Registry([...application.flows]);
  const cache = openBlobCache({ directory: dex.blobCacheDir ?? join(tmpdir(), "roadmap-research-blobs"), maxBytes: BLOB_CACHE_BYTES });
  const credential = dex.apiKey ? new ApiKeyCredential({ tokenUrl: dex.apiKey.tokenUrl, serverId: dex.apiKey.serverId, apiKey: dex.apiKey.key }) : undefined;
  const connection = { serverAddress: dex.serverAddress, credential, ...(dex.tls ? { flowServiceTls: {} } : {}) };
  const client = new Client(registry, cache, connection);
  application.bindClient?.(client);
  const worker = new Worker(registry, cache, {
    ...connection,
    pull: {
      taskQueue: RESEARCH_TASK_QUEUE,
      maxConcurrentTasks: dex.maxConcurrentTasks,
      // A research run may take minutes; a stop lets it finish its heartbeat or be reported unknown.
      stopDrainTimeoutMs: 30_000,
      stopOnPermanentStreamRejection: true,
    },
  });
  await worker.start();
  return {
    worker,
    client,
    async close() {
      try {
        await worker.close();
      } finally {
        try {
          await client.close();
        } finally {
          cache.close();
        }
      }
    },
  };
}

/**
 * The engine's application with runner as its research runner. Only
 * RoadmapResearchFlow runs here, and its Steps read no settings and call no
 * connection, so it loads in "test" mode (no Project configuration, no model
 * key) with the connectors' mocks standing in for Slack and GitHub.
 */
export async function researchApplication(runner: ResearchRunner, repository: string, briefRunner?: BriefRunner): Promise<Application> {
  const [owner, name] = repository.split("/");
  const settings: RoadmapSettings = { slackChannelId: "", deciders: [], repository: { owner, name }, projectSyncEnabled: false, project: { owner, number: 1 }, language: "en" };
  return loadApplication({
    mode: "test",
    project: emptyProject(),
    settings,
    researchRunner: runner,
    ...(briefRunner ? { briefRunner } : {}),
    connections: {
      slack: new SlackMock(SLACK_CONNECTION).connection(),
      github: new GitHubMock(GITHUB_CONNECTION).connection(),
      githubProjects: new GitHubMock("roadmap-github-projects").connection(),
      hackerNews: new HackerNewsMock(HACKER_NEWS_CONNECTION).connection(),
      reddit: new RedditMock(REDDIT_CONNECTION).connection(),
      webFeed: new WebFeedMock(WEB_FEED_CONNECTION).connection(),
    },
  });
}

/** A Project configuration with no connections: the mocks above stand in for every one. */
function emptyProject(): LoadedProject {
  return new LoadedProject(
    ConfigurationSchema.parse({
      schemaVersion: "connectors.dex.dev/project-configuration/v1alpha3",
      scope: { projectId: "roadmap-research-worker", kind: "preview" },
      revision: 1,
      connections: [],
      triggerBindings: [],
      operationConfigurations: [],
    }),
    undefined,
    undefined,
    undefined,
    undefined,
  );
}

/**
 * The worker and the engine's Flows must share one @superdurable/dex: with a
 * second copy, checks such as `instanceof FlowNotActiveOrNotFoundError` in the
 * item's result sink would never match. research-worker/ therefore has no
 * node_modules of its own and resolves the root's.
 */
function checkOneDexSdk(): void {
  const second = fileURLToPath(new URL("../node_modules/@superdurable/dex", import.meta.url));
  if (existsSync(second)) {
    throw new Error(`research-worker has its own @superdurable/dex (${second}): delete research-worker/node_modules and run npm ci in the repository root`);
  }
}
