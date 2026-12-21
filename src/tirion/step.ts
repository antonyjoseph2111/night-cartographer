import { sleep as realSleep } from "../jobs/echo-steps.js";
import { StepParked, type SagaStep } from "../saga/saga.js";
import { killRecordedGroup, pidFilePath } from "./process-group.js";
import {
  TIRION_DEFAULTS,
  buildTirionArgs,
  decideTirionOutcome,
  retryDelayMs,
  sessionIdFrom,
  toStepResult,
} from "./result.js";
import { defaultTirionRunner, type TirionRunner } from "./runner.js";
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
  /** `ask` runs Tirion read-only. */
  readonly mode?: "ask";
  readonly timeoutSec?: number;
  readonly providerProfile?: string;
  readonly baseModel?: string;
  /** Runs in total when Tirion exits 75 (connection lost). */
  readonly maxAttempts?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly retryDelayMs?: (attempt: number) => number;
  readonly signal?: AbortSignal;
  readonly log?: (message: string) => void;
  /** How long to wait on a usage limit when Tirion reports no reset time. Default 15 minutes. */
  readonly defaultLimitWaitMs?: number;
  readonly now?: () => number;
  /** How the Tirion process is run. Default: an Omega subagent session in its own process group. */
  readonly runner?: TirionRunner;
  /** Extra environment for the Tirion process. */
  readonly env?: Readonly<Record<string, string>>;
  /** Called with each run's Omega session id, when it has one. */
  readonly onSession?: (omegaSessionId: string) => void;
}

export const DEFAULT_LIMIT_WAIT_MS = 15 * 60_000;

/** A Tirion run stopped by a usage or rate limit. The saga parks the step until `resumeAt`. */
export class TirionLimited extends StepParked {
  constructor(
    readonly stepId: string,
    readonly reason: string,
    resumeAt: number,
    /** True when `resumeAt` is the reset time Tirion reported, false for the default wait. */
    readonly reportedReset: boolean,
    /** The `profile/model` that hit the limit, when known. */
    readonly model?: string,
  ) {
    super(
      `${stepId}: usage limit: ${reason}`,
      resumeAt,
      reportedReset ? "reset time reported by tirion" : "no reset time reported, default wait",
    );
    this.name = "TirionLimited";
  }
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
  const now = options.now ?? Date.now;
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
        ...(options.mode === undefined ? {} : { mode: options.mode }),
      });
      const runner = options.runner ?? defaultTirionRunner();
      const timeoutSec = options.timeoutSec ?? TIRION_DEFAULTS.timeoutSec;
      for (let attempt = 1; ; attempt++) {
        const run = await runner({
          bin: options.bin ?? TIRION_DEFAULTS.bin,
          args,
          pidFile: pidFilePath(options.stateDir, idempotencyKey),
          task: `${options.stepId} (${idempotencyKey}) in ${options.worktree}`,
          // Tirion stops itself at --timeout; this is the backstop past it
          timeoutMs: (timeoutSec + 60) * 1000,
          ...(options.env === undefined ? {} : { env: options.env }),
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        });
        if (run.omegaSessionId !== undefined) options.onSession?.(run.omegaSessionId);
        const at = now();
        const decision = decideTirionOutcome(run, at);
        if (decision.kind === "succeeded") return toStepResult(decision.result, attempt);
        if (decision.kind === "limited") {
          const resumeAt = decision.resetAt ?? at + (options.defaultLimitWaitMs ?? DEFAULT_LIMIT_WAIT_MS);
          const model = `${options.providerProfile ?? TIRION_DEFAULTS.providerProfile}/${options.baseModel ?? TIRION_DEFAULTS.baseModel}`;
          throw new TirionLimited(options.stepId, decision.reason, resumeAt, decision.resetAt !== undefined, model);
        }
        if (decision.kind === "failed" || attempt >= maxAttempts) {
          throw new Error(`${options.stepId}: ${decision.reason} (attempt ${attempt} of ${maxAttempts})`);
        }
        options.log?.(`${options.stepId}: ${decision.reason}; retrying (attempt ${attempt + 1} of ${maxAttempts})`);
        await wait(delay(attempt));
      }
    },
    compensate: ({ idempotencyKey, afterWait }) => {
      const killed = killRecordedGroup(pidFilePath(options.stateDir, idempotencyKey));
      resetWorktree(options.worktree);
      options.log?.(
        afterWait
          ? `${options.stepId}: carrying on after the wait, from a clean ${options.worktree}`
          : `${options.stepId}: compensated (${killed ? "killed leftover tirion group, " : ""}reset and cleaned ${options.worktree})`,
      );
    },
  };
}
