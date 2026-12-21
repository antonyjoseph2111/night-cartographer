import type { JsonObject, JsonValue } from "@future-agi/omega-core";
import type { RunLogEvent, RunLogLine, WorkerLogEvent } from "../gatekeeper/run-log.js";

/** Everything the morning report says, taken from run-log lines by plain code. No clock, no guessing. */

export interface GateRound {
  readonly at: number;
  /** 1-based: the first attempt is round 1. */
  readonly round: number;
  readonly status: string;
  readonly failing: readonly string[];
  readonly newIssues: number;
}

export interface FixJob {
  readonly jobId: string;
  readonly repo: string;
  readonly issueKey: string;
  readonly rule: string | undefined;
  readonly message: string | undefined;
  readonly file: string | undefined;
  /** True once any step of it ran (a job held before its first step was never tried). */
  readonly tried: boolean;
  readonly prNumber: number | undefined;
  readonly prUrl: string | undefined;
  readonly rounds: number | undefined;
  /** The `done` step's result: `passed`, `rejected by gate`, `change rejected`, `needs human`, `tests failing` or `gate timeout`. */
  readonly result: string | undefined;
  /** Why the last change was refused before any push, when the result is `change rejected`. */
  readonly rejection?: readonly string[];
  /** What the fixer left for a human, when the result is `needs human`. */
  readonly decision?: { readonly reason: string; readonly options: readonly string[] };
  readonly gates: readonly GateRound[];
  /** The worker's error when the job failed outright. */
  readonly error: string | undefined;
  /** Set when the job's last word in the log is a wait (usage limit or hold). */
  readonly waiting: { readonly kind: "limited" | "held"; readonly until: number | undefined; readonly reason: string } | undefined;
  /** Set when the night ended with the job still in the queue: not a failure, it carries on another night. */
  readonly notFinished?: { readonly reason: string; readonly until: number | undefined };
}

export interface Restart {
  /** Time of the last log line before the restart: when I was last heard from. */
  readonly downAt: number | undefined;
  readonly upAt: number;
  readonly jobs: readonly {
    readonly jobId: string;
    readonly resumedStep: { readonly step: string; readonly index: number; readonly count: number } | undefined;
    readonly compensated: readonly string[];
    /** Steps that finished more than once: the honest opposite of "nothing done twice". */
    readonly repeated: readonly string[];
  }[];
}

export interface LimitWait {
  readonly jobId: string;
  readonly at: number;
  /** How many times the job hit the limit before it ran again. */
  readonly times: number;
  readonly model: string | undefined;
  readonly reason: string;
  readonly until: number | undefined;
  /** When the job's next step started, if it ever did. */
  readonly resumedAt: number | undefined;
  /** Set when the fallback budget was exhausted and the job waited for the primary reset instead. */
  readonly note?: string;
}

export interface Fallback {
  readonly jobId: string;
  readonly at: number;
  readonly model: string;
  /** How long the job had been limited when it switched, when the log shows the first limit. */
  readonly limitedForMs: number | undefined;
}

export interface Hold {
  readonly jobId: string;
  readonly at: number;
  readonly reason: string;
  readonly until: number | undefined;
}

export interface Sweep {
  readonly repo: string;
  readonly at: number;
  readonly openIssues: number | undefined;
  readonly picked: number | undefined;
}

export interface OtherJob {
  readonly jobId: string;
  readonly outcome: string;
  readonly error: string | undefined;
}

export interface NightFacts {
  readonly night: string | undefined;
  readonly start: number | undefined;
  readonly end: number | undefined;
  /** `clean`: the last worker signed off; `error`: it stopped on an error; `no sign-off`: its log just stops. */
  readonly ending: "clean" | "error" | "no sign-off" | "unknown";
  readonly endError: string | undefined;
  readonly fixJobs: readonly FixJob[];
  readonly sweeps: readonly Sweep[];
  readonly restarts: readonly Restart[];
  readonly limits: readonly LimitWait[];
  readonly fallbacks: readonly Fallback[];
  readonly holds: readonly Hold[];
  readonly budget: { readonly used: number; readonly max: number } | undefined;
  readonly fallbackBudget?: { readonly used: number; readonly max: number };
  readonly models: readonly string[];
  readonly durableRuns: readonly { readonly runId: string; readonly status: string }[];
  readonly otherJobs: readonly OtherJob[];
  readonly lines: number;
  readonly unreadable: number;
}

