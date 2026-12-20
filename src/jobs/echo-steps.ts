import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { SagaStep } from "../saga/saga.js";
import type { Job } from "./job.js";

/** Demo job type: five slow steps, each writing one line to an effect log. No model calls. */
export const ECHO_STEPS_TYPE = "echo-steps";
export const ECHO_STEP_IDS: readonly string[] = ["step-1", "step-2", "step-3", "step-4", "step-5"];

/** One side effect in the effect log. */
export interface EffectLine {
  readonly jobId: string;
  readonly stepId: string;
  readonly idempotencyKey: string;
}

export function formatEffectLine(effect: EffectLine): string {
  return `${JSON.stringify(effect)}\n`;
}

export function parseEffectLines(content: string): EffectLine[] {
  return content
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as EffectLine);
}

/** The log content with every effect of one step attempt (by idempotency key) removed. */
export function withoutEffectsOf(content: string, idempotencyKey: string): string {
  return parseEffectLines(content)
    .filter((effect) => effect.idempotencyKey !== idempotencyKey)
    .map((effect) => formatEffectLine(effect))
    .join("");
}

export function demoJob(jobId: string): Job {
  return { type: ECHO_STEPS_TYPE, repo: "demo", payload: { steps: ECHO_STEP_IDS.length }, step_id: jobId };
}

export function readEffectLog(path: string): string {
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

function replaceFile(path: string, content: string): void {
  const temp = `${path}.tmp`;
  writeFileSync(temp, content);
  renameSync(temp, path);
}

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export interface EchoStepsOptions {
  readonly logPath: string;
  readonly stepMs: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly log?: (message: string) => void;
}

/** The echo-steps saga: each step waits `stepMs`, then appends its effect line. */
export function echoSteps(job: Job, options: EchoStepsOptions): SagaStep[] {
  const wait = options.sleep ?? sleep;
  const jobId = job.step_id;
  return ECHO_STEP_IDS.map((stepId) => ({
    stepId,
    run: async ({ idempotencyKey }) => {
      await wait(options.stepMs);
      appendFileSync(options.logPath, formatEffectLine({ jobId, stepId, idempotencyKey }));
      options.log?.(`${jobId} ${stepId} done`);
      return { jobId, stepId };
    },
    compensate: ({ idempotencyKey }) => {
      const before = readEffectLog(options.logPath);
      const after = withoutEffectsOf(before, idempotencyKey);
      if (after !== before) replaceFile(options.logPath, after);
      const removed = parseEffectLines(before).length - parseEffectLines(after).length;
      options.log?.(`${jobId} ${stepId} interrupted: compensated (${removed} partial effect(s) removed), re-running`);
    },
  }));
}
