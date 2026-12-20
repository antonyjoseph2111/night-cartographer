import { sleep as realSleep } from "../jobs/echo-steps.js";
import type { SagaStep } from "../saga/saga.js";
import { killRecordedGroup, pidFilePath, runInGroup } from "./process-group.js";
import {
  TIRION_DEFAULTS,
  buildTirionArgs,
  decideTirionOutcome,
  retryDelayMs,
  sessionIdFrom,
  toStepResult,
} from "./result.js";
import { resetWorktree } from "./worktree.js";

export interface TirionStepOptions {
  readonly stepId: string;
  /** The git worktree Tirion works in (`--cd`). Compensation resets and cleans it. */
  readonly worktree: string;
  /** The task prompt, passed as `--prompt @<file>`. */
  readonly promptFile: string;
  /** Where the running step records its process group (outside the worktree). */
  readonly stateDir: string;
  /** Repair round: resume the session this earlier step journaled. */
  readonly resumeFrom?: string;
  /** Repair round: resume this session id. */
  readonly resumeSessionId?: string;
  readonly bin?: string;
  readonly timeoutSec?: number;
  readonly providerProfile?: string;
  readonly baseModel?: string;
  /** Runs in total when Tirion exits 75 (connection lost). */
  readonly maxAttempts?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly retryDelayMs?: (attempt: number) => number;
  readonly signal?: AbortSignal;
  readonly log?: (message: string) => void;
}

/**
 * A saga step that runs Tirion headless in a worktree and journals `session_id`,
 * `exit_classification` and `final_text`. Exit 75 is retried in place (the command is safe to
 * re-run). Compensation kills a process group a dead worker left running, then resets the worktree.
 */
export function tirionStep(options: TirionStepOptions): SagaStep {
  const wait = options.sleep ?? realSleep;
  const delay = options.retryDelayMs ?? retryDelayMs;
  const maxAttempts = options.maxAttempts ?? TIRION_DEFAULTS.maxAttempts;
  return {
    stepId: options.stepId,
    run: async ({ idempotencyKey, priorResults = {} }) => {
      const resumeSessionId =
        options.resumeSessionId ?? (options.resumeFrom === undefined ? undefined : sessionIdFrom(priorResults, options.resumeFrom));
      const args = buildTirionArgs({
        promptFile: options.promptFile,
        worktree: options.worktree,
        timeoutSec: options.timeoutSec ?? TIRION_DEFAULTS.timeoutSec,
        providerProfile: options.providerProfile ?? TIRION_DEFAULTS.providerProfile,
        baseModel: options.baseModel ?? TIRION_DEFAULTS.baseModel,
        ...(resumeSessionId === undefined ? {} : { resumeSessionId }),
      });
      for (let attempt = 1; ; attempt++) {
        const run = await runInGroup({
          bin: options.bin ?? TIRION_DEFAULTS.bin,
          args,
          pidFile: pidFilePath(options.stateDir, idempotencyKey),
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        });
        const decision = decideTirionOutcome(run);
        if (decision.kind === "succeeded") return toStepResult(decision.result, attempt);
        if (decision.kind === "failed" || attempt >= maxAttempts) {
          throw new Error(`${options.stepId}: ${decision.reason} (attempt ${attempt} of ${maxAttempts})`);
        }
        options.log?.(`${options.stepId}: ${decision.reason}; retrying (attempt ${attempt + 1} of ${maxAttempts})`);
        await wait(delay(attempt));
      }
    },
    compensate: ({ idempotencyKey }) => {
      const killed = killRecordedGroup(pidFilePath(options.stateDir, idempotencyKey));
      resetWorktree(options.worktree);
      options.log?.(`${options.stepId}: compensated (${killed ? "killed leftover tirion group, " : ""}reset and cleaned ${options.worktree})`);
    },
  };
}
