import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { FileOmegaDurableTaskJournalStore } from "@future-agi/omega-core";
import { loadNightshiftConfig, repoNamed, type NightshiftConfig } from "../config/nightshift.js";
import { openFallbackBudget, openMapBudget, openTirionBudget, type TirionBudget } from "../gatekeeper/budget.js";
import { openInFlightTracker } from "../gatekeeper/in-flight.js";
import { appendRunLog, buildRunManifest, fileSha256, readPackageVersion, readRunLog, type RunLogLine } from "../gatekeeper/run-log.js";
import { MAP_JOB_TYPE, fixJobsRun, mapJobSteps, nextMapJob, type MapDeps } from "../map/job.js";
import {
  NIGHT_OVER_REASON,
  SONAR_FIX_TYPE,
  SONAR_SWEEP_TYPE,
  diskAdmission,
  dropFinishedWorktrees,
  gatekeeperAdmission,
  nextSweepJob,
  runLogPath,
  sonarFixSteps,
  sonarSweepSteps,
  type GatekeeperDeps,
} from "../gatekeeper/sonar-fix.js";
import { createGitHubClient, loadGitHubConfig, type GitHubClient, type HttpFetch } from "../github/client.js";
import { ECHO_STEPS_TYPE, demoJob, echoSteps, sleep } from "../jobs/echo-steps.js";
import type { Job } from "../jobs/job.js";
import { openJobQueue, recoverStaleWork, submitJob } from "../jobs/queue.js";
import { TIRION_JOB_TYPE, tirionJob } from "../jobs/tirion-job.js";
import { journalPath, queuePath } from "../paths.js";
import { parseFixJobId } from "../report/facts.js";
import { sonarClientFromEnv, type SonarClient } from "../sonar/client.js";
import type { SonarFetch } from "../sonar/http.js";
import type { TirionRunner } from "../tirion/runner.js";
import { runReport } from "../report/cli.js";
import type { PostFetch } from "../report/generate.js";
import { checkTimeZone } from "../report/render.js";
import type { WorkerArgs } from "./args.js";
import { runDurably } from "./durable.js";
import { closeNight, drainNight, openNight, settleEnd } from "./night.js";
import { drainQueue, type JobHandler, type ProcessDeps, type ProcessOutcome } from "./process.js";

/** Network and clock boundaries the worker can be given (tests pass fakes). */
export interface WorkerEnv {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly sonarFetch?: SonarFetch;
  readonly githubFetch?: HttpFetch;
  readonly tirionRunner?: TirionRunner;
  readonly gatekeeper?: Partial<Pick<GatekeeperDeps, "gatePoll" | "sleep" | "testTimeoutMs" | "freeBytesAt" | "removeWorktree">>;
  readonly now?: () => number;
  /** How an idle worker sleeps. Given together with `now`, the queue runs on that clock too. */
  readonly sleep?: (ms: number) => Promise<void>;
  readonly discordFetch?: PostFetch;
}

/** The run-log line for a job outcome the worker settled (never `idle`). */
export function outcomeEvent(outcome: ProcessOutcome, at: string): RunLogLine | undefined {
  switch (outcome.kind) {
    case "idle":
      return undefined;
    case "done":
      return { kind: "job-outcome", at, jobId: outcome.jobId, outcome: "done", compensated: [...outcome.compensated] };
    case "limited":
      return { kind: "job-outcome", at, jobId: outcome.jobId, outcome: "limited", reason: outcome.reason, until: new Date(outcome.until).toISOString(), why: outcome.why };
    case "held":
      return outcome.reason.startsWith("in-flight PR cap") || outcome.reason.startsWith(NIGHT_OVER_REASON)
        ? undefined
        : { kind: "job-outcome", at, jobId: outcome.jobId, outcome: "held", reason: outcome.reason, until: new Date(outcome.until).toISOString() };
    case "waiting":
      return undefined;
    case "failed":
      return { kind: "job-outcome", at, jobId: outcome.jobId, outcome: "failed", reason: outcome.error };
  }
}

