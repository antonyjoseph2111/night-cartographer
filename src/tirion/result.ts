import type { JsonObject, JsonValue } from "@future-agi/omega-core";
import { detectLimit } from "./limits.js";

/** Tirion exit code for "connection lost": the provider was unreachable; the same command is safe to run again. */
export const TIRION_EXIT_RETRYABLE = 75;

/** The fields of Tirion's `--format result-json` record this project uses. */
export interface TirionResult {
  readonly exitCode: number;
  readonly exitClassification: string;
  readonly sessionId: string;
  readonly finalText: string | null;
}

export type TirionDecision =
  | { readonly kind: "succeeded"; readonly result: TirionResult }
  | { readonly kind: "retry"; readonly reason: string }
  /** Stopped by a provider usage or rate limit: not a failure, the job waits and runs again. */
  | { readonly kind: "limited"; readonly reason: string; readonly resetAt: number | undefined }
  | { readonly kind: "failed"; readonly reason: string };

export interface ProcessExit {
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly stdout: string;
  readonly stderr?: string;
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const stringField = (json: JsonObject, key: string): string | undefined =>
  typeof json[key] === "string" ? (json[key] as string) : undefined;

/** The last stdout line that parses as a JSON object, or undefined. */
export function parseResultJson(stdout: string): JsonObject | undefined {
  const lines = stdout.split("\n").map((line) => line.trim()).filter((line) => line !== "");
  for (const line of lines.reverse()) {
    try {
      const value: unknown = JSON.parse(line);
      if (isObject(value)) return value;
    } catch {
      // not JSON: keep looking
    }
  }
  return undefined;
}

/**
 * Decides what a finished Tirion process means: success, a usage/rate limit (checked before exit 75,
 * since a limit that outlasted Tirion's own retries can surface as a lost connection), safe retry
 * (exit 75), or failure.
 */
export function decideTirionOutcome(exit: ProcessExit, now: number = Date.now()): TirionDecision {
  const json = parseResultJson(exit.stdout);
  const detail = (json && stringField(json, "error")) ?? "no error message";
  const limit = detectLimit({ exitCode: exit.exitCode, json, stderr: exit.stderr ?? "" }, now);
  if (limit !== undefined) return { kind: "limited", reason: limit.reason, resetAt: limit.resetAt };
  if (exit.exitCode === TIRION_EXIT_RETRYABLE) return { kind: "retry", reason: `tirion lost its connection (exit 75): ${detail}` };
  if (exit.exitCode === null) return { kind: "failed", reason: `tirion was killed by ${exit.signal ?? "an unknown signal"}` };
  if (exit.exitCode !== 0) return { kind: "failed", reason: `tirion exited ${exit.exitCode}: ${detail}` };
  if (json === undefined) return { kind: "failed", reason: "tirion exited 0 but printed no result JSON" };
  const sessionId = stringField(json, "session_id");
  if (sessionId === undefined) return { kind: "failed", reason: "tirion result JSON has no session_id" };
  return {
    kind: "succeeded",
    result: {
      exitCode: 0,
      exitClassification: stringField(json, "exit_classification") ?? "unknown",
      sessionId,
      finalText: stringField(json, "final_text") ?? null,
    },
  };
}

/** The JSON a tirion saga step journals as its result. */
export function toStepResult(result: TirionResult, attempts: number): JsonObject {
  return {
    session_id: result.sessionId,
    exit_classification: result.exitClassification,
    final_text: result.finalText,
    exit_code: result.exitCode,
    attempts,
  };
}

/** The session id an earlier step journaled, for a `--resume` repair round. */
export function sessionIdFrom(priorResults: Readonly<Record<string, JsonValue>>, stepId: string): string {
  const prior = priorResults[stepId];
  const sessionId = isObject(prior) ? prior["session_id"] : undefined;
  if (typeof sessionId !== "string" || sessionId === "") throw new Error(`step ${stepId} has no session_id to resume`);
  return sessionId;
}

export interface TirionArgsInput {
  readonly promptFile: string;
  readonly worktree: string;
  readonly timeoutSec: number;
  readonly providerProfile: string;
  readonly baseModel: string;
  readonly resumeSessionId?: string;
  /** `ask` is Tirion's read-only mode. */
  readonly mode?: "ask";
}

export const TIRION_DEFAULTS = {
  bin: "tirion",
  timeoutSec: 1200,
  providerProfile: "google",
  baseModel: "gemini-3.8-flash",
  maxAttempts: 3,
} as const;

/**
 * The headless Tirion command line. `--in-process` keeps the session in the spawned process rather
 * than the background service, so killing the process group really stops the run.
 */
export function buildTirionArgs(input: TirionArgsInput): string[] {
  return [
    ...(input.resumeSessionId === undefined ? [] : ["--resume", input.resumeSessionId]),
    "--prompt",
    `@${input.promptFile}`,
    "--cd",
    input.worktree,
    "--format",
    "result-json",
    "--prompt-permission-mode",
    "fail-on-ask",
    "--timeout",
    String(input.timeoutSec),
    "--build-provider-profile",
    input.providerProfile,
    "--build-base-model",
    input.baseModel,
    "--in-process",
    ...(input.mode === undefined ? [] : ["--mode", input.mode]),
  ];
}

/** Backoff before retrying after exit 75: 5 s, 10 s, 20 s, capped at 30 s. */
export function retryDelayMs(attempt: number): number {
  return Math.min(30_000, 5_000 * 2 ** Math.max(0, attempt - 1));
}
