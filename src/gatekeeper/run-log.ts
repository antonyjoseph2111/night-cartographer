import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { JsonObject, JsonValue } from "@future-agi/omega-core";
import { StepParked, type SagaStep } from "../saga/saga.js";

/** One line of the run log: what a step of a job did. */
export interface RunLogEvent {
  readonly kind: "step";
  readonly at: string;
  readonly jobId: string;
  readonly step: string;
  /** `ok`, `skipped`, `parked` or `failed`, or the step's own outcome (for example the job result). */
  readonly outcome: string;
  readonly durationMs: number;
  readonly model: string | null;
  readonly sessionId: string | null;
  readonly prNumber: number | null;
  readonly gateStatus: string | null;
  /** 1-based position of the step in its job's saga, and how many steps the saga has. */
  readonly stepIndex?: number;
  readonly stepCount?: number;
  /** A small, report-friendly part of the step's result (issue, PR link, failing gate conditions, ...). */
  readonly data?: JsonObject;
  readonly error?: string;
}

/** What the worker itself did, next to the step events of its jobs. */
export type WorkerLogEvent =
  | {
      readonly kind: "worker-start";
      readonly at: string;
      readonly workerId: string;
      readonly night: string;
      /** Jobs a dead worker left leased, returned to the queue by this start. */
      readonly recoveredJobs: readonly string[];
      readonly budgetUsed: number;
      readonly budgetMax: number;
    }
  | {
      readonly kind: "worker-end";
      readonly at: string;
      readonly workerId: string;
      readonly ok: boolean;
      readonly budgetUsed: number;
      readonly budgetMax: number;
      readonly error?: string;
    }
  | {
      readonly kind: "durable-run";
      readonly at: string;
      readonly runId: string;
      /** `queued`, `recovered`, or the run's final status. */
      readonly status: string;
    }
  | {
      readonly kind: "job-outcome";
      readonly at: string;
      readonly jobId: string;
      readonly outcome: "done" | "limited" | "held" | "failed";
      readonly reason?: string;
      readonly until?: string;
      readonly why?: string;
      readonly compensated?: readonly string[];
    };

export type RunLogLine = RunLogEvent | WorkerLogEvent;

const isObject = (value: unknown): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);

const field = (value: JsonValue | undefined, key: string): JsonValue | undefined => (isObject(value) ? value[key] : undefined);

/** The latest value of `key` in a step's result, else in the results of the steps before it. */
export function latest(result: JsonValue | undefined, prior: Readonly<Record<string, JsonValue>>, key: string): JsonValue | undefined {
  const own = field(result, key);
  if (own !== undefined && own !== null) return own;
  return Object.values(prior).reduce<JsonValue | undefined>((found, value) => {
    const v = field(value, key);
    return v === undefined || v === null ? found : v;
  }, undefined);
}

const str = (value: JsonValue | undefined): string | null => (typeof value === "string" ? value : null);
const num = (value: JsonValue | undefined): number | null => (typeof value === "number" ? value : null);

/** Result keys copied into an event's `data`: small facts the morning report reads. */
const DATA_KEYS = [
  "repo", "rule", "message", "file", "issue", "pr_url", "rounds", "round", "fallback",
  "issues", "picked", "enqueued", "passed", "no_change", "exit_code", "reused",
] as const;

/** The report-friendly part of a step result; failing gate conditions become `failing`, new issues a count. */
export function stepData(result: JsonValue | undefined): JsonObject | undefined {
  if (!isObject(result)) return undefined;
  const data: Record<string, JsonValue> = {};
  for (const key of DATA_KEYS) {
    const value = result[key];
    if (value !== undefined && value !== null) data[key] = value;
  }
  const conditions = result["conditions"];
  if (Array.isArray(conditions)) {
    data["failing"] = conditions.filter((c) => field(c, "status") === "ERROR").map((c) => {
      const value = (key: string) => str(field(c, key)) ?? "?";
      return `${value("metricKey")} ${value("actualValue")} (${value("comparator")} ${value("errorThreshold")})`;
    });
  }
  const newIssues = result["new_issues"];
  if (Array.isArray(newIssues)) data["new_issues"] = newIssues.length;
  return Object.keys(data).length === 0 ? undefined : data;
}