const time = (iso: string): number => Date.parse(iso);
const isStep = (line: RunLogLine): line is RunLogEvent => line.kind === "step";
const obj = (value: JsonValue | undefined): JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value : {};
const text = (value: JsonValue | undefined): string | undefined => (typeof value === "string" ? value : undefined);
const count = (value: JsonValue | undefined): number | undefined => (typeof value === "number" ? value : undefined);
/** When a step started: its event is written when it ends. */
const startedAt = (event: RunLogEvent): number => time(event.at) - event.durationMs;

export const isFixJob = (jobId: string): boolean => jobId.startsWith("sonar-fix:");
export const isSweepJob = (jobId: string): boolean => jobId.startsWith("sonar-sweep:");

/** `sonar-fix:<repo>:<issue key>`; the key may itself hold `:`. */
export function parseFixJobId(jobId: string): { repo: string; issueKey: string } {
  const [, repo = "", ...key] = jobId.split(":");
  return { repo, issueKey: key.join(":") };
}

/**
 * The lines of one night: from the first worker start of that night (default: the night of the last
 * worker start) to the end of the log. A log with no worker starts is taken whole.
 */
export function selectNight(lines: readonly RunLogLine[], night?: string): { night: string | undefined; lines: RunLogLine[] } {
  const starts = lines.filter((l): l is Extract<WorkerLogEvent, { kind: "worker-start" }> => l.kind === "worker-start");
  const chosen = night ?? starts.at(-1)?.night;
  if (chosen === undefined) return { night: undefined, lines: [...lines] };
  const first = lines.findIndex((l) => l.kind === "worker-start" && l.night === chosen);
  return { night: chosen, lines: first < 0 ? [] : lines.slice(first) };
}

/** Jobs the last `night-end` line left in the queue, unless the log shows them running again after it. */
function notFinishedFacts(lines: readonly RunLogLine[]): Map<string, NonNullable<FixJob["notFinished"]>> {
  const found = new Map<string, NonNullable<FixJob["notFinished"]>>();
  for (const line of lines) {
    if (line.kind === "night-end") {
      found.clear();
      for (const job of line.notFinished) found.set(job.jobId, { reason: job.reason, until: job.until === undefined ? undefined : time(job.until) });
    } else if (line.kind === "step" || line.kind === "job-outcome") {
      found.delete(line.jobId);
    }
  }
  return found;
}

function fixJobFacts(jobId: string, lines: readonly RunLogLine[], notFinished: FixJob["notFinished"]): FixJob {
  const steps = lines.filter((l): l is RunLogEvent => isStep(l) && l.jobId === jobId);
  const outcomes = lines.filter((l): l is Extract<WorkerLogEvent, { kind: "job-outcome" }> => l.kind === "job-outcome" && l.jobId === jobId);
  const data = (key: string): JsonValue | undefined => steps.map((s) => obj(s.data)[key]).filter((v) => v !== undefined).at(-1);
  const { repo, issueKey } = parseFixJobId(jobId);
  const done = steps.filter((s) => s.step === "done" && s.outcome !== "failed" && s.outcome !== "parked").at(-1);
  const gates = steps
    .filter((s) => s.step.startsWith("gate-") && s.gateStatus !== null)
    .map((s) => ({
      at: time(s.at),
      round: Number(s.step.slice("gate-".length)) + 1,
      status: s.gateStatus ?? "",
      failing: (Array.isArray(obj(s.data)["failing"]) ? (obj(s.data)["failing"] as JsonValue[]) : []).filter((f): f is string => typeof f === "string"),
      newIssues: count(obj(s.data)["new_issues"]) ?? 0,
    }));
  const lastOutcome = outcomes.at(-1);
  const lastStepAt = steps.length === 0 ? -Infinity : time(steps.at(-1)?.at ?? "");
  const waiting =
    lastOutcome !== undefined && (lastOutcome.outcome === "limited" || lastOutcome.outcome === "held") && time(lastOutcome.at) >= lastStepAt
      ? {
          kind: lastOutcome.outcome,
          until: lastOutcome.until === undefined ? undefined : time(lastOutcome.until),
          reason: lastOutcome.reason ?? "",
        }
      : undefined;
  const rejected = obj(done?.data)["rejected"];
  const rejection = Array.isArray(rejected) ? rejected.filter((r): r is string => typeof r === "string") : [];
  const asked = obj(obj(done?.data)["needs_human"]);
  const reason = text(asked["reason"]);
  const options = Array.isArray(asked["options"]) ? asked["options"].filter((o): o is string => typeof o === "string") : [];
  const prNumber = steps.map((s) => s.prNumber).filter((n): n is number => n !== null).at(-1);
  return {
    jobId,
    repo: text(data("repo")) ?? repo,
    issueKey: text(data("issue")) ?? issueKey,
    rule: text(data("rule")),
    message: text(data("message")),
    file: text(data("file")),
    tried: steps.length > 0,
    prNumber,
    prUrl: text(data("pr_url")),
    rounds: count(obj(done?.data)["rounds"]),
    result: done?.outcome,
    ...(rejection.length === 0 ? {} : { rejection }),
    ...(reason === undefined ? {} : { decision: { reason, options } }),
    gates,
    error: lastOutcome?.outcome === "failed" ? lastOutcome.reason : undefined,
    waiting,
    ...(notFinished === undefined ? {} : { notFinished }),
  };
}

