import type { JsonObject, JsonValue } from "@future-agi/omega-core";
import type { RunLogEvent, RunLogLine, WorkerLogEvent } from "../gatekeeper/run-log.js";
import { claimFacts, type ClaimFacts } from "../map/facts.js";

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
  /** Story of gate rejections and repair rounds, even when the job later failed. */
  readonly gateStory?: string;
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
  readonly claims: ClaimFacts;
  readonly manifest?: {
    readonly nodeVersion: string;
    readonly configHash: string | null;
    readonly omegaVersion: string | null;
    readonly repos: readonly { readonly name: string; readonly fork: string; readonly base: string }[];
  };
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
export const isMapJob = (jobId: string): boolean => jobId.startsWith("map:");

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

const METRIC_LABELS: Readonly<Record<string, { readonly label: string; readonly unit: string }>> = {
  new_coverage: { label: "coverage on new code", unit: "%" },
  coverage: { label: "coverage", unit: "%" },
  new_duplicated_lines_density: { label: "duplicated lines on new code", unit: "%" },
  duplicated_lines_density: { label: "duplicated lines", unit: "%" },
  new_security_hotspots_reviewed: { label: "security hotspots reviewed on new code", unit: "%" },
  new_violations: { label: "new issues", unit: "" },
  new_bugs: { label: "new bugs", unit: "" },
  new_vulnerabilities: { label: "new vulnerabilities", unit: "" },
  new_code_smells: { label: "new code smells", unit: "" },
};

/** Turns a logged gate condition like `"new_coverage 53.3 (LT 80)"` into prose with actual and required values. */
export function formatGateCondition(raw: string): string {
  const match = /^(\S+)\s+(\S+)\s+\((LT|GT|EQ|NE)\s+(\S+)\)$/.exec(raw.trim());
  if (match === null) return raw;
  const [, metricKey = "", actual = "", comparator = "", threshold = ""] = match;
  const info = METRIC_LABELS[metricKey] ?? { label: metricKey.replaceAll("_", " "), unit: "" };
  const requirement =
    comparator === "LT"
      ? `needs ${threshold}${info.unit}`
      : comparator === "GT"
        ? `max ${threshold}${info.unit}`
        : comparator === "EQ"
          ? `cannot be ${threshold}${info.unit}`
          : `must be ${threshold}${info.unit}`;
  return `${info.label} ${actual}${info.unit}, ${requirement}`;
}

function gateFailureSummary(gate: GateRound): string {
  const parts = gate.failing.map(formatGateCondition);
  if (gate.newIssues > 0 && !parts.some((p) => p.includes("new issue"))) {
    parts.push(`${gate.newIssues} new ${gate.newIssues === 1 ? "issue" : "issues"}`);
  }
  return parts.length > 0 ? parts.join(", ") : "quality gate failed";
}

function repairRoundSummary(steps: readonly RunLogEvent[], roundIndex: number, gates: readonly GateRound[]): string | undefined {
  const round = roundIndex + 1;
  const findStep = (prefix: string) => steps.filter((s) => s.step === `${prefix}-${roundIndex}` && s.outcome !== "skipped").at(-1);
  const fix = findStep("fix");
  const test = findStep("test");
  const pr = findStep("pr");
  const gateStep = findStep("gate");
  const gate = gates.filter((g) => g.round === round).at(-1);
  if (fix === undefined && test === undefined && pr === undefined && gateStep === undefined) return undefined;
  if (fix?.outcome === "failed") return `round ${round} repair failed (${fix.error ?? "error"})`;
  if (fix?.outcome === "parked") return `round ${round} waited on limit/hold`;
  if (fix !== undefined && text(obj(obj(fix.data)["needs_human"])["reason"]) !== undefined) {
    return `round ${round} asked for a human decision`;
  }
  if (test?.outcome === "failed") return `round ${round} patched, test run failed (${test.error ?? "error"})`;
  const rejected = Array.isArray(obj(test?.data)["rejected"])
    ? (obj(test?.data)["rejected"] as JsonValue[]).filter((r): r is string => typeof r === "string")
    : [];
  if (rejected.length > 0) return `round ${round} patched, rejected before push (${rejected.join("; ")})`;
  if (obj(test?.data)["no_change"] === true) return `round ${round} made no changes`;
  if (obj(test?.data)["passed"] === false) {
    const code = count(obj(test?.data)["exit_code"]);
    return `round ${round} patched, tests failed${code === undefined ? "" : ` (exit ${code})`}`;
  }
  if (pr?.outcome === "failed") return `round ${round} patched and passed tests, push/PR failed (${pr.error ?? "error"})`;
  if (gate?.status === "OK") return `round ${round} repaired and passed the gate`;
  if (gate?.status === "ERROR") return `round ${round} pushed a repair, gate rejected (${gateFailureSummary(gate)})`;
  if (gate?.status === "TIMEOUT") return `round ${round} pushed a repair, gate timed out`;
  if (gateStep?.outcome === "failed") return `round ${round} pushed a repair, gate check failed (${gateStep.error ?? "error"})`;
  if (pr?.outcome === "ok") return `round ${round} patched, passed tests and pushed`;
  if (obj(test?.data)["passed"] === true) return `round ${round} patched and passed tests`;
  return `round ${round} ran repair`;
}

