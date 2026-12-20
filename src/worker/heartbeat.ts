import type { WorkQueue } from "@future-agi/omega-core";

/** Renew three times per lease window, so one late tick never loses the lease. */
export function heartbeatIntervalMs(leaseVisibilityMs: number): number {
  return Math.max(1, Math.floor(leaseVisibilityMs / 3));
}

export interface Heartbeat {
  stop(): void;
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

/** Renews a lease every `intervalMs` until stopped, so a long job keeps it. */
export function startHeartbeat(
  queue: WorkQueue,
  leaseId: string,
  intervalMs: number,
  log?: (message: string) => void,
  timers: HeartbeatTimers = realTimers,
): Heartbeat {
  let lostReason: string | undefined;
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
    get lostReason() {
      return lostReason;
    },
  };
}
