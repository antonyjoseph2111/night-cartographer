import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FileOmegaDurableTaskJournalStore } from "@future-agi/omega-core";
import { loadNightshiftConfig } from "../config/nightshift.js";
import { ECHO_STEPS_TYPE, demoJob, echoSteps, sleep } from "../jobs/echo-steps.js";
import type { Job } from "../jobs/job.js";
import { openJobQueue, recoverStaleWork, submitJob } from "../jobs/queue.js";
import { TIRION_JOB_TYPE, tirionJob } from "../jobs/tirion-job.js";
import { journalPath, queuePath } from "../paths.js";
import type { WorkerArgs } from "./args.js";
import { drainQueue, type JobHandler, type ProcessOutcome } from "./process.js";

/**
 * The worker: open the queue, return leases left by a dead worker at once, optionally submit the
 * demo job, then drain. One worker per data dir.
 */
export async function runWorker(args: WorkerArgs, log: (message: string) => void = console.log): Promise<ProcessOutcome[]> {
  mkdirSync(args.dataDir, { recursive: true });
  const config = loadNightshiftConfig(args.configPath);
  const queue = openJobQueue({ filePath: queuePath(args.dataDir) });
  try {
    for (const item of recoverStaleWork(queue, Date.now())) {
      log(`recovered stale job ${item.idempotencyKey}: ${item.state} (attempts ${item.attempts})`);
    }
    if (args.demoJobId !== undefined) {
      const { deduped } = submitJob(queue, demoJob(args.demoJobId));
      log(`demo job ${args.demoJobId} ${deduped ? "already submitted (deduped)" : "submitted"}`);
    }
    if (args.jobFile !== undefined) {
      const job = JSON.parse(readFileSync(args.jobFile, "utf8")) as Job;
      const { deduped } = submitJob(queue, job);
      log(`job ${job.step_id} (${job.type}) ${deduped ? "already submitted (deduped)" : "submitted"}`);
    }
    const handlers: Record<string, JobHandler> = {
      [ECHO_STEPS_TYPE]: (job) => echoSteps(job, { logPath: args.logPath, stepMs: args.stepMs, log }),
      [TIRION_JOB_TYPE]: (job, context) =>
        tirionJob(job, context, {
          config,
          stateDir: join(args.dataDir, "tirion"),
          log,
          ...(args.tirionBin === undefined ? {} : { bin: args.tirionBin }),
        }),
    };
    return await drainQueue(
      {
        queue,
        journal: new FileOmegaDurableTaskJournalStore(journalPath(args.dataDir)),
        handlers,
        workerId: `worker-${process.pid}`,
        log,
        maxLimitWaitMs: config.limits.maxWaitMs,
      },
      { exitWhenIdle: args.exitWhenIdle, pollMs: args.pollMs, sleep },
    );
  } finally {
    queue.close?.();
  }
}
