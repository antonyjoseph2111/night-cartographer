import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { JsonObject, JsonValue } from "@future-agi/omega-core";
import { StepParked, type SagaStep } from "../saga/saga.js";

/** Prev-hash value carried by the very first line of a hash-chained run log. */
export const GENESIS_HASH = "0".repeat(64);
/** Minimum run span required by default when verifying an overnight run log (6 hours). */
export const MIN_RUN_DURATION_MS = 6 * 3_600_000;
const HEX_64 = /^[0-9a-f]{64}$/;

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

/** A job still in the queue when a night run ended: not a failure, it runs again on a later start. */
export interface NotFinishedJob {
  readonly jobId: string;
  /** What it was waiting for, or `not started`. */
  readonly reason: string;
  readonly until?: string;
}

/** What the worker itself did, next to the step events of its jobs. */
export type WorkerLogEvent =
  | {
      readonly kind: "worker-start";
      readonly at: string;
      readonly workerId: string;
      readonly night: string;
      /** When a night run (`--run-hours`) stops starting new jobs. */
      readonly deadline?: string;
      /** Jobs a dead worker left leased, returned to the queue by this start. */
      readonly recoveredJobs: readonly string[];
      readonly budgetUsed: number;
      readonly budgetMax: number;
      readonly fallbackBudgetUsed?: number;
      readonly fallbackBudgetMax?: number;
    }
  | {
      /** Reproducibility manifest recorded at worker startup (SLSA/in-toto style run metadata). */
      readonly kind: "run-manifest";
      readonly at: string;
      readonly workerId: string;
      readonly night: string;
      readonly nodeVersion: string;
      readonly configHash: string | null;
      readonly omegaVersion: string | null;
      readonly repos: readonly { readonly name: string; readonly fork: string; readonly base: string }[];
      readonly maxTirionRunsPerNight: number;
      readonly maxFallbackRunsPerNight: number;
      readonly maxRepairRounds: number;
      readonly topIssues: number;
    }
  | {
      readonly kind: "worker-end";
      readonly at: string;
      readonly workerId: string;
      readonly ok: boolean;
      readonly budgetUsed: number;
      readonly budgetMax: number;
      readonly fallbackBudgetUsed?: number;
      readonly fallbackBudgetMax?: number;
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
    }
  | {
      /** Heartbeat of a night run with nothing to do right now. */
      readonly kind: "night-wait";
      readonly at: string;
      readonly waitingFor: string;
      readonly until: string;
    }
  | {
      readonly kind: "night-note";
      readonly at: string;
      readonly message: string;
    }
  | {
      readonly kind: "night-end";
      readonly at: string;
      readonly deadline: string;
      readonly notFinished: readonly NotFinishedJob[];
    };

export type RunLogLine = RunLogEvent | WorkerLogEvent;

export type ChainedRunLogLine = RunLogLine & {
  readonly prevHash?: string;
  readonly hash?: string;
};

/** Deterministic JSON encoding with sorted object keys (omitting undefined properties). */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => (item === undefined ? "null" : canonicalJson(item))).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((k) => record[k] !== undefined)
    .sort((a, b) => a.localeCompare(b));
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`).join(",")}}`;
}

function stripChainFields(event: Record<string, unknown>): Record<string, unknown> {
  const rest: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(event)) {
    if (key !== "prevHash" && key !== "hash" && value !== undefined) rest[key] = value;
  }
  return rest;
}

/** SHA-256 hex digest of `{ ...eventWithoutChainFields, prevHash }` in canonical key order. */
export function computeRunLogHash(event: Record<string, unknown>, prevHash: string): string {
  const payload = canonicalJson({ ...stripChainFields(event), prevHash });
  return createHash("sha256").update(payload).digest("hex");
}

/** SHA-256 hex digest of a file's raw bytes, or null when missing. */
export function fileSha256(path: string): string | null {
  if (!existsSync(path)) return null;
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** Reads the installed `@future-agi/omega-core` version, or null if unavailable. */
export function readPackageVersion(packageJsonPath: string): string | null {
  if (!existsSync(packageJsonPath)) return null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(packageJsonPath, "utf8"));
    return isObject(parsed) && typeof parsed["version"] === "string" ? parsed["version"] : null;
  } catch {
    return null;
  }
}

export interface RunManifestInput {
  readonly at: string;
  readonly workerId: string;
  readonly night: string;
  readonly nodeVersion: string;
  readonly configHash: string | null;
  readonly omegaVersion: string | null;
  readonly repos: readonly { readonly name: string; readonly fork: string; readonly base: string }[];
  readonly maxTirionRunsPerNight: number;
  readonly maxFallbackRunsPerNight: number;
  readonly maxRepairRounds: number;
  readonly topIssues: number;
}

/** Pure builder for the `run-manifest` log event. */
export function buildRunManifest(input: RunManifestInput): Extract<WorkerLogEvent, { kind: "run-manifest" }> {
  return {
    kind: "run-manifest",
    at: input.at,
    workerId: input.workerId,
    night: input.night,
    nodeVersion: input.nodeVersion,
    configHash: input.configHash,
    omegaVersion: input.omegaVersion,
    repos: input.repos.map((r) => ({ name: r.name, fork: r.fork, base: r.base })),
    maxTirionRunsPerNight: input.maxTirionRunsPerNight,
    maxFallbackRunsPerNight: input.maxFallbackRunsPerNight,
    maxRepairRounds: input.maxRepairRounds,
    topIssues: input.topIssues,
  };
}

