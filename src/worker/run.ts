import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FileOmegaDurableTaskJournalStore } from "@future-agi/omega-core";
import { loadNightshiftConfig, repoNamed, type NightshiftConfig } from "../config/nightshift.js";
import { openTirionBudget } from "../gatekeeper/budget.js";
import {
  SONAR_FIX_TYPE,
  SONAR_SWEEP_TYPE,
  budgetAdmission,
  sonarFixSteps,
  sonarSweepSteps,
  sweepJob,
  type GatekeeperDeps,
} from "../gatekeeper/sonar-fix.js";
import { createGitHubClient, loadGitHubConfig, type GitHubClient, type HttpFetch } from "../github/client.js";
import { ECHO_STEPS_TYPE, demoJob, echoSteps, sleep } from "../jobs/echo-steps.js";
import type { Job } from "../jobs/job.js";
import { openJobQueue, recoverStaleWork, submitJob } from "../jobs/queue.js";
import { TIRION_JOB_TYPE, tirionJob } from "../jobs/tirion-job.js";
import { journalPath, queuePath } from "../paths.js";
import { sonarClientFromEnv, type SonarClient } from "../sonar/client.js";
import type { SonarFetch } from "../sonar/http.js";
import type { TirionRunner } from "../tirion/runner.js";
import type { WorkerArgs } from "./args.js";
import { runDurably } from "./durable.js";
import { drainQueue, type JobHandler, type ProcessOutcome } from "./process.js";

/** Network and clock boundaries the worker can be given (tests pass fakes). */
export interface WorkerEnv {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly sonarFetch?: SonarFetch;
  readonly githubFetch?: HttpFetch;
  readonly tirionRunner?: TirionRunner;
  readonly gatekeeper?: Partial<Pick<GatekeeperDeps, "gatePoll" | "sleep" | "testTimeoutMs">>;
  readonly now?: () => number;
}

function lazy<T>(make: () => T): () => T {
  let value: T | undefined;
  return () => (value ??= make());
}

function sweepTargets(config: NightshiftConfig, sweep: string): string[] {
  return sweep === "all" ? config.repos.map((r) => r.name) : [repoNamed(config, sweep).name];
}

/**
 * The worker: open the queue, return leases left by a dead worker at once, submit the demo job, a job
 * file or tonight's sonar sweeps, then drain, all inside one Omega durable run. One worker per data dir.
 */
export async function runWorker(
  args: WorkerArgs,
  log: (message: string) => void = console.log,
  boundaries: WorkerEnv = {},
): Promise<ProcessOutcome[]> {
  mkdirSync(args.dataDir, { recursive: true });
  const env = boundaries.env ?? process.env;
  const now = boundaries.now ?? Date.now;
  const config = loadNightshiftConfig(args.configPath);
  const queue = openJobQueue({ filePath: queuePath(args.dataDir) });
  try {
    for (const item of recoverStaleWork(queue, Date.now())) {
      log(`recovered stale job ${item.idempotencyKey}: ${item.state} (attempts ${item.attempts})`);
    }
    const budget = openTirionBudget({ maxRuns: config.budget.maxTirionRunsPerNight, dir: join(args.dataDir, "budget"), now: now() });
    const submit = (job: Job, label: string) => {
      const { deduped } = submitJob(queue, job);
      log(`${label} ${deduped ? "already submitted (deduped)" : "submitted"}`);
    };
    if (args.demoJobId !== undefined) submit(demoJob(args.demoJobId), `demo job ${args.demoJobId}`);
    if (args.jobFile !== undefined) {
      const job = JSON.parse(readFileSync(args.jobFile, "utf8")) as Job;
      submit(job, `job ${job.step_id} (${job.type})`);
    }
    if (args.sweep !== undefined) {
      for (const repo of sweepTargets(config, args.sweep)) submit(sweepJob(repo, budget.night), `sonar sweep of ${repo} for ${budget.night}`);
    }
    const gatekeeper: GatekeeperDeps = {
      config,
      dataDir: args.dataDir,
      sonar: lazy<SonarClient>(() => sonarClientFromEnv(env, { log, ...(boundaries.sonarFetch === undefined ? {} : { fetch: boundaries.sonarFetch }) })),
      github: lazy<GitHubClient>(() => createGitHubClient(loadGitHubConfig(env), boundaries.githubFetch)),
      githubToken: () => env["GITHUB_TOKEN"]?.trim() || undefined,
      budget,
      enqueue: (job) => submitJob(queue, job),
      log,
      now,
      ...boundaries.gatekeeper,
      ...(args.tirionBin === undefined ? {} : { tirionBin: args.tirionBin }),
      ...(boundaries.tirionRunner === undefined ? {} : { tirionRunner: boundaries.tirionRunner }),
    };
    const handlers: Record<string, JobHandler> = {
      [ECHO_STEPS_TYPE]: (job) => echoSteps(job, { logPath: args.logPath, stepMs: args.stepMs, log }),
      [TIRION_JOB_TYPE]: (job, context) =>
        tirionJob(job, context, {
          config,
          stateDir: join(args.dataDir, "tirion"),
          log,
          ...(args.tirionBin === undefined ? {} : { bin: args.tirionBin }),
        }),
      [SONAR_SWEEP_TYPE]: (job) => sonarSweepSteps(job, gatekeeper),
      [SONAR_FIX_TYPE]: (job, context) => sonarFixSteps(job, context, gatekeeper),
    };
    const outcomes: ProcessOutcome[] = [];
    await runDurably({
      dataDir: args.dataDir,
      log,
      metadata: { night: budget.night },
      work: async () => {
        const drained = await drainQueue(
          {
            queue,
            journal: new FileOmegaDurableTaskJournalStore(journalPath(args.dataDir)),
            handlers,
            workerId: `worker-${process.pid}`,
            log,
            now,
            maxLimitWaitMs: config.limits.maxWaitMs,
            admit: budgetAdmission(budget),
          },
          { exitWhenIdle: args.exitWhenIdle, pollMs: args.pollMs, sleep },
        );
        outcomes.push(...drained);
        return drained;
      },
      summarize: (drained) => drained.map((o) => o.kind).join(", ") || "idle",
    });
    return outcomes;
  } finally {
    queue.close?.();
  }
}
