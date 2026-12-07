// The contract between the engine and the worker for an item's brief: the
// requirements starting point the deciders steer with `notes:` and adopt with
// `confirm`. The item starts one RoadmapBriefFlow per proposal and one per
// publish on the task queue `roadmap-research`, which only the research worker
// on the research machine pulls. The worker hands the result back with the item's
// submitBriefResult RPC.
import {
  Attribute,
  ExecuteFailure,
  StepList,
  StepRef,
  goTo,
  gracefulComplete,
  jsonCodec,
  type AsyncContext,
  type Context,
  type Flow,
  type PersistenceSchema,
  type Step,
  type StepDecision,
  type StepOptions,
} from "@superdurable/dex";

import type { DexClientHolder } from "./dex-client-holder.ts";
import type { ProposedGate } from "./research-contract.ts";

/** One `notes:` reply: raw discussion, a memo or a chat log a decider pasted. */
export interface BriefNote {
  readonly at: string;
  /** The decider's Slack user ID. */
  readonly by: string;
  readonly text: string;
}

/** The gate fields a brief task sees; a missing one is not set. */
export interface BriefFields {
  readonly appetite?: string;
  readonly mvp?: string;
  readonly keepMetric?: string;
  readonly killDate?: string;
  readonly scaleCondition?: string;
  readonly horizon?: string;
  readonly health?: string;
  readonly buildRepository?: string;
}

/** What the worker gets for one brief task. */
export interface BriefTask {
  readonly itemFlowId: string;
  readonly issueNumber: number;
  readonly issueUrl: string;
  readonly title: string;
  /** The brief version this task proposes or publishes. */
  readonly version: number;
  readonly mode: "propose" | "publish";
  /** The issue body: the idea as filed. */
  readonly body: string;
  /** Every note so far, oldest first; the last newNotes of them arrived since the brief in force. */
  readonly notes: readonly BriefNote[];
  readonly newNotes: number;
  /** The brief in force (markdown), empty before the first one. */
  readonly currentBrief: string;
  /** The gate fields as they stand. */
  readonly fields: BriefFields;
  readonly verdict: string;
  /** The research report page, when there is one. */
  readonly researchUrl: string;
  /** Publish only: the adopted brief. */
  readonly markdown?: string;
  /** The item's language: the summary's language when the notes are mixed or unclear; a task without it means "en". */
  readonly language?: "en" | "zh";
}

/** A proposed brief: what the deciders confirm or correct. */
export interface BriefProposal {
  /** A few lines for the Slack thread, in the language of the brief's summary. */
  readonly summary: string;
  /** What changed against the brief in force, one line each, naming the note it came from. */
  readonly changes: readonly string[];
  /** Gate fields the brief sets; confirm writes them. */
  readonly proposed: Partial<ProposedGate>;
  /** The whole brief, markdown. */
  readonly markdown: string;
  /** The draft's page on its branch, to read before confirm. */
  readonly draftUrl?: string;
}

export type BriefResult =
  | ({ readonly outcome: "proposed"; readonly version: number } & BriefProposal)
  | { readonly outcome: "published"; readonly version: number; readonly url: string }
  | { readonly outcome: "unknown"; readonly version: number; readonly mode: "propose" | "publish"; readonly detail: string };

/** Writes and publishes briefs; the worker's implementation drives headless Claude Code and gh. */
export interface BriefRunner {
  propose(task: BriefTask, heartbeat: (progress: string) => Promise<void>, signal: AbortSignal): Promise<BriefProposal>;
  /** Writes briefs/<n>-<slug>.md on the base branch; returns its page. */
  publish(task: BriefTask, heartbeat: (progress: string) => Promise<void>, signal: AbortSignal): Promise<{ readonly url: string }>;
}

/** The runner of a process that is not the worker: it never runs, because it does not pull the queue. */
export const notTheBriefWorker: BriefRunner = {
  async propose() {
    throw new Error("briefs are written only on the research worker");
  },
  async publish() {
    throw new Error("briefs are published only on the research worker");
  },
};

export interface BriefResultSink {
  deliver(client: ReturnType<DexClientHolder["get"]>, itemFlowId: string, requestId: string, result: BriefResult): Promise<void>;
}

const HEARTBEAT_TIMEOUT_MS = 10 * 60_000;
const BRIEF_TIMEOUT_MS = 30 * 60_000;

const taskCodec = jsonCodec<BriefTask>({ typeName: "BriefTask" });
interface Delivery {
  readonly itemFlowId: string;
  readonly result: BriefResult;
}
const deliveryCodec = jsonCodec<Delivery>({ typeName: "BriefDelivery" });
const briefTask = new Attribute("brief-task", taskCodec);
const briefResult = new Attribute("brief-result", jsonCodec<BriefResult>({ typeName: "BriefResult" }));

