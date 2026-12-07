import type { IncomingMessage, ServerResponse } from "node:http";

import { FlowNotActiveOrNotFoundError, RpcLockConflictError, type Client } from "@superdurable/dex";
import {
  newConsoleTriggerLogger,
  newDexRPCTriggerTarget,
  newTriggerContext,
  triggerRPCRequestId,
  type TriggerContext,
  type TriggerEvent,
  type TriggerFilter,
  type TriggerTarget,
} from "@superdurable/connectors-sdk";
import { decodeTriggerConfiguration, type LoadedProject } from "@superdurable/connectors-sdk/projectconfig";
import {
  ButtonClickedTriggerConfigurationSchema,
  ButtonClickedTriggerDefinition,
  ChannelThreadCreatedTriggerConfigurationSchema,
  ChannelThreadCreatedTriggerDefinition,
  ThreadReplyCreatedTriggerConfigurationSchema,
  ThreadReplyCreatedTriggerDefinition,
  newProjectMessageTriggerRunner,
  relayedTriggerPath,
  type ButtonClickEvent,
  type MessageEvent,
} from "@superdurable/connector-slack";

import { ITEM_ACTION_IDS, SLACK_BUTTON_BINDING, SLACK_CONNECTION, SLACK_IDEA_BINDING, SLACK_REPLY_BINDING, type ClickInput, type ReplyInput, type RoadmapItemFlow } from "./roadmap-item-flow.ts";
import { SCHEDULE_FLOW_ID, parseIdea, type IdeaInput, type RoadmapScheduleFlow } from "./roadmap-schedule-flow.ts";
import { itemFlowId, parseButtonValue } from "./roadmap-types.ts";

/** How often a reply retries a lock the item holds for a moment before the durable inbox redelivers it. */
const REPLY_LOCK_ATTEMPTS = 40;

/** The channel each binding listens in, from the Project's Configuration. */
export function readBindingChannels(project: LoadedProject): { readonly buttons: string; readonly replies: string; readonly ideas: string } {
  const key = (triggerName: string, bindingName: string) => ({ connectorId: "slack", connectionName: SLACK_CONNECTION, triggerName, bindingName });
  const buttons = decodeTriggerConfiguration(project.configuration, key(ButtonClickedTriggerDefinition.trigger.triggerName, SLACK_BUTTON_BINDING), ButtonClickedTriggerConfigurationSchema);
  const replies = decodeTriggerConfiguration(project.configuration, key(ThreadReplyCreatedTriggerDefinition.trigger.triggerName, SLACK_REPLY_BINDING), ThreadReplyCreatedTriggerConfigurationSchema);
  const ideas = decodeTriggerConfiguration(project.configuration, key(ChannelThreadCreatedTriggerDefinition.trigger.triggerName, SLACK_IDEA_BINDING), ChannelThreadCreatedTriggerConfigurationSchema);
  return { buttons: buttons.channelId, replies: replies.channelId, ideas: ideas.channelId };
}

/** Admits a person's top-level `idea:` message in the roadmap channel. Who may add ideas is checked by the schedule (ROADMAP_DECIDERS). */
export function newIdeaFilter(channelId: string): TriggerFilter<MessageEvent> {
  return (event) => {
    const message = event.payload;
    const topLevel = message.threadTimestamp === "" || message.threadTimestamp === message.timestamp;
    return event.id !== "" && message.channelId === channelId && topLevel && message.userId !== "" && parseIdea(message.text) !== undefined;
  };
}

export function toIdeaInput(event: TriggerEvent<MessageEvent>): IdeaInput {
  return { eventId: event.id, userId: event.payload.userId, threadTs: event.payload.timestamp, text: event.payload.text };
}

/**
 * Admits a click on one of the engine's buttons in the roadmap channel. Who
 * may decide is checked by the item's Flow (ROADMAP_DECIDERS), the trusted
 * side, so a click from anyone else reaches it and is refused there.
 */
export function newClickFilter(channelId: string): TriggerFilter<ButtonClickEvent> {
  return (event) => {
    const click = event.payload;
    return event.id !== "" && click.channelId === channelId && click.userId !== "" && ITEM_ACTION_IDS.includes(click.actionId) && parseButtonValue(click.value ?? "") !== undefined;
  };
}

/** The item a click belongs to: its button value carries the item's Flow ID. */
export function resolveClickFlow(event: TriggerEvent<ButtonClickEvent>): string {
  return parseButtonValue(event.payload.value ?? "")?.flowId ?? "";
}

export function toClickInput(event: TriggerEvent<ButtonClickEvent>): ClickInput {
  return { eventId: event.id, actionId: event.payload.actionId, userId: event.payload.userId, value: event.payload.value ?? "" };
}

