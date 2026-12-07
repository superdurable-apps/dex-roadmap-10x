// Runs headless Claude Code once and reads its one JSON answer.
import { spawn } from "node:child_process";

import type { ProposedGate } from "../../src/research-contract.ts";

import { ANSWER_SCHEMA } from "./prompt.ts";

/** One piece of evidence: a sentence and its source. */
export interface Evidence {
  readonly point: string;
  readonly url: string;
}

/** What one run answers: the ResearchReport without its URLs, plus the evidence and a short report. */
export interface ResearchAnswer {
  /** Short summary in the task's language; empty when the run gave none. */
  readonly summary: string;
  readonly verdict: string;
  readonly evidence: readonly Evidence[];
  readonly proposed: ProposedGate;
  readonly reportMarkdown: string;
}

/** What the run cost, from the CLI's result envelope. */
export interface RunStats {
  readonly costUsd: number | undefined;
  readonly turns: number | undefined;
  readonly durationMs: number | undefined;
}

/** How one claude -p run is bounded. */
export interface ClaudeSettings {
  readonly maxTurns: number;
  readonly maxBudgetUsd: number;
  readonly model: string | undefined;
}

/** The CLI ended without a usable answer: it failed, ran out of turns or budget, or answered something else. */
export class ClaudeRunError extends Error {
  public override name = "ClaudeRunError";
}

/** The run passed its time limit and was stopped. */
export class ClaudeTimeoutError extends ClaudeRunError {
  public override name = "ClaudeTimeoutError";
}

/** Only the read-only web tools exist in the session, and both run without asking. */
export const RESEARCH_TOOLS = "WebSearch,WebFetch";

/**
 * The arguments of one run. The prompt goes on stdin. --tools leaves only the
 * web tools in the session, --allowed-tools approves them, dontAsk denies
 * anything else, and --restricted ignores the user's settings, hooks and
 * plugins. Variadic flags take one comma-separated value so they never
 * swallow the next argument.
 */
export function claudeArgs(settings: ClaudeSettings, run: { readonly schema: object; readonly tools: string } = { schema: ANSWER_SCHEMA, tools: RESEARCH_TOOLS }): string[] {
  const toolArgs = run.tools === "" ? ["--tools", ""] : ["--tools", run.tools, "--allowed-tools", run.tools];
  const args = [
    "-p",
    "--output-format",
    "json",
    "--max-turns",
    String(settings.maxTurns),
    "--max-budget-usd",
    String(settings.maxBudgetUsd),
    "--restricted",
    ...toolArgs,
    "--permission-mode",
    "dontAsk",
    "--strict-mcp-config",
    "--no-session-persistence",
    "--json-schema",
    JSON.stringify(run.schema),
  ];
  if (settings.model) {
    args.push("--model", settings.model);
  }
  return args;
}

/** How to run the process: where, for how long, and whom to tell that it still runs. */
export interface RunOptions {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
  readonly heartbeatMs: number;
  readonly heartbeat: (progress: string) => Promise<void>;
  readonly signal: AbortSignal;
}

const MAX_STDOUT_BYTES = 8 * 1024 * 1024;
const KILL_GRACE_MS = 5_000;

/**
 * Runs bin with args, writes prompt to its stdin and returns its stdout. It
 * heartbeats every heartbeatMs, stops the process (TERM, then KILL) at the
 * timeout or when signal aborts, and rejects on a nonzero exit.
 */
export function runProcess(bin: string, args: readonly string[], prompt: string, options: RunOptions): Promise<string> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const child = spawn(bin, args, { cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "pipe"] });
    const stdout: Buffer[] = [];
    let stdoutBytes = 0;
    let stderr = "";
    let stopped: Error | undefined;
    let killer: NodeJS.Timeout | undefined;
    const stop = (reason: Error) => {
      if (stopped !== undefined) {
        return;
      }
      stopped = reason;
      child.kill("SIGTERM");
      killer = setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS);
    };
    const timeout = setTimeout(() => stop(new ClaudeTimeoutError(`claude ran past its ${options.timeoutMs} ms limit and was stopped`)), options.timeoutMs);
    const beat = setInterval(() => {
      options.heartbeat(`claude running for ${Math.round((Date.now() - started) / 1000)} s`).catch((error: unknown) => {
        console.error(JSON.stringify({ msg: "heartbeat failed", error: String(error).slice(0, 300) }));
      });
    }, options.heartbeatMs);
    const onAbort = () => stop(new ClaudeRunError(`the research was cancelled: ${String(options.signal.reason ?? "aborted")}`));
    if (options.signal.aborted) {
      onAbort();
    } else {
      options.signal.addEventListener("abort", onAbort, { once: true });
    }
    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_STDOUT_BYTES) {
        stop(new ClaudeRunError(`claude wrote more than ${MAX_STDOUT_BYTES} bytes`));
        return;
      }
      stdout.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-2_000);
    });
    child.stdin.on("error", () => {
      // The process may exit before it reads the prompt; its exit code tells why.
    });
    child.stdin.end(prompt);
    child.on("error", (error) => stop(new ClaudeRunError(`start ${bin}: ${error.message}`)));
    child.on("close", (code, signal) => {
      clearTimeout(timeout);
      clearTimeout(killer);
      clearInterval(beat);
      options.signal.removeEventListener("abort", onAbort);
      if (stopped !== undefined) {
        reject(stopped);
      } else if (code !== 0) {
        // claude -p --output-format json reports its own errors on stdout with a nonzero code.
        const out = Buffer.concat(stdout).toString("utf8");
        try {
          parseAnswer(out);
        } catch (error) {
          if (error instanceof ClaudeRunError && !error.message.startsWith("claude wrote no JSON")) {
            reject(error);
            return;
          }
        }
        reject(new ClaudeRunError(`claude exited with ${code ?? signal}: ${stderr.trim().slice(-500) || out.trim().slice(-500)}`));
      } else {
        resolve(Buffer.concat(stdout).toString("utf8"));
      }
    });
  });
}

