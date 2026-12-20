import { mkdirSync } from "node:fs";
import { FileOmegaDurableTaskJournalStore } from "@future-agi/omega-core";
import { ECHO_STEPS_TYPE, demoJob, echoSteps, sleep } from "../jobs/echo-steps.js";
import { openJobQueue, recoverStaleWork, submitJob } from "../jobs/queue.js";
import { journalPath, queuePath } from "../paths.js";
import type { WorkerArgs } from "./args.js";
import { drainQueue, type ProcessOutcome } from "./process.js";

/**
 * The worker: open the queue, return leases left by a dead worker at once, optionally submit the
 * demo job, then drain. One worker per data dir.
 */
export async function runWorker(args: WorkerArgs, log: (message: string) => void = console.log): Promise<ProcessOutcome[]> {
  mkdirSync(args.dataDir, { recursive: true });
  const queue = openJobQueue({ filePath: queuePath(args.dataDir) });
  try {
    for (const item of recoverStaleWork(queue, Date.now())) {
      log(`recovered stale job ${item.idempotencyKey}: ${item.state} (attempts ${item.attempts})`);
    }
    if (args.demoJobId !== undefined) {
      const { deduped } = submitJob(queue, demoJob(args.demoJobId));
      log(`demo job ${args.demoJobId} ${deduped ? "already submitted (deduped)" : "submitted"}`);
    }
    const handlers = {
      [ECHO_STEPS_TYPE]: (job: Parameters<typeof echoSteps>[0]) =>
        echoSteps(job, { logPath: args.logPath, stepMs: args.stepMs, log }),
    };
    return await drainQueue(
      { queue, journal: new FileOmegaDurableTaskJournalStore(journalPath(args.dataDir)), handlers, workerId: `worker-${process.pid}`, log },
      { exitWhenIdle: args.exitWhenIdle, pollMs: args.pollMs, sleep },
    );
  } finally {
    queue.close?.();
  }
}
