import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { WorkQueueItem } from "@future-agi/omega-core";
import { nightKey, type TirionBudget } from "../gatekeeper/budget.js";
import type { InFlightPrTracker } from "../gatekeeper/in-flight.js";
import type { NotFinishedJob, WorkerLogEvent } from "../gatekeeper/run-log.js";
import { NIGHT_OVER_REASON, SONAR_FIX_TYPE } from "../gatekeeper/sonar-fix.js";
import { MAP_JOB_TYPE } from "../map/job.js";
import {
  GATE_WAIT_REASON_PREFIX,
  HELD_REASON_PREFIX,
  LIMITED_REASON_PREFIX,
  describeOutcome,
  processNextJob,
  type AdmitJob,
  type ProcessDeps,
  type ProcessOutcome,
} from "./process.js";

/** How long after the deadline pending PR gates may still settle. */
export const GATE_SETTLE_MS = 45 * 60_000;
/** How long to wait before sweeping again after a sweep that added no fix job. */
export const RESWEEP_MS = 15 * 60_000;
/** How often a waiting worker says so in the run log. */
export const WAIT_HEARTBEAT_MS = 10 * 60_000;
/** Never sleep for less than this, so a job due "now" cannot spin the loop. */
const MIN_SLEEP_MS = 100;

const HOUR_MS = 3_600_000;

// ---- the persisted window ----

export interface NightWindow {
  /** The night's key; budgets, sweeps and the report use it even when the run crosses 12:00 UTC. */
  readonly night: string;
  readonly startedAt: number;
  readonly deadline: number;
}

interface NightRecord extends NightWindow {
  /** Set once the night ended cleanly; the next start then opens a new window. */
  readonly endedAt?: number;
}

export const nightPath = (dataDir: string): string => join(dataDir, "night.json");

export const settleEnd = (window: Pick<NightWindow, "deadline">): number => window.deadline + GATE_SETTLE_MS;

function readNight(path: string): NightRecord | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const value = JSON.parse(readFileSync(path, "utf8")) as Partial<NightRecord> | null;
    return typeof value?.night === "string" && Number.isFinite(value.startedAt) && Number.isFinite(value.deadline) ? (value as NightRecord) : undefined;
  } catch {
    return undefined;
  }
}

