import type { JsonObject } from "@future-agi/omega-core";
import { describeModel, modelFor, type ModelChoice, type NightshiftConfig } from "../config/nightshift.js";
import type { TirionBudget } from "../gatekeeper/budget.js";
import type { SagaStep } from "../saga/saga.js";
import { tirionStep } from "../tirion/step.js";
import type { JobContext } from "../worker/process.js";
import type { Job } from "./job.js";

/** A job that runs Tirion headless as one agent (fixer, mapper, ...) in a worktree. */
export const TIRION_JOB_TYPE = "tirion";

export interface TirionJobPayload {
  readonly agent: string;
  readonly worktree: string;
  readonly promptFile: string;
  readonly timeoutSec: number | undefined;
}

const nonBlank = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";

export function parseTirionPayload(payload: JsonObject): TirionJobPayload {
  const { agent = "fixer", worktree, prompt_file: promptFile, timeout_sec: timeoutSec } = payload;
  if (!nonBlank(agent)) throw new Error("tirion job: payload.agent must be a non-blank string");
  if (!nonBlank(worktree)) throw new Error("tirion job: payload.worktree must be a non-blank string");
  if (!nonBlank(promptFile)) throw new Error("tirion job: payload.prompt_file must be a non-blank string");
  if (timeoutSec !== undefined && (typeof timeoutSec !== "number" || !Number.isInteger(timeoutSec) || timeoutSec <= 0)) {
    throw new Error("tirion job: payload.timeout_sec must be a positive integer");
  }
  return { agent, worktree, promptFile, timeoutSec };
}

export interface ModelSelection {
  readonly choice: ModelChoice;
  /** True when the job has been limited for at least `limits.maxWaitMs` and runs on the fallback. */
  readonly fallback: boolean;
  /** True when the max wait elapsed, but the fallback budget was already spent. */
  readonly fallbackExhausted?: boolean;
}

export function selectModel(
  config: NightshiftConfig,
  agent: string,
  context: JobContext,
  fallbackBudget?: Pick<TirionBudget, "hasRoom">,
): ModelSelection {
  const configured = modelFor(config, agent);
  const limitedFor = context.limitedSince === undefined ? undefined : context.now - context.limitedSince;
  if (limitedFor !== undefined && limitedFor >= config.limits.maxWaitMs) {
    if (fallbackBudget !== undefined && !fallbackBudget.hasRoom()) {
      return { choice: configured, fallback: false, fallbackExhausted: true };
    }
    return { choice: config.models.fallback, fallback: true };
  }
  return { choice: configured, fallback: false };
}

export interface TirionJobOptions {
  readonly config: NightshiftConfig;
  /** Where running steps record their process group (outside any worktree). */
  readonly stateDir: string;
  readonly fallbackBudget?: TirionBudget;
  readonly bin?: string;
  readonly log?: (message: string) => void;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
}

const minutes = (ms: number): string => `${Math.round(ms / 60_000)} min`;

/** The saga for a tirion job: one Tirion step on the agent's model (or the fallback, logged). */
export function tirionJob(job: Job, context: JobContext, options: TirionJobOptions): SagaStep[] {
  const payload = parseTirionPayload(job.payload);
  const selection = selectModel(options.config, payload.agent, context, options.fallbackBudget);
  const { choice, fallback, fallbackExhausted } = selection;
  if (fallbackExhausted && options.fallbackBudget !== undefined) {
    options.log?.(
      `job ${job.step_id}: fallback budget used up (${options.fallbackBudget.used()}/${options.fallbackBudget.max}), waiting for the Claude limit to reset`,
    );
  }
  if (fallback && context.limitedSince !== undefined) {
    options.log?.(
      `job ${job.step_id} limited since ${new Date(context.limitedSince).toISOString()} ` +
        `(${minutes(context.now - context.limitedSince)}, max wait ${minutes(options.config.limits.maxWaitMs)}): ` +
        `running ${payload.agent} on fallback model ${describeModel(choice)} instead of ${describeModel(modelFor(options.config, payload.agent))}`,
    );
  }
  const inner = tirionStep({
    stepId: payload.agent,
    worktree: payload.worktree,
    promptFile: payload.promptFile,
    stateDir: options.stateDir,
    providerProfile: choice.profile,
    baseModel: choice.model,
    defaultLimitWaitMs: options.config.limits.defaultWaitMs,
    ...(payload.timeoutSec === undefined ? {} : { timeoutSec: payload.timeoutSec }),
    ...(options.bin === undefined ? {} : { bin: options.bin }),
    ...(options.log === undefined ? {} : { log: options.log }),
    ...(options.sleep === undefined ? {} : { sleep: options.sleep }),
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  if (!fallback || options.fallbackBudget === undefined) return [inner];
  const fallbackBudget = options.fallbackBudget;
  return [
    {
      ...inner,
      run: async (stepContext) => {
        const taken = await fallbackBudget.take(`${job.step_id} ${payload.agent}`);
        if (!taken) {
          options.log?.(
            `job ${job.step_id}: fallback budget used up (${fallbackBudget.used()}/${fallbackBudget.max}), waiting for the Claude limit to reset`,
          );
          const configured = modelFor(options.config, payload.agent);
          return tirionStep({
            stepId: payload.agent,
            worktree: payload.worktree,
            promptFile: payload.promptFile,
            stateDir: options.stateDir,
            providerProfile: configured.profile,
            baseModel: configured.model,
            defaultLimitWaitMs: options.config.limits.defaultWaitMs,
            ...(payload.timeoutSec === undefined ? {} : { timeoutSec: payload.timeoutSec }),
            ...(options.bin === undefined ? {} : { bin: options.bin }),
            ...(options.log === undefined ? {} : { log: options.log }),
            ...(options.sleep === undefined ? {} : { sleep: options.sleep }),
            ...(options.now === undefined ? {} : { now: options.now }),
          }).run(stepContext);
        }
        return inner.run(stepContext);
      },
    },
  ];
}