function lazy<T>(make: () => T): () => T {
  let value: T | undefined;
  return () => (value ??= make());
}

function sweepTargets(config: NightshiftConfig, sweep: string): string[] {
  return sweep === "all" ? config.repos.map((r) => r.name) : [repoNamed(config, sweep).name];
}

function omegaCoreVersion(): string | null {
  try {
    const dir = dirname(fileURLToPath(import.meta.resolve("@future-agi/omega-core")));
    return readPackageVersion(join(dir, "..", "package.json")) ?? readPackageVersion(join(dir, "..", "..", "package.json"));
  } catch {
    return null;
  }
}

/**
 * The worker: open the queue, return leases left by a dead worker at once, submit the demo job, a job
 * file or tonight's sonar sweeps, then drain, all inside one Omega durable run. With `runHours` it stays
 * up until the night's persisted deadline. One worker per data dir.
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
  const idleSleep = boundaries.sleep ?? sleep;
  const queueNow = boundaries.sleep === undefined ? Date.now : now;
  const queue = openJobQueue({ filePath: queuePath(args.dataDir), now: queueNow });
  const runLog = runLogPath(args.dataDir);
  const at = () => new Date(now()).toISOString();
  const workerId = `worker-${process.pid}`;
  let budgetRef: TirionBudget | undefined;
  let fallbackBudgetRef: TirionBudget | undefined;
  let ended = false;
  const end = (ok: boolean, error?: unknown) => {
    if (ended || budgetRef === undefined) return;
    ended = true;
    appendRunLog(runLog, {
      kind: "worker-end",
      at: at(),
      workerId,
      ok,
      budgetUsed: budgetRef.used(),
      budgetMax: budgetRef.max,
      ...(fallbackBudgetRef === undefined
        ? {}
        : { fallbackBudgetUsed: fallbackBudgetRef.used(), fallbackBudgetMax: fallbackBudgetRef.max }),
      ...(error === undefined ? {} : { error: error instanceof Error ? error.message : String(error) }),
    });
  };
  try {
    const recovered: string[] = [];
    for (const item of recoverStaleWork(queue, queueNow())) {
      log(`recovered stale job ${item.idempotencyKey}: ${item.state} (attempts ${item.attempts})`);
      recovered.push(item.idempotencyKey);
    }
    const opened = args.runHours === undefined ? undefined : openNight(args.dataDir, args.runHours, now());
    const window = opened?.window;
    if (window !== undefined) {
      log(`night ${window.night} ${opened?.resumed === true ? "continues" : "starts"}; deadline ${new Date(window.deadline).toISOString()}`);
    }
    const sameNight = window === undefined ? {} : { night: window.night };
    const budget = openTirionBudget({ maxRuns: config.budget.maxTirionRunsPerNight, dir: join(args.dataDir, "budget"), now: now(), ...sameNight });
    const fallbackBudget = openFallbackBudget({
      maxRuns: config.budget.maxFallbackRunsPerNight,
      dir: join(args.dataDir, "budget"),
      now: now(),
      ...sameNight,
    });
    budgetRef = budget;
    fallbackBudgetRef = fallbackBudget;
    appendRunLog(runLog, {
      kind: "worker-start",
      at: at(),
      workerId,
      night: budget.night,
      ...(window === undefined ? {} : { deadline: new Date(window.deadline).toISOString() }),
      recoveredJobs: recovered,
      budgetUsed: budget.used(),
      budgetMax: budget.max,
      fallbackBudgetUsed: fallbackBudget.used(),
      fallbackBudgetMax: fallbackBudget.max,
    });
    appendRunLog(
      runLog,
      buildRunManifest({
        at: at(),
        workerId,
        night: budget.night,
        nodeVersion: process.version,
        configHash: fileSha256(args.configPath),
        omegaVersion: omegaCoreVersion(),
        repos: config.repos.map((r) => ({ name: r.name, fork: r.fork, base: r.base })),
        maxTirionRunsPerNight: config.budget.maxTirionRunsPerNight,
        maxFallbackRunsPerNight: config.budget.maxFallbackRunsPerNight,
        maxRepairRounds: config.sonarFix.maxRepairRounds,
        topIssues: config.sonarFix.topIssues,
      }),
    );
    const submit = (job: Job, label: string) => {
      const { deduped } = submitJob(queue, job);
      log(`${label} ${deduped ? "already submitted (deduped)" : "submitted"}`);
      return !deduped;
    };
    if (args.demoJobId !== undefined) submit(demoJob(args.demoJobId), `demo job ${args.demoJobId}`);
    if (args.jobFile !== undefined) {
      const job = JSON.parse(readFileSync(args.jobFile, "utf8")) as Job;
      submit(job, `job ${job.step_id} (${job.type})`);
    }
    const targets = args.sweep === undefined ? [] : sweepTargets(config, args.sweep);
    const firstSweeps: string[] = [];
    // A failed sweep stays failed in the journal, so a restart must sweep under the next id instead.
    const failedIds = queue.list().filter((item) => item.state === "failed" || item.state === "dead").map((item) => item.idempotencyKey);
    for (const repo of targets) {
      const job = nextSweepJob(repo, budget.night, failedIds);
      if (submit(job, `sonar sweep of ${repo} for ${budget.night}`)) firstSweeps.push(job.step_id);
    }
    const submitSweeps = (): string[] =>
      targets.map((repo) => {
        const job = nextSweepJob(repo, budget.night, queue.list().map((item) => item.idempotencyKey));
        submit(job, `sonar sweep ${job.step_id}`);
        return job.step_id;
      });
    const queuedAtStart = queue.list().filter((item) => item.state === "queued").length;
    log(`queued at start: ${queuedAtStart} job(s) queued (${queue.list().length} total in queue)`);
    const inFlight = openInFlightTracker(join(args.dataDir, "gate", "in-flight.json"));
    const gatekeeper: GatekeeperDeps = {
      config,
      // git and tirion run in other directories, so every path under it must be absolute
      dataDir: resolve(args.dataDir),
      sonar: lazy<SonarClient>(() => sonarClientFromEnv(env, { log, ...(boundaries.sonarFetch === undefined ? {} : { fetch: boundaries.sonarFetch }) })),
      github: lazy<GitHubClient>(() =>
        createGitHubClient(
          {
            ...loadGitHubConfig(env),
            allowedTargets: config.repos.map((r) => ({ repo: r.fork, base: r.base })),
          },
          boundaries.githubFetch,
        ),
      ),
      githubToken: () => env["GITHUB_TOKEN"]?.trim() || undefined,
      budget,
      fallbackBudget,
      inFlight,
      enqueue: (job) => submitJob(queue, job),
      attempted: () => new Set(queue.list().map((item) => item.idempotencyKey)),
      ...(window === undefined ? {} : { nightEnd: { deadline: window.deadline, resumeAt: settleEnd(window) } }),
      log,
      now,
      ...boundaries.gatekeeper,
      ...(args.tirionBin === undefined ? {} : { tirionBin: args.tirionBin }),
      ...(boundaries.tirionRunner === undefined ? {} : { tirionRunner: boundaries.tirionRunner }),
    };
    // Worktrees of jobs that finished in an earlier (crashed) run: nothing will use them again.
    await dropFinishedWorktrees(gatekeeper, queue.list());
    const mapDeps: MapDeps = {
      config,
      dataDir: resolve(args.dataDir),
      budget: (repo) =>
        openMapBudget({ repo: repo.name, maxRuns: repo.map?.maxRunsPerNight ?? 0, dir: join(args.dataDir, "budget"), now: now(), night: budget.night }),
      githubToken: gatekeeper.githubToken,
      log,
      now,
      ...(args.tirionBin === undefined ? {} : { tirionBin: args.tirionBin }),
      ...(boundaries.tirionRunner === undefined ? {} : { tirionRunner: boundaries.tirionRunner }),
    };
    /** Queues a map job when the fix jobs have earned one. Never lets a failure reach the fixes. */
    const scheduleMap = () => {
      try {
        if (!config.repos.some((repo) => repo.map !== undefined)) return;
        const job = nextMapJob({
          config,
          night: budget.night,
          items: queue.list(),
          fixJobs: fixJobsRun(readRunLog(runLog).lines, budget.night),
          hasRoom: (name) => mapDeps.budget(repoNamed(config, name)).hasRoom(),
        });
        if (job !== undefined) submit(job, `map job ${job.step_id}`);
      } catch (error) {
        log(`map scheduling failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    };
    const handlers: Record<string, JobHandler> = {
      [MAP_JOB_TYPE]: (job) => mapJobSteps(job, mapDeps),
      [ECHO_STEPS_TYPE]: (job) => echoSteps(job, { logPath: args.logPath, stepMs: args.stepMs, log }),
      [TIRION_JOB_TYPE]: (job, context) =>
        tirionJob(job, context, {
          config,
          stateDir: join(args.dataDir, "tirion"),
          fallbackBudget,
          log,
          now: queueNow,
          ...(args.tirionBin === undefined ? {} : { bin: args.tirionBin }),
        }),
      [SONAR_SWEEP_TYPE]: (job) => sonarSweepSteps(job, gatekeeper),
      [SONAR_FIX_TYPE]: (job, context) => sonarFixSteps(job, context, gatekeeper),
    };
    const outcomes: ProcessOutcome[] = [];
    await runDurably({
      dataDir: args.dataDir,
      ...(args.runStorePath === undefined ? {} : { runStorePath: args.runStorePath }),
      log,
      metadata: { night: budget.night },
      work: async () => {
        const deps: ProcessDeps = {
          queue,
          journal: new FileOmegaDurableTaskJournalStore(journalPath(args.dataDir)),
          handlers,
          workerId,
          log,
          now,
          maxLimitWaitMs: config.limits.maxWaitMs,
          fallbackBudget,
          admit: gatekeeperAdmission(budget, inFlight, config, queue, diskAdmission(gatekeeper.dataDir, gatekeeper.freeBytesAt)),
          onOutcome: (outcome) => {
            if (outcome.kind === "failed" && outcome.jobId.startsWith("sonar-fix:")) {
              inFlight.clear(parseFixJobId(outcome.jobId).repo, outcome.jobId);
            }
            const event = outcomeEvent(outcome, at());
            if (event !== undefined) appendRunLog(runLog, event);
            scheduleMap();
          },
        };
        scheduleMap();
        const drained =
          window === undefined
            ? await drainQueue(deps, { exitWhenIdle: args.exitWhenIdle, pollMs: args.pollMs, sleep: idleSleep })
            : await drainNight(deps, {
                window,
                budget,
                inFlight,
                firstSweeps,
                ...(targets.length === 0 ? {} : { submitSweeps }),
                record: (event) => appendRunLog(runLog, event),
                sleep: idleSleep,
              });
        outcomes.push(...drained);
        return drained;
      },
      summarize: (drained) => drained.map((o) => o.kind).join(", ") || "idle",
      onRun: (runId, status) => appendRunLog(runLog, { kind: "durable-run", at: at(), runId, status }),
    });
    end(true);
    if (args.report === true) {
      const reportArgs = { dataDir: args.dataDir, timeZone: checkTimeZone(env["NIGHTSHIFT_TZ"] ?? "UTC"), configPath: args.configPath, aiOpener: false };
      await runReport(reportArgs, log, { env, now, ...(boundaries.discordFetch === undefined ? {} : { discordFetch: boundaries.discordFetch }) });
    }
    // Last, so a kill while reporting continues this night and writes the report again.
    if (window !== undefined) closeNight(args.dataDir, window, now());
    return outcomes;
  } catch (error) {
    end(false, error);
    throw error;
  } finally {
    queue.close?.();
  }
}
