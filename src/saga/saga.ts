import { planOmegaDurableTaskRecovery, runOmegaDurableTaskEpoch } from "@future-agi/omega-core";
import type {
  JsonValue,
  OmegaDurableTaskEpochReceipt,
  OmegaDurableTaskJournalStore,
  OmegaDurableTaskRecoveryPlan,
  OmegaDurableTaskStepDefinition,
} from "@future-agi/omega-core";

/** What a step's `run` and `compensate` are given. */
export interface StepContext {
  readonly stepId: string;
  /** The key the step is journaled under; stable across re-runs. */
  readonly idempotencyKey: string;
  /** Results of the earlier steps in this run, by step id (given to `run` only). */
  readonly priorResults?: Readonly<Record<string, JsonValue>>;
}

/** A journaled side-effect step and the compensation that undoes a partial run of it. */
export interface SagaStep {
  readonly stepId: string;
  run(context: StepContext): Promise<JsonValue> | JsonValue;
  /** Must be idempotent: it may run again if the process dies during compensation. */
  compensate(context: StepContext): Promise<void> | void;
}

export interface SagaInput {
  readonly taskId: string;
  readonly epochId: string;
  readonly steps: readonly SagaStep[];
  readonly journal: OmegaDurableTaskJournalStore;
}

export interface SagaResult {
  readonly receipt: OmegaDurableTaskEpochReceipt;
  /** Steps that were found `started` with no result and were compensated before re-running. */
  readonly compensated: readonly string[];
}

/** Maps saga steps to Omega durable-task `activity` steps (replayed from the journal once succeeded). */
export function toOmegaSteps(steps: readonly SagaStep[]): OmegaDurableTaskStepDefinition[] {
  return steps.map((step) => ({
    stepId: step.stepId,
    stepKind: "activity",
    handler: async ({ stepId, idempotencyKey, priorResults }) => ({
      result: await step.run({ stepId, idempotencyKey, priorResults }),
    }),
  }));
}

/** The steps a recovery plan found started with no result, with their journal keys. */
export function interruptedSteps(plan: OmegaDurableTaskRecoveryPlan): StepContext[] {
  const unsafe = new Set(plan.unsafeStartedStepIds);
  return plan.steps
    .filter((step) => unsafe.has(step.stepId))
    .map((step) => ({ stepId: step.stepId, idempotencyKey: step.idempotencyKey }));
}

function stepById(steps: readonly SagaStep[], stepId: string): SagaStep {
  const step = steps.find((candidate) => candidate.stepId === stepId);
  if (step === undefined) throw new Error(`journal names step ${stepId}, which this saga does not define`);
  return step;
}

/**
 * Runs (or resumes) a saga (Omega durable-task journal, cookbook recipe 42). Each step is journaled
 * `started` before it runs. Succeeded steps replay from the journal. A step still `started` with no
 * result is compensated, then run again under the same idempotency key.
 *
 * Assumes the caller is the only driver of this task: any `started` step belongs to a dead process
 * (`staleAfterMs: 0`). The worker guarantees this by running one worker per queue.
 */
export async function runSaga(input: SagaInput): Promise<SagaResult> {
  const { taskId, epochId, steps, journal } = input;
  const plan = await planOmegaDurableTaskRecovery({
    taskId,
    epochId,
    journal,
    expectedStepIds: steps.map((step) => step.stepId),
    staleAfterMs: 0,
  });
  const interrupted = interruptedSteps(plan);
  for (const step of interrupted) await stepById(steps, step.stepId).compensate(step);
  const receipt = await runOmegaDurableTaskEpoch({
    taskId,
    epochId,
    steps: toOmegaSteps(steps),
    journal,
    takeOverStepIds: interrupted.map((step) => step.stepId),
  });
  return { receipt, compensated: interrupted.map((step) => step.stepId) };
}
