// The contract between the engine and the deep-research worker (design
// section 5). The engine starts one RoadmapResearchFlow per research request
// on the task queue `roadmap-research`; only the research worker on the research
// machine pulls that queue, so the Flow's Steps run there. The worker hands
// the result back to the item with the item's submitResearchResult RPC.
// AGENTS.md "Research worker contract" describes the worker side.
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

/** The task queue only the research worker pulls. */
export const RESEARCH_TASK_QUEUE = "roadmap-research";

/** What the research worker gets: the issue, the questions of the issue form, and the quick scan. */
export interface ResearchTask {
  /** The item Flow to report to, such as item-1. */
  readonly itemFlowId: string;
  readonly issueNumber: number;
  readonly issueUrl: string;
  readonly title: string;
  /** The issue body, which holds the answers of the "New idea" form. */
  readonly body: string;
  /** The quick scan's summary, empty when it did not finish. */
  readonly quickScan: string;
  /** The research round of the item: a second request (after a veto, say) is a new task. */
  readonly round: number;
  /** The language of the research summary: the item's language; a task without it (started before the field existed) means "en". */
  readonly language?: "en" | "zh";
}

/** The fields the research proposes for the gate. killDate is YYYY-MM-DD. */
export interface ProposedGate {
  readonly appetite: string;
  readonly mvp: string;
  readonly keepMetric: string;
  readonly killDate: string;
  readonly scaleCondition: string;
}

/** What the worker's research produced (design section 5). */
export interface ResearchReport {
  /** The report page, linked from the issue. */
  readonly reportUrl: string;
  /** The pull request adding research/<slug>.md. */
  readonly prUrl: string;
  /** One paragraph: build or not, and why. */
  readonly verdict: string;
  readonly proposed: ProposedGate;
  /** A few lines in the task's language: the conclusion first. The details stay in English. */
  readonly summary?: string;
}

/**
 * What the item receives. "unknown" means the worker stopped without a result
 * (it died, or ran past its time): the research may or may not have produced a
 * report or a PR, so nothing runs again silently and the gate says so.
 */
export type ResearchResult =
  | ({ readonly outcome: "done"; readonly round: number } & ResearchReport)
  | { readonly outcome: "unknown"; readonly round: number; readonly detail: string };

/** Runs one research task; the worker's implementation drives headless Claude Code. */
export interface ResearchRunner {
  /** Runs the research. Call heartbeat at least every HEARTBEAT_TIMEOUT_MS / 2 while it runs. */
  run(task: ResearchTask, heartbeat: (progress: string) => Promise<void>, signal: AbortSignal): Promise<ResearchReport>;
}

/** The runner of a process that is not the research worker: it never runs, because it does not pull the queue. */
export const notTheResearchWorker: ResearchRunner = {
  async run() {
    throw new Error(`deep research runs only on a Worker that pulls the ${RESEARCH_TASK_QUEUE} task queue`);
  },
};

/** How the research hands its result to the item: the item Flow's RPC. */
export interface ResearchResultSink {
  deliver(client: ReturnType<DexClientHolder["get"]>, itemFlowId: string, requestId: string, result: ResearchResult): Promise<void>;
}

/** A run may take an hour; the worker heartbeats, and a run that stops heartbeating is lost. */
export const HEARTBEAT_TIMEOUT_MS = 10 * 60_000;
/** The longest research run before its outcome is unknown. */
export const RESEARCH_TIMEOUT_MS = 3 * 3_600_000;

const taskCodec = jsonCodec<ResearchTask>({ typeName: "ResearchTask" });
const resultCodec = jsonCodec<ResearchResult>({ typeName: "ResearchResult" });
/** A result on its way to the item that asked for it. */
interface Delivery {
  readonly itemFlowId: string;
  readonly result: ResearchResult;
}
const deliveryCodec = jsonCodec<Delivery>({ typeName: "ResearchDelivery" });
export const researchTask = new Attribute("research-task", taskCodec);
export const researchResult = new Attribute("research-result", resultCodec);

/** The research Flow's ID for one task. */
export function researchFlowId(task: Pick<ResearchTask, "issueNumber" | "round">): string {
  return `research-item-${task.issueNumber}-${task.round}`;
}

// dex:group group-id:research group-label:"Research"
// dex:explanation text:"Run the deep research once on the research worker; it heartbeats, and a run that stops is reported as outcome unknown."
class RunResearch implements Step<ResearchTask> {
  public readonly inputCodec = taskCodec;
  private readonly runner: ResearchRunner;

  public constructor(runner: ResearchRunner) {
    this.runner = runner;
  }

  public getStepType(): string {
    return "RunResearch";
  }