/**
 * Reads the CLI's --output-format json envelope and the answer in it: the
 * structured_output of --json-schema, or else a JSON object in the result
 * text (bare, fenced, or the outermost braces). Throws ClaudeRunError when
 * the run failed or the answer is missing or incomplete.
 */
export function parseAnswer(stdout: string): { answer: ResearchAnswer; stats: RunStats } {
  const { value, stats } = readStructured(stdout);
  return { answer: checkAnswer(value), stats };
}

/** The run's structured answer as an object, and what the run cost; throws ClaudeRunError when the run failed. */
export function readStructured(stdout: string): { value: Record<string, unknown>; stats: RunStats } {
  const envelope = readEnvelope(stdout);
  const stats: RunStats = {
    costUsd: numberOrUndefined(envelope.total_cost_usd),
    turns: numberOrUndefined(envelope.num_turns),
    durationMs: numberOrUndefined(envelope.duration_ms),
  };
  if (envelope.is_error === true || (envelope.subtype !== undefined && envelope.subtype !== "success")) {
    const detail = typeof envelope.result === "string" ? `: ${envelope.result.slice(0, 300)}` : "";
    throw new ClaudeRunError(`claude ended with ${String(envelope.subtype ?? "an error")}${detail}`);
  }
  let candidate: unknown = envelope.structured_output;
  if (!isRecord(candidate)) {
    if (typeof envelope.result !== "string") {
      throw new ClaudeRunError("claude's result holds no answer");
    }
    candidate = extractObject(envelope.result);
  }
  if (!isRecord(candidate)) {
    throw new ClaudeRunError("claude's answer is not a JSON object");
  }
  return { value: candidate, stats };
}

function readEnvelope(stdout: string): Record<string, unknown> {
  const text = stdout.trim();
  const attempts = [text, ...text.split("\n").reverse()];
  for (const attempt of attempts) {
    try {
      const value: unknown = JSON.parse(attempt);
      if (isRecord(value) && (value.type === "result" || "result" in value || "structured_output" in value)) {
        return value;
      }
    } catch {
      // Not this line.
    }
  }
  throw new ClaudeRunError(`claude wrote no JSON result: ${text.slice(0, 200) || "(nothing)"}`);
}

/** The JSON object in a text: the whole text, a fenced block, or the outermost braces. */
export function extractObject(text: string): unknown {
  const trimmed = text.trim();
  const fenced = /```(?:json)?\s*\n([\s\S]*?)\n```/.exec(trimmed);
  const first = trimmed.indexOf("{");
  const last = trimmed.lastIndexOf("}");
  const candidates = [trimmed, fenced?.[1], first >= 0 && last > first ? trimmed.slice(first, last + 1) : undefined];
  for (const candidate of candidates) {
    if (candidate === undefined) {
      continue;
    }
    try {
      const value: unknown = JSON.parse(candidate);
      if (isRecord(value)) {
        return value;
      }
    } catch {
      // Try the next shape.
    }
  }
  throw new ClaudeRunError(`claude's answer is not a JSON object: ${trimmed.slice(0, 200)}`);
}

const GATE_KEYS = ["appetite", "mvp", "keepMetric", "killDate", "scaleCondition"] as const;

function checkAnswer(value: unknown): ResearchAnswer {
  if (!isRecord(value)) {
    throw new ClaudeRunError("claude's answer is not a JSON object");
  }
  const problems: string[] = [];
  const text = (key: string, from: Record<string, unknown>, prefix = ""): string => {
    const field = from[key];
    if (typeof field !== "string" || field.trim() === "") {
      problems.push(`${prefix}${key} must be a non-empty string`);
      return "";
    }
    return field.trim();
  };
  const verdict = text("verdict", value);
  const summary = typeof value.summary === "string" ? value.summary.trim() : "";
  const reportMarkdown = typeof value.reportMarkdown === "string" ? value.reportMarkdown.trim() : "";
  const proposedValue = value.proposed;
  const proposed: Record<string, string> = {};
  if (!isRecord(proposedValue)) {
    problems.push("proposed must be an object");
  } else {
    for (const key of GATE_KEYS) {
      proposed[key] = text(key, proposedValue, "proposed.");
    }
    if (proposed.killDate && !isDate(proposed.killDate)) {
      problems.push("proposed.killDate must be a date YYYY-MM-DD");
    }
  }
  const evidence = Array.isArray(value.evidence)
    ? value.evidence.filter(isRecord).flatMap((item) =>
        typeof item.point === "string" && item.point.trim() !== "" && typeof item.url === "string" && /^https?:\/\//.test(item.url.trim())
          ? [{ point: item.point.trim(), url: item.url.trim() }]
          : [],
      )
    : [];
  if (problems.length > 0) {
    throw new ClaudeRunError(`claude's answer is incomplete: ${problems.join(", ")}`);
  }
  return { summary, verdict, evidence, proposed: proposed as unknown as ProposedGate, reportMarkdown };
}

export function isDate(text: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    return false;
  }
  const date = new Date(`${text}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(text);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