/** Admits a person's reply inside a thread of the roadmap channel; the bot's own posts never arrive. */
export function newReplyFilter(channelId: string): TriggerFilter<MessageEvent> {
  return (event) => {
    const message = event.payload;
    const isReply = message.threadTimestamp !== "" && message.threadTimestamp !== message.timestamp;
    return event.id !== "" && message.channelId === channelId && isReply && message.userId !== "" && message.text.trim() !== "";
  };
}

/**
 * Delivers an admitted reply to the item that owns its thread. The schedule
 * knows which item posted each thread; a reply in any other thread is
 * conversation and is dropped. The request ID is the event's, so a redelivery
 * applies once.
 */
export function newReplyTarget(
  client: Client,
  scheduleFlow: RoadmapScheduleFlow,
  itemFlow: RoadmapItemFlow,
  channelId: string,
): TriggerTarget<MessageEvent> {
  const admit = newReplyFilter(channelId);
  return {
    handleTrigger: async (_context: TriggerContext, event: TriggerEvent<MessageEvent>) => {
      if (!admit(event)) {
        return;
      }
      const issueNumber = await client.invokeRPC(scheduleFlow.resolveThread, SCHEDULE_FLOW_ID, event.payload.threadTimestamp);
      if (!issueNumber) {
        return;
      }
      const input: ReplyInput = { eventId: event.id, userId: event.payload.userId, text: event.payload.text };
      const requestId = triggerRPCRequestId("receiveThreadReply", event.id);
      for (let attempt = 1; ; attempt++) {
        try {
          await client.invokeRPCWithOptions(itemFlow.receiveThreadReply, itemFlowId(issueNumber), input, { requestId });
          return;
        } catch (error) {
          // A closed item takes no more edits.
          if (error instanceof FlowNotActiveOrNotFoundError) {
            return;
          }
          // The item's outbox holds its lock while it posts; wait a moment rather than for the inbox's redelivery.
          if (!(error instanceof RpcLockConflictError) || attempt >= REPLY_LOCK_ATTEMPTS) {
            throw error;
          }
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
      }
    },
  };
}

/** The running Slack Triggers and the HTTP handler of the events a host relays. */
export interface SlackTriggers {
  readonly relayPath: string;
  serveRelay(request: IncomingMessage, response: ServerResponse): Promise<void>;
  stop(): Promise<void>;
}

/**
 * Runs both bindings on one runner, because Slack sends each event to only
 * one of an app's connections. Clicks reach only Socket Mode: the Slack
 * connection needs an app_token (the runner rejects button routes without
 * one), and the Slack app needs Interactivity on.
 */
export function startSlackTriggers(project: LoadedProject, client: Client, scheduleFlow: RoadmapScheduleFlow, itemFlow: RoadmapItemFlow): SlackTriggers {
  const channels = readBindingChannels(project);
  const logger = newConsoleTriggerLogger();
  const replies = [{ bindingName: SLACK_REPLY_BINDING, target: newReplyTarget(client, scheduleFlow, itemFlow, channels.replies) }];
  const ideas = [
    {
      bindingName: SLACK_IDEA_BINDING,
      target: newDexRPCTriggerTarget(client, scheduleFlow.fileIdea, newIdeaFilter(channels.ideas), () => SCHEDULE_FLOW_ID, toIdeaInput, { logger, rpcName: "fileIdea" }),
    },
  ];
  const buttons = [
    {
      bindingName: SLACK_BUTTON_BINDING,
      target: newDexRPCTriggerTarget(client, itemFlow.receiveClick, newClickFilter(channels.buttons), resolveClickFlow, toClickInput, { logger, rpcName: "receiveClick" }),
    },
  ];
  let runner = newProjectMessageTriggerRunner(project, SLACK_CONNECTION, { buttonClickedRoutes: buttons, threadReplyCreatedRoutes: replies, channelThreadCreatedRoutes: ideas });
  const abort = new AbortController();
  const fail = (error: unknown) => {
    if (!abort.signal.aborted) {
      console.error(JSON.stringify({ msg: "Slack Triggers stopped", error: String(error) }));
      process.exitCode = 1;
    }
  };
  const running = runner.run(newTriggerContext(abort.signal) as never).catch((error: unknown) => {
    if (abort.signal.aborted) {
      return;
    }
    // Clicks need Socket Mode. A relayed connection without an app_token still delivers thread replies, so
    // field edits keep working while the gate buttons wait for the app token.
    console.error(JSON.stringify({ msg: "Slack button clicks are off: the Slack connection needs an app_token (Socket Mode) and Interactivity", error: String(error) }));
    runner = newProjectMessageTriggerRunner(project, SLACK_CONNECTION, { threadReplyCreatedRoutes: replies, channelThreadCreatedRoutes: ideas });
    return runner.run(newTriggerContext(abort.signal) as never).catch(fail);
  });
  return {
    relayPath: relayedTriggerPath(SLACK_CONNECTION),
    serveRelay: (request, response) => runner.serveHTTP(request, response),
    stop: async () => {
      abort.abort();
      await running;
    },
  };
}