export interface StepRecord {
  readonly jobId: string;
  readonly step: string;
  readonly at: number;
  readonly durationMs: number;
  readonly result?: JsonValue;
  readonly error?: unknown;
  readonly prior: Readonly<Record<string, JsonValue>>;
  readonly stepIndex?: number;
  readonly stepCount?: number;
}

const errorModel = (error: unknown): string | null => {
  const model = (error as { model?: unknown } | null)?.model;
  return typeof model === "string" ? model : null;
};

/** The run-log event for one finished (or interrupted) step. The session and PR carry over from earlier steps. */
export function runLogEvent(record: StepRecord): RunLogEvent {
  const { result, prior, error } = record;
  const outcome =
    error !== undefined
      ? error instanceof StepParked
        ? "parked"
        : "failed"
      : field(result, "skipped") === true
        ? "skipped"
        : (str(field(result, "result")) ?? "ok");
  const data = stepData(result);
  return {
    kind: "step",
    at: new Date(record.at).toISOString(),
    jobId: record.jobId,
    step: record.step,
    outcome,
    durationMs: record.durationMs,
    model: str(field(result, "model")) ?? errorModel(error),
    sessionId: str(latest(result, prior, "session_id")),
    prNumber: num(latest(result, prior, "pr_number")),
    gateStatus: str(field(result, "gate_status")),
    ...(record.stepIndex === undefined ? {} : { stepIndex: record.stepIndex, stepCount: record.stepCount ?? record.stepIndex }),
    ...(data === undefined ? {} : { data }),
    ...(error === undefined ? {} : { error: error instanceof Error ? error.message : String(error) }),
  };
}

export function appendRunLog(path: string, event: RunLogLine): void {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `${JSON.stringify(event)}\n`);
}

/**
 * The run log's lines in order. A line that does not parse as an object with a `kind` (or, for logs
 * written before `kind` existed, a `step`) is counted in `unreadable`, never guessed at: a kill can tear
 * the last line.
 */
export function readRunLog(path: string): { lines: RunLogLine[]; unreadable: number } {
  if (!existsSync(path)) return { lines: [], unreadable: 0 };
  const lines: RunLogLine[] = [];
  let unreadable = 0;
  for (const text of readFileSync(path, "utf8").split("\n")) {
    if (text.trim() === "") continue;
    try {
      const value: unknown = JSON.parse(text);
      if (!isObject(value) || typeof value["at"] !== "string") throw new Error("not an event");
      if (value["kind"] === undefined && typeof value["step"] === "string") lines.push({ ...value, kind: "step" } as unknown as RunLogEvent);
      else if (typeof value["kind"] === "string") lines.push(value as unknown as RunLogLine);
      else throw new Error("no kind");
    } catch {
      unreadable++;
    }
  }
  return { lines, unreadable };
}

/** Wraps saga steps so each run (success, park or failure) appends one run-log event. */
export function withRunLog(steps: readonly SagaStep[], options: { jobId: string; path: string; now?: () => number }): SagaStep[] {
  const now = options.now ?? Date.now;
  return steps.map((step, index) => ({
    stepId: step.stepId,
    compensate: (context) => step.compensate(context),
    run: async (context) => {
      const started = now();
      const prior = context.priorResults ?? {};
      const base = { jobId: options.jobId, step: step.stepId, prior, stepIndex: index + 1, stepCount: steps.length };
      try {
        const result = await step.run(context);
        appendRunLog(options.path, runLogEvent({ ...base, at: now(), durationMs: now() - started, result }));
        return result;
      } catch (error) {
        appendRunLog(options.path, runLogEvent({ ...base, at: now(), durationMs: now() - started, error }));
        throw error;
      }
    },
  }));
}