function restartFacts(lines: readonly RunLogLine[]): Restart[] {
  const restarts: Restart[] = [];
  let open = false;
  lines.forEach((line, index) => {
    if (line.kind === "worker-end") open = false;
    if (line.kind !== "worker-start") return;
    const wasOpen = open;
    open = true;
    if (!wasOpen && line.recoveredJobs.length === 0) return;
    const before = lines[index - 1];
    const after = lines.slice(index + 1);
    restarts.push({
      downAt: before === undefined ? undefined : time(before.at),
      upAt: time(line.at),
      jobs: line.recoveredJobs.map((jobId) => {
        const resumed = after.find((l): l is RunLogEvent => isStep(l) && l.jobId === jobId);
        const outcome = after.find((l) => l.kind === "job-outcome" && l.jobId === jobId);
        const finished = new Map<string, number>();
        for (const l of lines) {
          if (isStep(l) && l.jobId === jobId && l.outcome !== "failed" && l.outcome !== "parked") finished.set(l.step, (finished.get(l.step) ?? 0) + 1);
        }
        return {
          jobId,
          resumedStep:
            resumed === undefined
              ? undefined
              : { step: resumed.step, index: resumed.stepIndex ?? 0, count: resumed.stepCount ?? 0 },
          compensated: outcome?.kind === "job-outcome" ? [...(outcome.compensated ?? [])] : [],
          repeated: [...finished].filter(([, n]) => n > 1).map(([step]) => step),
        };
      }),
    });
  });
  return restarts;
}

function limitFacts(lines: readonly RunLogLine[]): { limits: LimitWait[]; fallbacks: Fallback[] } {
  const limits: LimitWait[] = [];
  const fallbacks: Fallback[] = [];
  const open = new Map<string, LimitWait>();
  const firstLimit = new Map<string, number>();
  const lastModel = new Map<string, string>();
  const close = (jobId: string, resumedAt: number | undefined) => {
    const wait = open.get(jobId);
    if (wait === undefined) return;
    limits.push({ ...wait, resumedAt });
    open.delete(jobId);
  };
  for (const line of lines) {
    if (isStep(line)) {
      if (line.outcome === "parked" && line.model !== null) lastModel.set(line.jobId, line.model);
      if (line.outcome !== "parked") close(line.jobId, startedAt(line));
      if (obj(line.data)["fallback"] === true && line.model !== null && !fallbacks.some((f) => f.jobId === line.jobId)) {
        const first = firstLimit.get(line.jobId);
        fallbacks.push({ jobId: line.jobId, at: startedAt(line), model: line.model, limitedForMs: first === undefined ? undefined : startedAt(line) - first });
      }
      continue;
    }
    if (line.kind !== "job-outcome") continue;
    if (line.outcome === "limited") {
      const at = time(line.at);
      if (!firstLimit.has(line.jobId)) firstLimit.set(line.jobId, at);
      const current = open.get(line.jobId);
      const until = line.until === undefined ? undefined : time(line.until);
      const note = line.why?.includes("fallback budget") ? line.why : current?.note;
      open.set(
        line.jobId,
        current === undefined
          ? {
              jobId: line.jobId,
              at,
              times: 1,
              model: lastModel.get(line.jobId),
              reason: line.reason ?? "",
              until,
              resumedAt: undefined,
              ...(note === undefined ? {} : { note }),
            }
          : { ...current, times: current.times + 1, until, ...(note === undefined ? {} : { note }) },
      );
    } else {
      close(line.jobId, undefined);
    }
  }
  for (const jobId of [...open.keys()]) close(jobId, undefined);
  return { limits: limits.sort((a, b) => a.at - b.at), fallbacks };
}

