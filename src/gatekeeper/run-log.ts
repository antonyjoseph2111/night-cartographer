import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { JsonObject, JsonValue } from "@future-agi/omega-core";
import { StepParked, type SagaStep } from "../saga/saga.js";

/** One line of the run log: what a step of a job did. */
export interface RunLogEvent {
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
  readonly error?: string;
}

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

export interface StepRecord {
  readonly jobId: string;
  readonly step: string;
  readonly at: number;
  readonly durationMs: number;
  readonly result?: JsonValue;
  readonly error?: unknown;
  readonly prior: Readonly<Record<string, JsonValue>>;
}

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
  return {
    at: new Date(record.at).toISOString(),
    jobId: record.jobId,
    step: record.step,
    outcome,
    durationMs: record.durationMs,
    model: str(field(result, "model")),
    sessionId: str(latest(result, prior, "session_id")),
    prNumber: num(latest(result, prior, "pr_number")),
    gateStatus: str(field(result, "gate_status")),
    ...(error === undefined ? {} : { error: error instanceof Error ? error.message : String(error) }),
  };
}

export function appendRunLog(path: string, event: RunLogEvent): void {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `${JSON.stringify(event)}\n`);
}

/** Wraps saga steps so each run (success, park or failure) appends one run-log event. */
export function withRunLog(steps: readonly SagaStep[], options: { jobId: string; path: string; now?: () => number }): SagaStep[] {
  const now = options.now ?? Date.now;
  return steps.map((step) => ({
    stepId: step.stepId,
    compensate: (context) => step.compensate(context),
    run: async (context) => {
      const started = now();
      const prior = context.priorResults ?? {};
      const base = { jobId: options.jobId, step: step.stepId, prior };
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
