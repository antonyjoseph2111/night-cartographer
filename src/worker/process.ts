import type { OmegaDurableTaskJournalStore, WorkQueue } from "@future-agi/omega-core";
import { jobFromItem, type Job } from "../jobs/job.js";
import { JOB_LEASE_MS } from "../jobs/queue.js";
import { runSaga, type SagaStep } from "../saga/saga.js";
import { heartbeatIntervalMs, startHeartbeat, type HeartbeatTimers } from "./heartbeat.js";

/** Builds the saga steps for one job type. */
export type JobHandler = (job: Job) => readonly SagaStep[];

export interface ProcessDeps {
  readonly queue: WorkQueue;
  readonly journal: OmegaDurableTaskJournalStore;
  readonly handlers: Readonly<Record<string, JobHandler>>;
  readonly workerId: string;
  readonly log?: (message: string) => void;
  /** How often to renew a running job's lease. Defaults to a third of the job lease. */
  readonly heartbeatMs?: number;
  readonly timers?: HeartbeatTimers;
}

export type ProcessOutcome =
  | { readonly kind: "idle" }
  | { readonly kind: "done"; readonly jobId: string; readonly compensated: readonly string[]; readonly replayed: number }
  | { readonly kind: "failed"; readonly jobId: string; readonly error: string };

/** The saga epoch a job runs in. One epoch per job: a resumed job continues the same epoch. */
export const JOB_EPOCH_ID = "epoch-1";

export function describeOutcome(outcome: ProcessOutcome): string {
  switch (outcome.kind) {
    case "idle":
      return "idle";
    case "done":
      return `job ${outcome.jobId} done (replayed ${outcome.replayed}, compensated [${outcome.compensated.join(", ")}])`;
    case "failed":
      return `job ${outcome.jobId} failed: ${outcome.error}`;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Leases the next job, runs its saga and settles the lease. Failures are permanent for now: a
 * failed journal step cannot be re-run under the same epoch.
 */
export async function processNextJob(deps: ProcessDeps): Promise<ProcessOutcome> {
  const lease = deps.queue.lease(deps.workerId);
  if (lease === undefined) return { kind: "idle" };
  const jobId = lease.item.idempotencyKey;
  const heartbeat = startHeartbeat(
    deps.queue,
    lease.leaseId,
    deps.heartbeatMs ?? heartbeatIntervalMs(JOB_LEASE_MS),
    deps.log,
    deps.timers,
  );
  const fail = (error: string): ProcessOutcome => {
    try {
      deps.queue.fail(lease.leaseId, error, { retryable: false });
    } catch (settleError) {
      // The lease is gone (expired and taken back): the queue already owns the item again.
      return { kind: "failed", jobId, error: `${error}; lease lost: ${errorMessage(settleError)}` };
    }
    return { kind: "failed", jobId, error };
  };
  try {
    const job = jobFromItem(lease.item);
    const handler = deps.handlers[job.type];
    if (handler === undefined) return fail(`no handler for job type ${job.type}`);
    deps.log?.(`job ${jobId} (${job.type}) leased`);
    const { receipt, compensated } = await runSaga({
      taskId: job.step_id,
      epochId: JOB_EPOCH_ID,
      steps: handler(job),
      journal: deps.journal,
    });
    if (receipt.status !== "succeeded") {
      return fail(receipt.steps.find((step) => step.status === "failed")?.error ?? "saga failed");
    }
    const replayed = receipt.counts.replayed;
    deps.queue.complete(lease.leaseId, { result: { steps: receipt.counts.total, replayed, compensated: [...compensated] } });
    return { kind: "done", jobId, compensated, replayed };
  } catch (error) {
    return fail(errorMessage(error));
  } finally {
    heartbeat.stop();
  }
}

export interface DrainOptions {
  readonly exitWhenIdle: boolean;
  readonly pollMs: number;
  readonly sleep: (ms: number) => Promise<void>;
}

/** Processes jobs until the queue is idle (with `exitWhenIdle`), else forever. */
export async function drainQueue(deps: ProcessDeps, options: DrainOptions): Promise<ProcessOutcome[]> {
  const outcomes: ProcessOutcome[] = [];
  for (;;) {
    const outcome = await processNextJob(deps);
    if (outcome.kind === "idle") {
      if (options.exitWhenIdle) return outcomes;
      await options.sleep(options.pollMs);
      continue;
    }
    deps.log?.(describeOutcome(outcome));
    outcomes.push(outcome);
  }
}
