import type { OmegaDurableTaskJournalStore, WorkQueue, WorkQueueEvent } from "@future-agi/omega-core";
import { jobFromItem, type Job } from "../jobs/job.js";
import { JOB_LEASE_MS } from "../jobs/queue.js";
import { StepParked, runSaga, type SagaStep, type StepContext } from "../saga/saga.js";
import { heartbeatIntervalMs, startHeartbeat, type HeartbeatTimers } from "./heartbeat.js";

export interface JobContext {
  readonly now: number;
  /** When the job was first sent back to the queue on a usage limit (epoch ms), if it ever was. */
  readonly limitedSince: number | undefined;
}

/** Builds the saga steps for one job type. */
export type JobHandler = (job: Job, context: JobContext) => readonly SagaStep[];

/** Prefix of the queue `defer` reason for a limited job; how a restarted worker finds the first limit. */
export const LIMITED_REASON_PREFIX = "limited: ";

/** Prefix of the queue `defer` reason for a job held back for another reason (for example a spent budget). */
export const HELD_REASON_PREFIX = "held: ";

/** Prefix of the queue `defer` reason for a job waiting on an open PR's SonarQube quality gate. */
export const GATE_WAIT_REASON_PREFIX = "gate-wait: ";

/** Why a job must not start now, and until when. */
export interface Hold {
  readonly reason: string;
  readonly until: number;
}

/** Decides, before a job's saga runs, whether to hold it back; undefined lets it run. */
export type AdmitJob = (job: Job, now: number) => Hold | undefined;

/** Default for how long a job may stay limited before its handler switches to a fallback. */
export const DEFAULT_MAX_LIMIT_WAIT_MS = 45 * 60_000;

export interface FallbackBudgetView {
  hasRoom(): boolean;
  used(): number;
  max: number;
}

export interface ProcessDeps {
  readonly queue: WorkQueue;
  readonly journal: OmegaDurableTaskJournalStore;
  readonly handlers: Readonly<Record<string, JobHandler>>;
  readonly workerId: string;
  readonly log?: (message: string) => void;
  /** How often to renew a running job's lease. Defaults to a third of the job lease. */
  readonly heartbeatMs?: number;
  readonly timers?: HeartbeatTimers;
  readonly now?: () => number;
  /** A limited job never waits past `limitedSince + maxLimitWaitMs`, so its fallback starts on time. */
  readonly maxLimitWaitMs?: number;
  /** When exhausted, limited jobs stop falling back and wait for the primary limit to reset. */
  readonly fallbackBudget?: FallbackBudgetView;
  /** Checked after leasing a job and before its saga runs. */
  readonly admit?: AdmitJob;
  /** Called with every outcome but `idle` (the run log records them). */
  readonly onOutcome?: (outcome: ProcessOutcome) => void;
}

export type ProcessOutcome =
  | { readonly kind: "idle" }
  | { readonly kind: "done"; readonly jobId: string; readonly compensated: readonly string[]; readonly replayed: number }
  /** Not a failure: the job went back to the queue and runs again from `until`. */
  | { readonly kind: "limited"; readonly jobId: string; readonly reason: string; readonly until: number; readonly why: string }
  /** Not a failure either: held back (for example by a spent budget) and back in the queue until `until`. */
  | { readonly kind: "held"; readonly jobId: string; readonly reason: string; readonly until: number }
  /** Waiting on an external SonarQube PR gate while the worker processes other jobs. */
  | { readonly kind: "waiting"; readonly jobId: string; readonly reason: string; readonly until: number }
  | { readonly kind: "failed"; readonly jobId: string; readonly error: string };

/** The saga epoch a job runs in. One epoch per job: a resumed job continues the same epoch. */
export const JOB_EPOCH_ID = "epoch-1";

export function describeOutcome(outcome: ProcessOutcome): string {
  switch (outcome.kind) {
    case "idle":
      return "idle";
    case "done":
      return `job ${outcome.jobId} done (replayed ${outcome.replayed}, compensated [${outcome.compensated.join(", ")}])`;
    case "limited":
      return `job ${outcome.jobId} limited (${outcome.reason}); waiting until ${new Date(outcome.until).toISOString()} (${outcome.why})`;
    case "held":
      return `job ${outcome.jobId} held (${outcome.reason}); not running it until ${new Date(outcome.until).toISOString()}`;
    case "waiting":
      return `job ${outcome.jobId} waiting (${outcome.reason}); next check at ${new Date(outcome.until).toISOString()}`;
    case "failed":
      return `job ${outcome.jobId} failed: ${outcome.error}`;
  }
}

/** When an item was first deferred on a usage limit, read from the queue's durable event log. */
export function limitedSince(events: readonly WorkQueueEvent[], itemId: string): number | undefined {
  let first: number | undefined;
  for (const event of events) {
    if (event.itemId !== itemId || event.type !== "rescheduled" || !event.error?.startsWith(LIMITED_REASON_PREFIX)) continue;
    if (first === undefined || event.at < first) first = event.at;
  }
  return first;
}

export interface LimitWait {
  readonly until: number;
  readonly why: string;
}

/**
 * When a parked job runs again: at the step's resume time, capped at the end of its max limit
 * wait (counted from its first limit) while that end is still ahead — unless the fallback budget
 * is exhausted, in which case it waits for the primary limit to reset with no max wait.
 */
