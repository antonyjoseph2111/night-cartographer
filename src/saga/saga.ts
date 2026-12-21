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
  /** Given to `compensate` when the step stopped to wait (`StepParked`), rather than being cut off. */
  readonly afterWait?: boolean;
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

/**
 * Thrown by a step's `run` when it cannot finish now but has not failed (for example a usage limit).
 * The saga stops without journaling a failure: the step stays `started`, as if the process had died,
 * so the next run of the saga compensates it and runs it again under the same idempotency key, while
 * earlier steps replay from the journal. `runSaga` notes the wait in the journal, so that run does not
 * report it as something undone, then rethrows it.
 */
export type ParkWaitKind = "limit" | "hold" | "gate";

export class StepParked extends Error {
  readonly waitKind: ParkWaitKind;

  constructor(
    message: string,
    /** Epoch ms before which running the step again is pointless. */
    readonly resumeAt: number,
    /** Says where `resumeAt` came from, for the log. */
    readonly resumeNote = "step asked to wait",
    /**
     * True for a provider usage limit (the worker caps the wait and later switches to a fallback model);
     * false for any other wait, such as a spent budget, which simply waits until `resumeAt`.
     */
    readonly countsAsLimit = true,
    waitKind?: ParkWaitKind,
  ) {
    super(message);
    this.name = "StepParked";
    this.waitKind = waitKind ?? (countsAsLimit ? "limit" : "hold");
  }
}

export interface SagaResult {
  readonly receipt: OmegaDurableTaskEpochReceipt;
  /** Steps a dead driver left half done, compensated before re-running. A step that only waited is not one. */
  readonly compensated: readonly string[];
}

/** A promise that never settles: a parked step's journal record must stay `started`. */
const never = (): Promise<never> => new Promise<never>(() => undefined);

/**
 * Maps saga steps to Omega durable-task `activity` steps (replayed from the journal once succeeded).
 * A step that throws `StepParked` is reported to `onPark` and its handler never settles.
 */
export function toOmegaSteps(steps: readonly SagaStep[], onPark?: (parked: StepParked) => void): OmegaDurableTaskStepDefinition[] {
  return steps.map((step) => ({
    stepId: step.stepId,
    stepKind: "activity",
    handler: async ({ stepId, idempotencyKey, priorResults }) => {
      try {
        return { result: await step.run({ stepId, idempotencyKey, priorResults }) };
      } catch (error) {
        if (onPark === undefined || !(error instanceof StepParked)) throw error;
        onPark(error);
        return never();
      }
    },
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

// A parked step and one a dead driver was running look alike: both are `started`. The note of a wait is
// keyed by the record of that one run of the step, so a later run that is cut off has none.
const waitsTaskId = (taskId: string): string => `waits:${taskId}`;
const waitKey = (record: { readonly fingerprint: string }): string => `wait:${record.fingerprint}`;

/** Notes that the running step stopped to wait, with what had been compensated before it did. */
async function noteWait({ taskId, epochId, journal }: SagaInput, compensated: readonly string[]): Promise<void> {
  for (const record of await journal.list({ taskId, epochId, status: "started" })) {
    await journal.save({
      taskId: waitsTaskId(taskId),
      epochId,
      stepId: record.stepId,
      idempotencyKey: waitKey(record),
      stepKind: "compute",
      status: "succeeded",
      result: { compensated: [...compensated] },
    });
  }
}

/** Compensates a step left `started`; returns the steps to report as compensated because of it. */
async function recover(step: StepContext, { steps, journal }: SagaInput): Promise<string[]> {
  const record = await journal.get(step.idempotencyKey);
  const wait = record === undefined ? undefined : await journal.get(waitKey(record));
  await stepById(steps, step.stepId).compensate(wait === undefined ? step : { ...step, afterWait: true });
  if (wait === undefined) return [step.stepId];
  const earlier = (wait.result as { compensated?: unknown } | undefined)?.compensated;
  return Array.isArray(earlier) ? earlier.filter((id): id is string => typeof id === "string") : [];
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
  const found = new Set<string>();
  for (const step of interrupted) for (const id of await recover(step, input)) found.add(id);
  const compensated = [...found];
  let park: (parked: StepParked) => void = () => undefined;
  const parked = new Promise<never>((_, reject) => (park = reject));
  // A parked step leaves the epoch pending for good; the race rejects as soon as it parks.
  const epoch = runOmegaDurableTaskEpoch({
    taskId,
    epochId,
    steps: toOmegaSteps(steps, park),
    journal,
    takeOverStepIds: interrupted.map((step) => step.stepId),
  });
  try {
    return { receipt: await Promise.race([epoch, parked]), compensated };
  } catch (error) {
    if (error instanceof StepParked) await noteWait(input, compensated);
    throw error;
  }
}