/** Replaces the file in one step, so a kill never leaves half a deadline behind. */
function writeNight(path: string, record: NightRecord): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.tmp`;
  writeFileSync(temp, `${JSON.stringify(record)}\n`);
  renameSync(temp, path);
}

/**
 * True when a start at `now` continues `record` instead of opening a new night: it never ended cleanly
 * and either its window is still open or it is still the same night.
 */
export function continuesNight(record: NightRecord, now: number): boolean {
  return record.endedAt === undefined && (now < settleEnd(record) || nightKey(now) === record.night);
}

/** Tonight's window: the unfinished one on disk, else a new one of `runHours`, persisted before it is used. */
export function openNight(dataDir: string, runHours: number, now: number): { window: NightWindow; resumed: boolean } {
  const path = nightPath(dataDir);
  const record = readNight(path);
  if (record !== undefined && continuesNight(record, now)) return { window: record, resumed: true };
  const window: NightWindow = { night: nightKey(now), startedAt: now, deadline: now + runHours * HOUR_MS };
  writeNight(path, window);
  return { window, resumed: false };
}

/** Marks the night as ended, so the next start opens a new window. */
export function closeNight(dataDir: string, window: NightWindow, now: number): void {
  writeNight(nightPath(dataDir), { ...window, endedAt: now });
}

// ---- what is in the queue ----

const iso = (ms: number): string => new Date(ms).toISOString();

const isQueued = (item: WorkQueueItem): boolean => item.state === "queued";
const waitsOn = (item: WorkQueueItem, prefix: string): boolean => item.lastError?.startsWith(prefix) === true;

const repoOf = (item: WorkQueueItem): string => (typeof item.payload["repo"] === "string" ? item.payload["repo"] : "");

/** A queued job with an open PR whose gate is pending, including one a killed worker was polling. */
function isGatePending(item: WorkQueueItem, inFlight: InFlightPrTracker): boolean {
  if (!isQueued(item)) return false;
  if (waitsOn(item, GATE_WAIT_REASON_PREFIX)) return true;
  return !waitsOn(item, LIMITED_REASON_PREFIX) && !waitsOn(item, HELD_REASON_PREFIX) && inFlight.has(repoOf(item), item.idempotencyKey);
}

const NO_NEW_JOBS = `${NIGHT_OVER_REASON}; no new jobs`;

/**
 * Jobs still in the queue when the night ends, with what each was waiting for. A job only turned away
 * after the deadline keeps the reason it had in `atDeadline`, such as its usage limit.
 */
export function notFinishedJobs(items: readonly WorkQueueItem[], atDeadline: readonly NotFinishedJob[] = []): NotFinishedJob[] {
  return items
    .filter((item) => item.state === "queued" || item.state === "leased")
    .map((item) => {
      const before = item.lastError === `${HELD_REASON_PREFIX}${NO_NEW_JOBS}` ? atDeadline.find((job) => job.jobId === item.idempotencyKey) : undefined;
      return (
        before ?? {
          jobId: item.idempotencyKey,
          reason: item.lastError ?? "not started",
          ...(item.notBefore === undefined ? {} : { until: iso(item.notBefore) }),
        }
      );
    });
}

const earliest = (items: readonly WorkQueueItem[], now: number): number => Math.min(...items.map((item) => item.notBefore ?? now));

function describeWaiting(items: readonly WorkQueueItem[], now: number): string {
  const at = earliest(items, now);
  const next = items.find((item) => (item.notBefore ?? now) === at);
  return `${items.length} queued job(s), next ${next?.idempotencyKey ?? "?"} (${next?.lastError ?? "due"})`;
}

// ---- the loop ----

export interface NightOptions {
  readonly window: NightWindow;
  readonly budget: Pick<TirionBudget, "hasRoom" | "used" | "max">;
  readonly inFlight: InFlightPrTracker;
  /** Submits one new sweep per repo and returns the job ids; absent when the worker sweeps nothing. */
  readonly submitSweeps?: () => readonly string[];
  /** Ids of the sweeps this start submitted before draining; empty when they had already run. */
  readonly firstSweeps: readonly string[];
  readonly record: (event: WorkerLogEvent) => void;
  readonly sleep: (ms: number) => Promise<void>;
}

interface Wait {
  readonly waitingFor: string;
  readonly until: number;
}

interface LastSweep {
  readonly at: number;
  readonly ids: readonly string[];
  /** Fix jobs known when it was submitted; more now means it found new issues. */
  readonly fixJobs: number;
}

/** From the deadline on, only jobs with an open PR may run. */
export function nightAdmission(window: NightWindow, inFlight: InFlightPrTracker, inner?: AdmitJob): AdmitJob {
  return (job, now) => {
    if (now >= window.deadline && !inFlight.has(job.repo, job.step_id)) {
      return { reason: NO_NEW_JOBS, until: settleEnd(window) };
    }
    return inner?.(job, now);
  };
}

/**
 * Works through the queue until the night's deadline. An idle worker sleeps until the earliest
 * not-before time of any queued job; an empty queue is refilled by sweeping again. After the deadline
 * only pending PR gates run, for at most `GATE_SETTLE_MS`; everything else is left "not finished".
 */
export async function drainNight(processDeps: ProcessDeps, options: NightOptions): Promise<ProcessOutcome[]> {
  const { window, budget, inFlight, record } = options;
  const { queue } = processDeps;
  const now = processDeps.now ?? Date.now;
  const deps: ProcessDeps = { ...processDeps, admit: nightAdmission(window, inFlight, processDeps.admit) };
  const outcomes: ProcessOutcome[] = [];
  const fixJobCount = (): number => queue.list().filter((item) => item.kind === SONAR_FIX_TYPE).length;
  const noted = new Set<string>();
  let atDeadline: readonly NotFinishedJob[] | undefined;
  let lastBeat: number | undefined;
  let lastSweep: LastSweep | undefined =
    options.firstSweeps.length === 0 ? undefined : { at: now(), ids: options.firstSweeps, fixJobs: fixJobCount() };

  const noteOnce = (message: string): void => {
    if (noted.has(message)) return;
    noted.add(message);
    deps.log?.(message);
    record({ kind: "night-note", at: iso(now()), message });
  };

  const wait = async ({ waitingFor, until }: Wait): Promise<void> => {
    const at = now();
    if (lastBeat === undefined || at - lastBeat >= WAIT_HEARTBEAT_MS) {
      lastBeat = at;
      deps.log?.(`waiting until ${iso(until)}: ${waitingFor}`);
      record({ kind: "night-wait", at: iso(at), waitingFor, until: iso(until) });
    }
    await options.sleep(Math.max(MIN_SLEEP_MS, Math.min(until, lastBeat + WAIT_HEARTBEAT_MS) - at));
  };

  /** The queue is empty: sweep again, or say how long until the next sweep. */
  const sweepOrWait = (at: number): Wait | undefined => {
    if (options.submitSweeps === undefined) return { waitingFor: "the end of the night: the queue is empty and no sweep is set", until: window.deadline };
    const fixJobs = fixJobCount();
    const foundNew = lastSweep !== undefined && fixJobs > lastSweep.fixJobs;
    if (lastSweep === undefined || foundNew || at >= lastSweep.at + RESWEEP_MS) {
      if (foundNew) noted.clear();
      lastSweep = { at, ids: options.submitSweeps(), fixJobs };
      return undefined;
    }
    const { ids } = lastSweep;
    const failed = queue.list().some((item) => item.state === "failed" && ids.includes(item.idempotencyKey));
    const why = failed ? "the last sweep failed" : "no new issues left";
    noteOnce(`${why}; sweeping again every ${RESWEEP_MS / 60_000} min until ${iso(window.deadline)}`);
    return { waitingFor: `the next sweep: ${why}`, until: Math.min(lastSweep.at + RESWEEP_MS, window.deadline) };
  };

  /** What an idle worker does next before the deadline; undefined when it just queued new work. */
  const planIdle = (at: number): Wait | undefined => {
    const queued = queue.list().filter(isQueued);
    // A job held past the deadline (a spent budget) will not run tonight, so it does not count as work left.
    // A waiting map job is not work that may put off the next sweep for fixes.
    const workLeft = queued.filter((item) => item.kind !== MAP_JOB_TYPE && !(waitsOn(item, HELD_REASON_PREFIX) && (item.notBefore ?? 0) >= window.deadline));
    const spent = budget.hasRoom() ? undefined : `tirion budget used up (${budget.used()}/${budget.max})`;
    if (spent !== undefined) noteOnce(`${spent}; staying up until ${iso(window.deadline)} without starting new fixes`);
    if (workLeft.length > 0) return { waitingFor: describeWaiting(workLeft, at), until: Math.min(earliest(workLeft, at), window.deadline) };
    const idle = spent === undefined ? sweepOrWait(at) : { waitingFor: `the end of the night: ${spent}`, until: window.deadline };
    const maps = queued.filter((item) => item.kind === MAP_JOB_TYPE);
    if (idle === undefined || maps.length === 0 || earliest(maps, at) >= idle.until) return idle;
    return { waitingFor: describeWaiting(maps, at), until: earliest(maps, at) };
  };

  for (;;) {
    const at = now();
    if (at >= window.deadline) atDeadline ??= notFinishedJobs(queue.list());
    const gates = at < window.deadline ? [] : queue.list().filter((item) => isGatePending(item, inFlight));
    if (at >= settleEnd(window) || (at >= window.deadline && gates.length === 0)) break;
    const outcome = await processNextJob(deps);
    if (outcome.kind !== "idle") {
      deps.log?.(describeOutcome(outcome));
      deps.onOutcome?.(outcome);
      outcomes.push(outcome);
      continue;
    }
    const plan =
      gates.length > 0
        ? { waitingFor: `pending PR gates after the deadline: ${describeWaiting(gates, at)}`, until: Math.min(earliest(gates, at), settleEnd(window)) }
        : planIdle(at);
    if (plan !== undefined) await wait(plan);
  }

  const notFinished = notFinishedJobs(queue.list(), atDeadline);
  deps.log?.(`night over (deadline ${iso(window.deadline)}): ${notFinished.length} job(s) not finished`);
  record({ kind: "night-end", at: iso(now()), deadline: iso(window.deadline), notFinished });
  return outcomes;
}
