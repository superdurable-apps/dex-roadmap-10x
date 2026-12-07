import type { AgentSessionFlow } from "@superdurable/dex-agents";
import { createBuiltinAgentSessionFlow, functionTool, type BuiltinLoopAgentRunner, type ModelClient } from "@superdurable/dex-agents/builtin-loop";
import { ConnectorToolSource, connectorTool } from "@superdurable/dex-agents/connectors";
import { SearchStoriesInputSchema, type Connection as HackerNewsConnection } from "@superdurable/connector-hackernews";
import hackerNewsManifest from "@superdurable/connector-hackernews/dex-connector.json" with { type: "json" };
import { SearchPostsInputSchema, type Connection as RedditConnection } from "@superdurable/connector-reddit";
import redditManifest from "@superdurable/connector-reddit/dex-connector.json" with { type: "json" };
import { ReadFeedInputSchema, ReadPageInputSchema, type Connection as WebFeedConnection } from "@superdurable/connector-web-feed";
import webFeedManifest from "@superdurable/connector-web-feed/dex-connector.json" with { type: "json" };

import type { DexClientHolder } from "./dex-client-holder.ts";
import { REASONING_EFFORT } from "./model.ts";
import type { RoadmapItemFlow } from "./roadmap-item-flow.ts";

/**
 * The quick scan's session Flow type and Action permission. They are also
 * flow-definitions/roadmap-quick-scan-agent.json, which
 * `npx --no-install dex-agents-session-graph --flow-type RoadmapQuickScanAgentFlow --permission roadmap.operate`
 * writes: change both together, and never rename a Flow type with open runs.
 */
export const QUICK_SCAN_FLOW_TYPE = "RoadmapQuickScanAgentFlow";
export const ROADMAP_PERMISSION = "roadmap.operate";

/** The session of one item's quick scan. */
export function quickScanSessionId(itemFlowId: string): string {
  return `${itemFlowId}-scan`;
}

export function itemFlowIdOfScan(sessionId: string): string {
  return sessionId.replace(/-scan$/, "");
}

const INSTRUCTIONS = `You run the quick scan of a roadmap bet for a software team. The first message is the idea: its GitHub issue title and body.

In a few minutes, find:
1. Demand signals: Hacker News stories and comments, Reddit posts, GitHub issues in relevant open-source repositories
   that ask for this. Note the numbers that show demand (points, comments, reactions) and the dates.
2. Obvious competitors: products or projects that already ship this, with a link to their own page.
Use the tools: search_hacker_news, search_reddit, and read_page and read_feed for public web pages, such as a
competitor's site, docs or pricing, or a public GitHub repository's issues page. Six to twelve tool calls are enough; stop when the picture is clear.

Then call submit_scan exactly once with:
- summary: at most 12 short lines of Slack text: demand (strong / some / weak, with the two best signals and their
  numbers), competitors (name, one line, link), and one line on what deep research should check.
- sources: the URLs you cited.
Never invent numbers, quotes, dates or products; cite only what a tool returned. Write plainly, without hype.`;

/** The quick scan's connections, read-only. */
export interface QuickScanConnections {
  readonly hackerNews: HackerNewsConnection;
  /** Absent while the Reddit connection is not set up. */
  readonly reddit?: RedditConnection;
  readonly webFeed: WebFeedConnection;
}

/** Builds the quick-scan session Flow: Dex runs the loop, each model call and tool call is its own Step. */
export function createQuickScanAgent(
  model: ModelClient,
  clients: DexClientHolder,
  itemFlow: () => RoadmapItemFlow,
  connections: QuickScanConnections,
): AgentSessionFlow<BuiltinLoopAgentRunner> {
  const submitScan = functionTool<{ readonly summary: string; readonly sources?: readonly string[] }>({
    name: "submit_scan",
    description: "Submit the quick scan: the Slack summary and the URLs it cites. Call it once.",
    parameters: {
      type: "object",
      required: ["summary", "sources"],
      properties: {
        summary: { type: "string", maxLength: 3_000 },
        sources: { type: "array", items: { type: "string" } },
      },
    },
    effect: "idempotent_write",
    requiresApproval: false,
    execute: async (scan, context) => {
      const sources = (scan.sources ?? []).slice(0, 12);
      const summary = `${scan.summary.trim()}${sources.length > 0 ? `\nSources: ${sources.map((url) => `<${url}>`).join(" ")}` : ""}`;
      const result = await clients.get().invokeRPC(itemFlow().submitQuickScan, itemFlowIdOfScan(context.flowId), { summary });
      return result.accepted ? "Scan accepted; it goes to the item's Slack thread." : `Scan refused: ${result.reason}`;
    },
  });
  const { hackerNews, reddit, webFeed } = connections;
  return createBuiltinAgentSessionFlow(
    {
      name: "roadmap-quick-scan",
      instructions: INSTRUCTIONS,
      model,
      modelSettings: { reasoningEffort: REASONING_EFFORT },
      tools: [submitScan],
      // Read-only connector operations: the scan reads public signals and writes nothing but its own report.
      // The github connector (0.3.0) marks no operation agent-exposed, so connectorTool refuses its
      // listIssues; public GitHub pages are read with read_page until it does.
      toolSources: [
        new ConnectorToolSource([
          connectorTool(hackerNews.operations.searchStories(), hackerNews.reference, { name: "search_hacker_news", manifest: hackerNewsManifest as never, inputValidator: SearchStoriesInputSchema as never }),
          ...(reddit === undefined ? [] : [connectorTool(reddit.operations.searchPosts(), reddit.reference, { name: "search_reddit", manifest: redditManifest as never, inputValidator: SearchPostsInputSchema as never })]),
          connectorTool(webFeed.operations.readPage(), webFeed.reference, { name: "read_page", manifest: webFeedManifest as never, inputValidator: ReadPageInputSchema as never }),
          connectorTool(webFeed.operations.readFeed(), webFeed.reference, { name: "read_feed", manifest: webFeedManifest as never, inputValidator: ReadFeedInputSchema as never }),
        ]),
      ],
      maxModelCallsPerTurn: 16,
    },
    QUICK_SCAN_FLOW_TYPE,
  );
}

/** The scan's first message: the idea as the issue states it. */
export function scanBrief(title: string, body: string, issueUrl: string): string {
  return [`Idea: ${title}`, `Issue: ${issueUrl}`, "", body.slice(0, 6_000)].join("\n");
}