function sha256Text(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** Hash of the last non-empty line in `path`, or `GENESIS_HASH` when the log is new/empty. */
export function lastRunLogHash(path: string): string {
  if (!existsSync(path)) return GENESIS_HASH;
  const lines = readFileSync(path, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const last = lines.at(-1);
  if (last === undefined) return GENESIS_HASH;
  try {
    const parsed: unknown = JSON.parse(last);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      const hash = (parsed as Record<string, unknown>)["hash"];
      if (typeof hash === "string" && HEX_64.test(hash)) return hash;
    }
  } catch {
    // Torn or unparseable last line: chain from its raw bytes rather than failing new writes.
  }
  return sha256Text(last);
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

/** Result keys copied into an event's `data`: small facts the morning report reads. */
const DATA_KEYS = [
  "repo", "rule", "message", "file", "issue", "pr_url", "rounds", "round", "fallback",
  "issues", "left_out", "picked", "enqueued", "passed", "no_change", "rejected", "needs_human", "exit_code", "reused", "target", "claims", "pairs", "links",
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
  const prevHash = lastRunLogHash(path);
  const body = stripChainFields(event as unknown as Record<string, unknown>);
  const hash = computeRunLogHash(body, prevHash);
  appendFileSync(path, `${JSON.stringify({ ...body, prevHash, hash })}\n`);
}

export interface RunLogChainVerification {
  readonly ok: boolean;
  readonly lines: number;
  readonly firstAt: number | undefined;
  readonly lastAt: number | undefined;
  readonly durationMs: number;
  readonly durableRunIds: readonly string[];
  readonly problems: readonly string[];
}

/** Verifies every line's SHA-256 hash chain (`prevHash` -> `hash`) and minimum first-to-last duration. */
export function verifyRunLogChain(path: string, options: { readonly minDurationMs?: number } = {}): RunLogChainVerification {
  const minDurationMs = options.minDurationMs ?? MIN_RUN_DURATION_MS;
  if (!existsSync(path)) {
    return { ok: false, lines: 0, firstAt: undefined, lastAt: undefined, durationMs: 0, durableRunIds: [], problems: [`missing run log: ${path}`] };
  }
  const rawLines = readFileSync(path, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  if (rawLines.length === 0) {
    return { ok: false, lines: 0, firstAt: undefined, lastAt: undefined, durationMs: 0, durableRunIds: [], problems: [`run log is empty: ${path}`] };
  }
  const problems: string[] = [];
  const durableRunIds = new Set<string>();
  let expectedPrev = GENESIS_HASH;
  let firstAt: number | undefined;
  let lastAt: number | undefined;

  for (let i = 0; i < rawLines.length; i++) {
    const lineNum = i + 1;
    const raw = rawLines[i] ?? "";
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      problems.push(`line ${lineNum}: invalid JSON`);
      expectedPrev = sha256Text(raw);
      continue;
    }
    if (!isObject(parsed)) {
      problems.push(`line ${lineNum}: expected JSON object`);
      expectedPrev = sha256Text(raw);
      continue;
    }
    const atRaw = parsed["at"];
    const atMs = typeof atRaw === "string" ? Date.parse(atRaw) : Number.NaN;
    if (!Number.isFinite(atMs)) {
      problems.push(`line ${lineNum}: missing or invalid 'at' timestamp`);
    } else {
      firstAt ??= atMs;
      lastAt = atMs;
    }
    if (parsed["kind"] === "durable-run" && typeof parsed["runId"] === "string" && parsed["runId"] !== "") {
      durableRunIds.add(parsed["runId"]);
    }
    const prevHash = parsed["prevHash"];
    const hash = parsed["hash"];
    if (typeof prevHash !== "string" || !HEX_64.test(prevHash)) {
      problems.push(`line ${lineNum}: missing or malformed prevHash`);
    } else if (prevHash !== expectedPrev) {
      problems.push(`line ${lineNum}: prevHash mismatch (expected ${expectedPrev.slice(0, 12)}..., got ${prevHash.slice(0, 12)}...)`);
    }
    if (typeof hash !== "string" || !HEX_64.test(hash)) {
      problems.push(`line ${lineNum}: missing or malformed hash`);
      expectedPrev = sha256Text(raw);
    } else {
      const actualHash = computeRunLogHash(parsed, typeof prevHash === "string" ? prevHash : "");
      if (hash !== actualHash) {
        problems.push(`line ${lineNum}: hash mismatch (line contents were modified)`);
      }
      expectedPrev = hash;
    }
  }

  const durationMs = firstAt !== undefined && lastAt !== undefined ? lastAt - firstAt : 0;
  if (firstAt !== undefined && lastAt !== undefined) {
    if (durationMs < 0) {
      problems.push(`timestamps move backward from first line (${new Date(firstAt).toISOString()}) to last (${new Date(lastAt).toISOString()})`);
    } else if (durationMs < minDurationMs) {
      const coveredHours = (durationMs / 3_600_000).toFixed(2);
      const requiredHours = (minDurationMs / 3_600_000).toFixed(2);
      problems.push(`log span ${coveredHours}h is less than required ${requiredHours}h (first ${new Date(firstAt).toISOString()}, last ${new Date(lastAt).toISOString()})`);
    }
  }

  return {
    ok: problems.length === 0,
    lines: rawLines.length,
    firstAt,
    lastAt,
    durationMs,
    durableRunIds: [...durableRunIds],
    problems,
  };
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