  public getStepOptions(): StepOptions {
    return {
      // One attempt per task: a second run would silently spend the budget again.
      executeRetry: { maximumAttempts: 1 },
      executeMethodTimeoutMs: RESEARCH_TIMEOUT_MS,
      heartbeatTimeoutMs: HEARTBEAT_TIMEOUT_MS,
      executeFailure: ExecuteFailure.proceedTo(new StepRef("ReportOutcomeUnknown")),
      executeLockAttributes: [researchTask.lock()],
    };
  }

  public async execute(context: AsyncContext, task: ResearchTask): Promise<StepDecision> {
    researchTask.set(context, task);
    const report = await this.runner.run(task, (progress) => context.recordHeartbeat(progress), context.cancellationSignal);
    return goTo(DeliverResearchResult, { itemFlowId: task.itemFlowId, result: { outcome: "done", round: task.round, ...report } });
  }
}

// dex:group group-id:research group-label:"Research"
// dex:explanation text:"The research stopped without a result: tell the item the outcome is unknown instead of running it again."
class ReportOutcomeUnknown implements Step<ResearchTask> {
  public readonly inputCodec = taskCodec;

  public getStepType(): string {
    return "ReportOutcomeUnknown";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [researchTask.lock()] };
  }

  public execute(context: Context, task: ResearchTask): StepDecision {
    // The failed attempt's writes are gone, so the task is recorded here.
    researchTask.set(context, task);
    const detail = context.recoveryError?.detail || context.recoveryError?.errorType || "the research worker stopped";
    return goTo(DeliverResearchResult, { itemFlowId: task.itemFlowId, result: { outcome: "unknown", round: task.round, detail: detail.slice(0, 500) } });
  }
}

// dex:group group-id:deliver group-label:"Deliver"
// dex:explanation text:"Hand the result to the item's Flow, once per research task, and complete."
class DeliverResearchResult implements Step<Delivery> {
  public readonly inputCodec = deliveryCodec;
  private readonly clients: DexClientHolder;
  private readonly sink: ResearchResultSink;

  public constructor(clients: DexClientHolder, sink: ResearchResultSink) {
    this.clients = clients;
    this.sink = sink;
  }

  public getStepType(): string {
    return "DeliverResearchResult";
  }

  public getStepOptions(): StepOptions {
    return { executeMethodTimeoutMs: 30_000, executeRetry: { maximumAttempts: 20 }, executeLockAttributes: [researchResult.lock()] };
  }

  public async execute(context: AsyncContext, delivery: Delivery): Promise<StepDecision> {
    researchResult.set(context, delivery.result);
    await this.sink.deliver(this.clients.get(), delivery.itemFlowId, `research-result-${context.flowId}`, delivery.result);
    return gracefulComplete(delivery.result);
  }
}

/**
 * One deep-research task, FlowID research-item-<issue>-<round>, started by
 * the item's DeepResearch Step on the task queue roadmap-research.
 */
export class RoadmapResearchFlow implements Flow<ResearchTask> {
  private readonly runResearch: RunResearch;
  private readonly reportOutcomeUnknown = new ReportOutcomeUnknown();
  private readonly deliverResearchResult: DeliverResearchResult;

  public constructor(clients: DexClientHolder, runner: ResearchRunner, sink: ResearchResultSink) {
    this.runResearch = new RunResearch(runner);
    this.deliverResearchResult = new DeliverResearchResult(clients, sink);
  }

  public getFlowType(): string {
    return "RoadmapResearchFlow";
  }

  public getSteps(): StepList<ResearchTask> {
    return StepList.startStep(this.runResearch).otherSteps(this.reportOutcomeUnknown, this.deliverResearchResult);
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [researchTask, researchResult] };
  }
}

/** Checks a worker's report before the item uses it; returns what is wrong, or nothing. */
export function researchReportProblems(report: Partial<ResearchReport> | undefined): string[] {
  const problems: string[] = [];
  if (report === undefined || report === null || typeof report !== "object") {
    return ["the result is not an object"];
  }
  for (const key of ["reportUrl", "prUrl", "verdict"] as const) {
    if (typeof report[key] !== "string") {
      problems.push(`${key} must be a string`);
    }
  }
  const proposed = report.proposed as Partial<ProposedGate> | undefined;
  if (proposed === undefined || typeof proposed !== "object") {
    problems.push("proposed must be an object");
  } else {
    for (const key of ["appetite", "mvp", "keepMetric", "killDate", "scaleCondition"] as const) {
      if (typeof proposed[key] !== "string") {
        problems.push(`proposed.${key} must be a string`);
      }
    }
  }
  return problems;
}
