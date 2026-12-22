import type { WorkQueue } from "@future-agi/omega-core";

/** Renew three times per lease window, so one late tick never loses the lease. */
export function heartbeatIntervalMs(leaseVisibilityMs: number): number {
  return Math.max(1, Math.floor(leaseVisibilityMs / 3));
}

export interface Heartbeat {
  stop(): void;
  /** Records real step progress, distinct from lease-renewal liveness heartbeats. */
  recordProgress(step?: string): void;
  /** Epoch ms of the last recorded progress (starts at heartbeat creation). */
  readonly lastProgressAt: number;
  /** Label of the most recent step passed to `recordProgress`, if any. */
  readonly currentStep: string | undefined;
  /** True when no progress has been recorded for at least `stallAfterMs`. */
  isStalled(stallAfterMs: number, now?: number): boolean;
  /** Set once a renewal was refused (the lease expired or was taken); the job must not settle. */
  readonly lostReason: string | undefined;
}

export interface HeartbeatTimers {
  readonly setInterval: (callback: () => void, ms: number) => unknown;
  readonly clearInterval: (handle: unknown) => void;
}

const realTimers: HeartbeatTimers = {
  setInterval: (callback, ms) => setInterval(callback, ms),
  clearInterval: (handle) => clearInterval(handle as NodeJS.Timeout),
};

/** Renews a lease every `intervalMs` until stopped, while tracking step progress separately from liveness. */
export function startHeartbeat(
  queue: WorkQueue,
  leaseId: string,
  intervalMs: number,
  log?: (message: string) => void,
  timers: HeartbeatTimers = realTimers,
  now: () => number = Date.now,
): Heartbeat {
  let lostReason: string | undefined;
  let lastProgressAt = now();
  let currentStep: string | undefined;
  const handle = timers.setInterval(() => {
    try {
      queue.renewLease(leaseId);
    } catch (error) {
      lostReason = error instanceof Error ? error.message : String(error);
      log?.(`lease ${leaseId} lost: ${lostReason}`);
      timers.clearInterval(handle);
    }
  }, intervalMs);
  return {
    stop: () => timers.clearInterval(handle),
    recordProgress: (step?: string) => {
      lastProgressAt = now();
      if (step !== undefined) currentStep = step;
    },
    get lastProgressAt() {
      return lastProgressAt;
    },
    get currentStep() {
      return currentStep;
    },
    isStalled: (stallAfterMs: number, at: number = now()) => at - lastProgressAt >= stallAfterMs,
    get lostReason() {
      return lostReason;
    },
  };
}