/** The brief Flow's ID for one task. */
export function briefFlowId(task: Pick<BriefTask, "issueNumber" | "version" | "mode">): string {
  return `brief-item-${task.issueNumber}-v${task.version}-${task.mode}`;
}

// dex:group group-id:brief group-label:"Brief"
// dex:explanation text:"Write the proposed brief, or publish the adopted one, once on the research worker; a run that stops is reported as outcome unknown."
class RunBrief implements Step<BriefTask> {
  public readonly inputCodec = taskCodec;
  private readonly runner: BriefRunner;

  public constructor(runner: BriefRunner) {
    this.runner = runner;
  }

  public getStepType(): string {
    return "RunBrief";
  }

  public getStepOptions(): StepOptions {
    return {
      executeRetry: { maximumAttempts: 1 },
      executeMethodTimeoutMs: BRIEF_TIMEOUT_MS,
      heartbeatTimeoutMs: HEARTBEAT_TIMEOUT_MS,
      executeFailure: ExecuteFailure.proceedTo(new StepRef("ReportBriefUnknown")),
      executeLockAttributes: [briefTask.lock()],
    };
  }

  public async execute(context: AsyncContext, task: BriefTask): Promise<StepDecision> {
    briefTask.set(context, task);
    const heartbeat = (progress: string) => context.recordHeartbeat(progress);
    if (task.mode === "publish") {
      const { url } = await this.runner.publish(task, heartbeat, context.cancellationSignal);
      return goTo(DeliverBriefResult, { itemFlowId: task.itemFlowId, result: { outcome: "published", version: task.version, url } });
    }
    const proposal = await this.runner.propose(task, heartbeat, context.cancellationSignal);
    return goTo(DeliverBriefResult, { itemFlowId: task.itemFlowId, result: { outcome: "proposed", version: task.version, ...proposal } });
  }
}

// dex:group group-id:brief group-label:"Brief"
// dex:explanation text:"The brief run stopped without a result: tell the item instead of running it again."
class ReportBriefUnknown implements Step<BriefTask> {
  public readonly inputCodec = taskCodec;

  public getStepType(): string {
    return "ReportBriefUnknown";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [briefTask.lock()] };
  }

  public execute(context: Context, task: BriefTask): StepDecision {
    briefTask.set(context, task);
    const detail = context.recoveryError?.detail || context.recoveryError?.errorType || "the worker stopped";
    return goTo(DeliverBriefResult, { itemFlowId: task.itemFlowId, result: { outcome: "unknown", version: task.version, mode: task.mode, detail: detail.slice(0, 500) } });
  }
}

// dex:group group-id:brief group-label:"Brief"
// dex:explanation text:"Hand the result to the item's Flow, once per brief task, and complete."
class DeliverBriefResult implements Step<Delivery> {
  public readonly inputCodec = deliveryCodec;
  private readonly clients: DexClientHolder;
  private readonly sink: BriefResultSink;

  public constructor(clients: DexClientHolder, sink: BriefResultSink) {
    this.clients = clients;
    this.sink = sink;
  }

  public getStepType(): string {
    return "DeliverBriefResult";
  }

  public getStepOptions(): StepOptions {
    return { executeMethodTimeoutMs: 30_000, executeRetry: { maximumAttempts: 20 }, executeLockAttributes: [briefResult.lock()] };
  }

  public async execute(context: AsyncContext, delivery: Delivery): Promise<StepDecision> {
    briefResult.set(context, delivery.result);
    await this.sink.deliver(this.clients.get(), delivery.itemFlowId, `brief-result-${context.flowId}`, delivery.result);
    return gracefulComplete(delivery.result);
  }
}

/** One brief task, FlowID brief-item-<issue>-v<version>-<mode>, on the task queue roadmap-research. */
export class RoadmapBriefFlow implements Flow<BriefTask> {
  private readonly runBrief: RunBrief;
  private readonly reportBriefUnknown = new ReportBriefUnknown();
  private readonly deliverBriefResult: DeliverBriefResult;

  public constructor(clients: DexClientHolder, runner: BriefRunner, sink: BriefResultSink) {
    this.runBrief = new RunBrief(runner);
    this.deliverBriefResult = new DeliverBriefResult(clients, sink);
  }

  public getFlowType(): string {
    return "RoadmapBriefFlow";
  }

  public getSteps(): StepList<BriefTask> {
    return StepList.startStep(this.runBrief).otherSteps(this.reportBriefUnknown, this.deliverBriefResult);
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [briefTask, briefResult] };
  }
}

/** Whether a thread reply is a `notes:` paste, and its text. */
export function parseNotes(text: string): string | undefined {
  const match = /^\s*(?:<@[A-Z0-9]+>\s*)?notes?\s*[:：]\s*([\s\S]+)$/i.exec(text);
  const body = match?.[1]?.trim();
  return body ? body : undefined;
}
