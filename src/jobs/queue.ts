import { createWorkQueue } from "@future-agi/omega-core";
import type { EnqueueWorkResult, WorkQueue, WorkQueueItem } from "@future-agi/omega-core";
import { toEnqueueInput, type Job } from "./job.js";

/** Lease visibility for a job. Must stay above the longest job (later: above the Tirion timeout). */
export const JOB_LEASE_MS = 60_000;

export interface OpenJobQueueOptions {
  /** JSONL event log. Omit for an in-memory queue (tests). */
  readonly filePath?: string;
  readonly now?: () => number;
  readonly leaseVisibilityMs?: number;
}

/** Opens the durable job queue (Omega `createWorkQueue`, cookbook recipe 43), replaying its log. */
export function openJobQueue(options: OpenJobQueueOptions = {}): WorkQueue {
  return createWorkQueue({
    ...(options.filePath === undefined ? {} : { filePath: options.filePath }),
    ...(options.now === undefined ? {} : { now: options.now }),
    leaseVisibilityMs: options.leaseVisibilityMs ?? JOB_LEASE_MS,
  });
}

/** Submits a job. A second submission with the same step_id returns the existing item (`deduped`). */
export function submitJob(queue: WorkQueue, job: Job): EnqueueWorkResult {
  return queue.enqueue(toEnqueueInput(job));
}

/**
 * The instant to sweep leases at when a worker starts: late enough that every lease granted
 * before `now` counts as expired.
 */
export function startupSweepInstant(now: number, leaseVisibilityMs: number = JOB_LEASE_MS): number {
  return now + leaseVisibilityMs + 1;
}

/**
 * Returns every lease held before startup to the queue at once, instead of waiting out its
 * visibility timeout. Safe only with a single worker per queue: any lease that exists when the
 * worker starts belongs to a worker that is gone.
 */
export function recoverStaleWork(
  queue: WorkQueue,
  now: number,
  leaseVisibilityMs: number = JOB_LEASE_MS,
): readonly WorkQueueItem[] {
  return queue.expireLeases({ now: startupSweepInstant(now, leaseVisibilityMs) });
}