function ending(lines: readonly RunLogLine[]): Pick<NightFacts, "ending" | "endError"> {
  const lastWorker = lines.filter((l) => l.kind === "worker-start" || l.kind === "worker-end").at(-1);
  if (lastWorker === undefined) return { ending: "unknown", endError: undefined };
  if (lastWorker.kind === "worker-start") return { ending: "no sign-off", endError: undefined };
  return lastWorker.ok ? { ending: "clean", endError: undefined } : { ending: "error", endError: lastWorker.error };
}

/** The facts of one night of the run log. `night` picks it; default the latest. */
export function nightFacts(all: readonly RunLogLine[], options: { night?: string; unreadable?: number } = {}): NightFacts {
  const { night, lines } = selectNight(all, options.night);
  const steps = lines.filter((line) => isStep(line));
  const outcomes = lines.filter((l): l is Extract<WorkerLogEvent, { kind: "job-outcome" }> => l.kind === "job-outcome");
  const notFinished = notFinishedFacts(lines);
  const jobIds = [...new Set([...steps.map((s) => s.jobId), ...outcomes.map((o) => o.jobId), ...notFinished.keys()])];
  const budgetLine = lines.filter((l) => l.kind === "worker-start" || l.kind === "worker-end").at(-1);
  const runs = new Map<string, string>();
  for (const l of lines) if (l.kind === "durable-run") runs.set(l.runId, l.status);
  const { limits, fallbacks } = limitFacts(lines);
  return {
    night,
    start: lines.length === 0 ? undefined : time(lines[0]?.at ?? ""),
    end: lines.length === 0 ? undefined : time(lines.at(-1)?.at ?? ""),
    ...ending(lines),
    fixJobs: jobIds.filter((id) => isFixJob(id)).map((id) => fixJobFacts(id, lines, notFinished.get(id))),
    sweeps: steps
      .filter((s) => s.step === "sweep" && s.outcome !== "failed" && s.outcome !== "parked")
      .map((s) => ({
        repo: text(obj(s.data)["repo"]) ?? s.jobId.split(":")[1] ?? "",
        at: time(s.at),
        openIssues: count(obj(s.data)["issues"]),
        picked: Array.isArray(obj(s.data)["picked"]) ? (obj(s.data)["picked"] as JsonValue[]).length : undefined,
      })),
    restarts: restartFacts(lines),
    limits,
    fallbacks,
    holds: outcomes
      .filter((o) => o.outcome === "held")
      .map((o) => ({ jobId: o.jobId, at: time(o.at), reason: o.reason ?? "", until: o.until === undefined ? undefined : time(o.until) })),
    budget:
      budgetLine !== undefined && (budgetLine.kind === "worker-start" || budgetLine.kind === "worker-end")
        ? { used: budgetLine.budgetUsed, max: budgetLine.budgetMax }
        : undefined,
    ...(budgetLine !== undefined &&
    (budgetLine.kind === "worker-start" || budgetLine.kind === "worker-end") &&
    budgetLine.fallbackBudgetUsed !== undefined &&
    budgetLine.fallbackBudgetMax !== undefined
      ? { fallbackBudget: { used: budgetLine.fallbackBudgetUsed, max: budgetLine.fallbackBudgetMax } }
      : {}),
    models: [...new Set(steps.map((s) => s.model).filter((m): m is string => m !== null))],
    durableRuns: [...runs].map(([runId, status]) => ({ runId, status })),
    otherJobs: jobIds
      .filter((id) => !isFixJob(id))
      .flatMap((jobId) => {
        const last = outcomes.filter((o) => o.jobId === jobId).at(-1);
        return last === undefined ? [] : [{ jobId, outcome: last.outcome, error: last.outcome === "failed" ? last.reason : undefined }];
      }),
    lines: lines.length,
    unreadable: options.unreadable ?? 0,
  };
}