function buildGateStory(
  steps: readonly RunLogEvent[],
  gates: readonly GateRound[],
  result: string | undefined,
  error: string | undefined,
  waiting: FixJob["waiting"],
  notFinished: FixJob["notFinished"],
): string | undefined {
  const firstRejected = gates.find((g) => g.status === "ERROR");
  if (firstRejected === undefined) return undefined;
  const parts = [`SonarQube rejected round ${firstRejected.round}: ${gateFailureSummary(firstRejected)}`];
  const stepRoundIndices = steps
    .filter((s) => s.outcome !== "skipped")
    .map((s) => /^(?:fix|test|pr|gate)-(\d+)$/.exec(s.step)?.[1])
    .filter((n): n is string => n !== undefined)
    .map(Number);
  const maxRound = Math.max(firstRejected.round - 1, ...stepRoundIndices);
  for (let r = firstRejected.round; r <= maxRound; r++) {
    const summary = repairRoundSummary(steps, r, gates);
    if (summary !== undefined) parts.push(summary);
  }
  if (result !== undefined) parts.push(`ended ${result}`);
  else if (error !== undefined) parts.push(parts.at(-1)?.includes(error) ? "ended failed" : `failed: ${error}`);
  else if (notFinished !== undefined) parts.push(`not finished (${notFinished.reason})`);
  else if (waiting !== undefined) parts.push(`waiting (${waiting.kind})`);
  else parts.push("unfinished");
  return parts.join("; ");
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
  const stepRounds = steps
    .filter((s) => s.outcome !== "skipped" && s.outcome !== "parked")
    .map((s) => /^(?:fix|test|pr|gate)-(\d+)$/.exec(s.step)?.[1])
    .filter((n): n is string => n !== undefined)
    .map(Number);
  const derivedRounds = stepRounds.length === 0 ? undefined : Math.max(...stepRounds) + 1;
  const rounds = count(obj(done?.data)["rounds"]) ?? derivedRounds;
  const result = done?.outcome;
  const error = lastOutcome?.outcome === "failed" ? lastOutcome.reason : undefined;
  const gateStory = buildGateStory(steps, gates, result, error, waiting, notFinished);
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
    rounds,
    result,
    ...(rejection.length === 0 ? {} : { rejection }),
    ...(reason === undefined ? {} : { decision: { reason, options } }),
    gates,
    ...(gateStory === undefined ? {} : { gateStory }),
    error,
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
  const manifestLine = lines.filter((l): l is Extract<WorkerLogEvent, { kind: "run-manifest" }> => l.kind === "run-manifest").at(-1);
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
    claims: claimFacts(all, options.night),
    ...(manifestLine === undefined
      ? {}
      : {
          manifest: {
            nodeVersion: manifestLine.nodeVersion,
            configHash: manifestLine.configHash,
            omegaVersion: manifestLine.omegaVersion,
            repos: manifestLine.repos.map((r) => ({ name: r.name, fork: r.fork, base: r.base })),
          },
        }),
    lines: lines.length,
    unreadable: options.unreadable ?? 0,
  };
}