export function limitWait(
  parked: StepParked,
  now: number,
  since: number | undefined,
  maxWaitMs: number,
  fallbackBudget?: FallbackBudgetView,
): LimitWait {
  const { resumeAt, resumeNote } = parked;
  if (fallbackBudget !== undefined && !fallbackBudget.hasRoom()) {
    return {
      until: Math.max(now, resumeAt),
      why: `fallback budget used up (${fallbackBudget.used()}/${fallbackBudget.max}), waiting for the Claude limit to reset`,
    };
  }
  const deadline = (since ?? now) + maxWaitMs;
  if (deadline > now && resumeAt > deadline) return { until: deadline, why: "max limit wait ends then; runs on the fallback model" };
  return { until: Math.max(now, resumeAt), why: resumeNote };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Leases the next job, runs its saga and settles the lease. Failures are permanent for now: a
 * failed journal step cannot be re-run under the same epoch. A parked step (a usage limit) is not a
 * failure: the job goes back to the queue, without using a retry, until it can run again.
 */
export async function processNextJob(deps: ProcessDeps): Promise<ProcessOutcome> {
  const lease = deps.queue.lease(deps.workerId);
  if (lease === undefined) return { kind: "idle" };
  const jobId = lease.item.idempotencyKey;
  const now = deps.now ?? Date.now;
  const heartbeat = startHeartbeat(
    deps.queue,
    lease.leaseId,
    deps.heartbeatMs ?? heartbeatIntervalMs(JOB_LEASE_MS),
    deps.log,
    deps.timers,
    now,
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
  const since = limitedSince(deps.queue.listEvents(), lease.item.id);
  const hold = ({ reason, until }: Hold): ProcessOutcome => {
    const at = now();
    try {
      deps.queue.defer(lease.leaseId, `${HELD_REASON_PREFIX}${reason}`, { retryInMs: Math.max(0, until - at), now: at });
    } catch (settleError) {
      return { kind: "failed", jobId, error: `${reason}; lease lost: ${errorMessage(settleError)}` };
    }
    return { kind: "held", jobId, reason, until };
  };
  const park = (parked: StepParked): ProcessOutcome => {
    if (parked.waitKind === "gate") {
      const at = now();
      try {
        deps.queue.defer(lease.leaseId, `${GATE_WAIT_REASON_PREFIX}${parked.message}`, { retryInMs: Math.max(0, parked.resumeAt - at), now: at });
      } catch (settleError) {
        return { kind: "failed", jobId, error: `${parked.message}; lease lost: ${errorMessage(settleError)}` };
      }
      return { kind: "waiting", jobId, reason: parked.message, until: parked.resumeAt };
    }
    if (!parked.countsAsLimit) return hold({ reason: parked.message, until: parked.resumeAt });
    const at = now();
    const wait = limitWait(parked, at, since, deps.maxLimitWaitMs ?? DEFAULT_MAX_LIMIT_WAIT_MS, deps.fallbackBudget);
    if (deps.fallbackBudget !== undefined && !deps.fallbackBudget.hasRoom()) {
      deps.log?.(`job ${jobId}: ${wait.why}`);
    }
    try {
      deps.queue.defer(lease.leaseId, `${LIMITED_REASON_PREFIX}${parked.message}`, { retryInMs: wait.until - at, now: at });
    } catch (settleError) {
      return { kind: "failed", jobId, error: `${parked.message}; lease lost: ${errorMessage(settleError)}` };
    }
    return { kind: "limited", jobId, reason: parked.message, until: wait.until, why: wait.why };
  };
  try {
    const job = jobFromItem(lease.item);
    const handler = deps.handlers[job.type];
    if (handler === undefined) return fail(`no handler for job type ${job.type}`);
    const held = deps.admit?.(job, now());
    if (held !== undefined) return hold(held);
    deps.log?.(`job ${jobId} (${job.type}) leased`);
    const steps: SagaStep[] = handler(job, { now: now(), limitedSince: since }).map((step) => ({
      ...step,
      run: async (context: StepContext) => {
        heartbeat.recordProgress(step.stepId);
        return step.run(context);
      },
    }));
    const { receipt, compensated } = await runSaga({
      taskId: job.step_id,
      epochId: JOB_EPOCH_ID,
      steps,
      journal: deps.journal,
    });
    if (receipt.status !== "succeeded") {
      return fail(receipt.steps.find((step) => step.status === "failed")?.error ?? "saga failed");
    }
    const replayed = receipt.counts.replayed;
    deps.queue.complete(lease.leaseId, { result: { steps: receipt.counts.total, replayed, compensated: [...compensated] } });
    return { kind: "done", jobId, compensated, replayed };
  } catch (error) {
    return error instanceof StepParked ? park(error) : fail(errorMessage(error));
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
  const now = deps.now ?? Date.now;
  let lastZeroIdleAt: number | undefined;
  for (;;) {
    const outcome = await processNextJob(deps);
    if (outcome.kind === "idle") {
      if (options.exitWhenIdle) {
        const gateWaiting = deps.queue
          .list()
          .filter((item) => item.state === "queued" && item.lastError?.startsWith(GATE_WAIT_REASON_PREFIX));
        if (gateWaiting.length === 0) return outcomes;
        const current = now();
        const nextAt = Math.min(...gateWaiting.map((item) => item.notBefore ?? current));
        const waitMs = Math.max(0, nextAt - current);
        if (waitMs > 0) {
          lastZeroIdleAt = undefined;
          await options.sleep(waitMs);
          // Guard against frozen fake clocks in tests with noSleep.
          if (now() === current) return outcomes;
          continue;
        }
        if (lastZeroIdleAt === current) return outcomes;
        lastZeroIdleAt = current;
        continue;
      }
      await options.sleep(options.pollMs);
      continue;
    }
    lastZeroIdleAt = undefined;
    deps.log?.(describeOutcome(outcome));
    deps.onOutcome?.(outcome);
    outcomes.push(outcome);
  }
}
