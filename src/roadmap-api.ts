import type { Client } from "@superdurable/dex";

import type { Route } from "./http.ts";
import { SCHEDULE_FLOW_ID, type RoadmapScheduleFlow } from "./roadmap-schedule-flow.ts";

/**
 * The API of openapi/openapi.yaml. It has no sign-in, so it shows only the
 * schedule's health, never an item's content: the roadmap is private, and Dex
 * Web is where people read items and their history.
 */
export function roadmapRoutes(client: Client, scheduleFlow: RoadmapScheduleFlow): Route[] {
  return [
    {
      method: "GET",
      path: "/api/status",
      handle: async () => {
        const schedule = await client.invokeRPC(scheduleFlow.getScheduleStatus, SCHEDULE_FLOW_ID);
        return { status: 200, body: { schedule } };
      },
    },
    {
      method: "POST",
      path: "/api/poll",
      handle: async () => {
        await client.invokeRPC(scheduleFlow.requestPoll, SCHEDULE_FLOW_ID, "api");
        return { status: 202, body: { queued: true } };
      },
    },
  ];
}
