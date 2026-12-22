import { existsSync, mkdirSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { WorkQueue, WorkQueueItem } from "@future-agi/omega-core";
import type { JsonObject, JsonValue } from "@future-agi/omega-core";
import {
  describeModel,
  modelFor,
  repoNamed,
  selectPackageTests,
  testPromptCommandForIssue,
  type NightshiftConfig,
  type RepoConfig,
} from "../config/nightshift.js";
import type { GitHubClient } from "../github/client.js";
import { jobFromItem, type Job } from "../jobs/job.js";
import { selectModel } from "../jobs/tirion-job.js";
import { StepParked, type SagaStep } from "../saga/saga.js";
import { DEFAULT_POLL, nextDelay, type PrGateOptions, type SonarClient } from "../sonar/client.js";
import { parseGate, parseIssue } from "../sonar/parse.js";
import { filterIssues } from "../sonar/issue-filter.js";
import { topIssues } from "../sonar/top-issues.js";
import type { SonarIssue } from "../sonar/types.js";
import { killRecordedGroup, pidFilePath } from "../tirion/process-group.js";
import type { TirionRunner } from "../tirion/runner.js";
import { tirionStep } from "../tirion/step.js";
import type { Hold, JobContext } from "../worker/process.js";
import { GATE_WAIT_REASON_PREFIX } from "../worker/process.js";
import { nextNightStart, type TirionBudget } from "./budget.js";
import { changeViolations } from "./change-guard.js";
import { LOW_DISK_BYTES, LOW_DISK_RETRY_MS, freeBytesAt, gib } from "./disk.js";
import {
  changedFilesBetween,
  commitAll,
  ensureBaseCheckout,
  ensureClone,
  ensureWorktree,
  ensureWorktreeInstalled,
  headSha,
  mergeBase,
  pushBranch,
  readChanges,
  removeWorktree,
  resetTo,
  runTestCommands,
  squashOnto,
  type GitContext,
} from "./git.js";
import { openInFlightTracker, type InFlightPrTracker } from "./in-flight.js";
import { parseNeedsHuman, type HumanDecision } from "./needs-human.js";
import { pickNewIssues, readSkipList } from "./new-issues.js";
import { fixPrompt, repairPrompt, type RepairFeedback } from "./prompt.js";
import { latest, withRunLog } from "./run-log.js";

export const SONAR_SWEEP_TYPE = "sonar-sweep";
export const SONAR_FIX_TYPE = "sonar-fix";

/** Starts the hold reason of every job stopped by the night's deadline. */
export const NIGHT_OVER_REASON = "night window over";

/** Marks nightshift's closing comment, so a restarted job never posts it twice. */
export const REJECTED_MARKER = "<!-- nightshift:rejected-by-gate -->";

export const runLogPath = (dataDir: string): string => join(dataDir, "run-log.jsonl");

/** File-name and ref safe: anything but letters, digits, `.`, `_` and `-` becomes `_`. */
export const safeId = (value: string): string => value.replace(/[^A-Za-z0-9._-]/g, "_");

export const branchFor = (issueKey: string): string => `nightshift/sonar-${safeId(issueKey)}`;

/** The `n`th sweep of a repo in a night; the first keeps the plain id, so a restart does not repeat it. */
export const sweepJob = (repo: string, night: string, n = 1): Job => ({
  type: SONAR_SWEEP_TYPE,
  repo,
  step_id: `sonar-sweep:${repo}:${night}${n === 1 ? "" : `:${n}`}`,
  payload: {},
});

/** The next sweep of a repo in a night, with an id no job in `jobIds` has. */
export function nextSweepJob(repo: string, night: string, jobIds: readonly string[]): Job {
  const taken = new Set(jobIds);
  let n = 1;
  while (taken.has(sweepJob(repo, night, n).step_id)) n++;
  return sweepJob(repo, night, n);
}

const fixJobId = (repo: string, issueKey: string): string => `sonar-fix:${repo}:${issueKey}`;

/** One fix job per (repo, issue key): the queue dedupes on the step id, so a re-sweep never adds a second. */
export const fixJob = (repo: string, issue: SonarIssue): Job => ({
  type: SONAR_FIX_TYPE,
  repo,
  step_id: fixJobId(repo, issue.key),
  payload: { issue: JSON.parse(JSON.stringify(issue)) as JsonObject },
});

export interface GatekeeperDeps {
  readonly config: NightshiftConfig;
  readonly dataDir: string;
  /** Created on first use, so a night without sonar jobs needs no Sonar token. */
  readonly sonar: () => SonarClient;
  readonly github: () => GitHubClient;
  /** For git over HTTPS to github.com; never logged, passed to git in its environment. */
  readonly githubToken: () => string | undefined;
  readonly budget: TirionBudget;
  readonly fallbackBudget?: TirionBudget;
  readonly inFlight?: InFlightPrTracker;
  readonly enqueue: (job: Job) => { readonly deduped: boolean };
  /** Ids of every job ever queued, whatever became of it; a sweep passes over those issues. */
  readonly attempted?: () => ReadonlySet<string>;
  /** In a night run: a job picked up from `deadline` on starts no Tirion run and waits until `resumeAt`. */
  readonly nightEnd?: { readonly deadline: number; readonly resumeAt: number };
  readonly tirionBin?: string;
  readonly tirionRunner?: TirionRunner;
  readonly gatePoll?: PrGateOptions;
  readonly testTimeoutMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
  readonly log?: (message: string) => void;
  /** Removes a finished job's worktree (a test fake replaces git). */
  readonly removeWorktree?: typeof removeWorktree;
  /** Free bytes on the disk holding a path (a test fake replaces statfs). */
  readonly freeBytesAt?: (path: string) => number;
}

// ---- finished jobs leave no worktree behind ----

const worktreesDir = (dataDir: string): string => join(dataDir, "worktrees");

/**
 * Removes the worktree of a job that is finished for good (its branch, the base clone and everything outside
 * data/worktrees stay). A failure is logged and swallowed: clearing up must never fail the job.
 */
export async function dropWorktree(deps: Pick<GatekeeperDeps, "dataDir" | "log" | "removeWorktree">, repoName: string, stepId: string): Promise<void> {
  const root = worktreesDir(deps.dataDir);
  try {
    await (deps.removeWorktree ?? removeWorktree)(join(deps.dataDir, "repos", safeId(repoName)), root, join(root, safeId(stepId)));
  } catch (error) {
    deps.log?.(`job ${stepId}: could not remove its worktree, carrying on: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Queue states a job never leaves: its worktree is never used again. */
const FINISHED_STATES: ReadonlySet<string> = new Set(["done", "failed", "dead"]);

/** At worker start: removes the worktrees of fix jobs that finished in an earlier run (for example one that crashed). */
export async function dropFinishedWorktrees(deps: Pick<GatekeeperDeps, "dataDir" | "log" | "removeWorktree">, items: readonly WorkQueueItem[]): Promise<number> {
  let removed = 0;
  for (const item of items) {
    if (item.kind !== SONAR_FIX_TYPE || !FINISHED_STATES.has(item.state)) continue;
    let job: Job;
    try {
      job = jobFromItem(item);
    } catch {
      continue;
    }
    if (!existsSync(join(worktreesDir(deps.dataDir), safeId(job.step_id)))) continue;
    await dropWorktree(deps, job.repo, job.step_id);
    removed++;
  }
  if (removed > 0) deps.log?.(`removed ${removed} leftover worktree(s) of finished fix jobs`);
  return removed;
}

// ---- reading earlier rounds from the journal ----

type Prior = Readonly<Record<string, JsonValue>>;

const obj = (value: JsonValue | undefined): JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value : {};

const skipped = (value: JsonValue | undefined): boolean => value === undefined || obj(value)["skipped"] === true;

export type RoundVerdict =
  | { readonly kind: "skipped" }
  | { readonly kind: "passed" }
  | { readonly kind: "timeout" }
  /** The fixer changed nothing on purpose; no repair round follows. */
  | ({ readonly kind: "needs_human" } & HumanDecision)
  | { readonly kind: "failed"; readonly feedback: RepairFeedback };

const strings = (value: JsonValue | undefined): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : []);

/** How round `round` ended, from the journaled results of its fix, test and gate steps. */
export function roundVerdict(prior: Prior, round: number, testCommand: string): RoundVerdict {
  if (skipped(prior[`fix-${round}`])) return { kind: "skipped" };
  const asked = obj(obj(prior[`fix-${round}`])["needs_human"]);
  if (typeof asked["reason"] === "string") return { kind: "needs_human", reason: asked["reason"], options: strings(asked["options"]) };
  const test = obj(prior[`test-${round}`]);
  const reasons = strings(test["rejected"]);
  if (reasons.length > 0) return { kind: "failed", feedback: { kind: "rejected", reasons, base: typeof test["base"] === "string" ? test["base"] : "" } };
  if (typeof test["needs_human_error"] === "string") return { kind: "failed", feedback: { kind: "bad_needs_human", problem: test["needs_human_error"] } };
  if (test["no_change"] === true) return { kind: "failed", feedback: { kind: "no_change" } };
  if (test["passed"] !== true) {
    const exitCode = typeof test["exit_code"] === "number" ? test["exit_code"] : -1;
    const outputTail = typeof test["output_tail"] === "string" ? test["output_tail"] : "";
    const failedCommand = typeof test["test_command"] === "string" ? test["test_command"] : testCommand;
    return { kind: "failed", feedback: { kind: "tests", testCommand: failedCommand, exitCode, outputTail } };
  }
  const gate = obj(prior[`gate-${round}`]);
  if (gate["gate_status"] === "OK") return { kind: "passed" };
  if (gate["gate_status"] === "TIMEOUT") return { kind: "timeout" };
  const { conditions } = parseGate({ projectStatus: { conditions: gate["conditions"] ?? [] } });
  const text = (value: JsonValue | undefined): string => (typeof value === "string" ? value : "");
  const newIssues = (Array.isArray(gate["new_issues"]) ? gate["new_issues"] : []).map((value) => obj(value)).map((i) => ({
    rule: text(i["rule"]),
    message: text(i["message"]),
    component: text(i["component"]),
    path: typeof i["path"] === "string" ? i["path"] : undefined,
    line: typeof i["line"] === "number" ? i["line"] : undefined,
  }));
  return { kind: "failed", feedback: { kind: "gate", conditions, newIssues } };
}

/**
 * Why the job ends without an allowed fix: the last round was rejected, or it changed nothing (or undid
 * everything) after a rejection. Empty when the last round failed for another reason.
 */
export function finalRejection(prior: Prior, last: number, testCommand: string): readonly string[] {
  for (let round = last; round >= 0; round--) {
    const verdict = roundVerdict(prior, round, testCommand);
    if (verdict.kind !== "failed") return [];
    if (verdict.feedback.kind === "rejected") return verdict.feedback.reasons;
    if (verdict.feedback.kind !== "no_change" && verdict.feedback.kind !== "bad_needs_human") return [];
  }
  return [];
}

/** The last round that ran (its fix step was not skipped). */
export function lastRound(prior: Prior, rounds: number): number {
  let last = 0;
  for (let r = 0; r <= rounds; r++) if (!skipped(prior[`fix-${r}`])) last = r;
  return last;
}

// ---- the steps ----

const SKIPPED = (round: number): JsonObject => ({ skipped: true, round });

const issueSummary = (issue: SonarIssue): JsonObject =>
  JSON.parse(JSON.stringify({ rule: issue.rule, message: issue.message, path: issue.path, line: issue.line, component: issue.component })) as JsonObject;

function prBody(issue: SonarIssue): string {
  return [
    `Fixes SonarQube issue \`${issue.key}\` (rule \`${issue.rule}\`) at \`${issue.path ?? issue.component}${issue.line === undefined ? "" : `:${issue.line}`}\`:`,
    "",
    `> ${issue.message}`,
    "",
    "Opened by nightshift. It is never merged automatically; the SonarQube quality gate decides whether it stays open.",
  ].join("\n");
}

/** Why the last round of a job with an open PR failed, as comment lines. */
function closingReason(verdict: RoundVerdict): string[] {
  if (verdict.kind === "needs_human") {
    return [`the fixer asked for a human decision instead of repairing it: ${verdict.reason}`, "", "Options:", ...verdict.options.map((option) => `- ${option}`)];
  }
  const feedback = verdict.kind === "failed" ? verdict.feedback : undefined;
  if (feedback?.kind === "rejected") {
    return ["the last repair was rejected before it was pushed, after the quality gate had failed:", "", ...feedback.reasons.map((reason) => `- ${reason}`)];
  }
  if (feedback?.kind !== "gate") return ["the last repair round did not pass the tests, after the quality gate had failed."];
  return [
    "the SonarQube quality gate still fails.",
    "",
    "Failing conditions:",
    ...feedback.conditions.filter((c) => c.status === "ERROR").map((c) => `- \`${c.metricKey}\`: ${c.actualValue ?? "?"} (${c.comparator ?? "?"} ${c.errorThreshold ?? "?"})`),
    ...(feedback.newIssues.length === 0
      ? []
      : ["", "New issues:", ...feedback.newIssues.map((i) => `- \`${i.rule}\` at \`${i.path ?? i.component}${i.line === undefined ? "" : `:${i.line}`}\`: ${i.message}`)]),
  ];
}

function closingComment(rounds: number, verdict: RoundVerdict): string {
  const why = closingReason(verdict);
  return [
    REJECTED_MARKER,
    `Closing: ${verdict.kind === "needs_human" ? "this needs a human decision" : "rejected by the quality gate"}. After ${rounds} repair round${rounds === 1 ? "" : "s"}, ${why[0]}`,
    ...why.slice(1),
    "",
    "The branch is kept for review.",
  ].join("\n");
}

/** The saga of a sonar-fix job: worktree, then fix, test, pr and gate for each round, then done. */
export function sonarFixSteps(job: Job, context: JobContext, deps: GatekeeperDeps): SagaStep[] {
  const { config, dataDir } = deps;
  const now = deps.now ?? Date.now;
  const log = deps.log ?? (() => undefined);
  const repo: RepoConfig = repoNamed(config, job.repo);
  const issue = parseIssue(job.payload["issue"]);
  if (issue === undefined) throw new Error(`sonar-fix job ${job.step_id}: payload.issue is not a Sonar issue`);
  const id = safeId(job.step_id);
  const clonePath = join(dataDir, "repos", safeId(repo.name));
  const worktree = join(dataDir, "worktrees", id);
  const stateDir = join(dataDir, "tirion");
  const gateDir = join(dataDir, "gate");
  const inFlight = deps.inFlight ?? openInFlightTracker(join(gateDir, "in-flight.json"));
  const branch = branchFor(issue.key);
  const rounds = config.sonarFix.maxRepairRounds;
  const gitContext = (): GitContext => ({ remoteUrl: repo.cloneUrl, token: deps.githubToken(), cloneTimeoutMs: repo.cloneTimeoutMs });
  const protectedPaths = repo.issues?.exclude ?? [];
  /** Checks the whole committed change against the base branch; `rejected` says why it must not be pushed. */
  const checkChange = async (): Promise<{ base: string; rejected: string[]; empty: boolean }> => {
    const base = await mergeBase(worktree, repo.defaultBranch, gitContext());
    const changes = await readChanges(worktree, base);
    return { base, rejected: changeViolations(changes, protectedPaths), empty: changes.length === 0 };
  };
  const installSpec =
    repo.installCommand === undefined ? undefined : { command: repo.installCommand, timeoutMs: repo.installTimeoutMs };
  const promptTestCommand = testPromptCommandForIssue(repo, issue.path);
  const shouldRun = (prior: Prior, round: number): boolean =>
    round === 0 ? true : roundVerdict(prior, round - 1, promptTestCommand).kind === "failed";

  // What the morning report says about this job; copied into the run log with the worktree and done steps.
  const issueFacts = {
    repo: repo.name,
    issue: issue.key,
    rule: issue.rule,
    message: issue.message,
    file: `${issue.path ?? issue.component}${issue.line === undefined ? "" : `:${issue.line}`}`,
  };

  const worktreeStep: SagaStep = {
    stepId: "worktree",
    run: async () => {
      if (installSpec !== undefined || existsSync(join(clonePath, ".git", "HEAD"))) {
        await ensureBaseCheckout(clonePath, repo.defaultBranch, gitContext(), installSpec);
      } else {
        await ensureClone(clonePath, repo.defaultBranch, gitContext());
      }
      const { created } = await ensureWorktree(clonePath, worktree, branch, repo.defaultBranch);
      await ensureWorktreeInstalled(clonePath, worktree, installSpec);
      return { ...issueFacts, branch, worktree, base: await headSha(worktree), created };
    },
    compensate: () => undefined,
  };

  const stateFile = (key: string, kind: "base" | "budget" | "fallback-budget") => join(stateDir, `${safeId(key)}.${kind}`);

  const fixStep = (round: number): SagaStep => ({
    stepId: `fix-${round}`,
    run: async ({ stepId, idempotencyKey, priorResults = {} }) => {
      if (!shouldRun(priorResults, round)) return SKIPPED(round);
      if (deps.nightEnd !== undefined && context.now >= deps.nightEnd.deadline) {
        throw new StepParked(`${NIGHT_OVER_REASON}; ${stepId} not started`, deps.nightEnd.resumeAt, NIGHT_OVER_REASON, false);
      }
      mkdirSync(stateDir, { recursive: true });
      // The round's starting commit, kept across restarts so compensation can return to it.
      const baseFile = stateFile(idempotencyKey, "base");
      if (!existsSync(baseFile)) writeFileSync(baseFile, await headSha(worktree));
      const base = readFileSync(baseFile, "utf8").trim();
      // One budget unit per round, taken once even if the round is re-run after a restart.
      const budgetFile = stateFile(idempotencyKey, "budget");
      if (!existsSync(budgetFile)) {
        if (!(await deps.budget.take(`${job.step_id} ${stepId}`))) {
          throw new StepParked(
            `${stepId}: spend budget reached (${deps.budget.used()}/${deps.budget.max} tirion runs tonight, ${deps.budget.night})`,
            nextNightStart(now()),
            "spend budget reached; waits for the next night",
            false,
          );
        }
        writeFileSync(budgetFile, "");
      }
      const selection = selectModel(config, "fixer", context, deps.fallbackBudget);
      let choice = selection.choice;
      let fallback = selection.fallback;
      let fallbackExhausted = selection.fallbackExhausted === true;
      const fallbackBudgetFile = stateFile(idempotencyKey, "fallback-budget");
      if (fallback && deps.fallbackBudget !== undefined && !existsSync(fallbackBudgetFile)) {
        if (await deps.fallbackBudget.take(`${job.step_id} ${stepId}`)) {
          writeFileSync(fallbackBudgetFile, "");
        } else {
          choice = modelFor(config, "fixer");
          fallback = false;
          fallbackExhausted = true;
        }
      }
      if (fallbackExhausted && deps.fallbackBudget !== undefined) {
        log(
          `job ${job.step_id} ${stepId}: fallback budget used up (${deps.fallbackBudget.used()}/${deps.fallbackBudget.max}), waiting for the Claude limit to reset`,
        );
      }
      if (fallback) log(`job ${job.step_id} ${stepId}: limited too long, running on fallback model ${describeModel(choice)}`);
      const previous = round === 0 ? undefined : roundVerdict(priorResults, round - 1, promptTestCommand);
      const prompt =
        previous?.kind === "failed" ? repairPrompt(previous.feedback, promptTestCommand, protectedPaths) : fixPrompt(issue, promptTestCommand, protectedPaths);
      const promptFile = join(dataDir, "prompts", `${id}-${stepId}.md`);
      mkdirSync(join(dataDir, "prompts"), { recursive: true });
      writeFileSync(promptFile, `${prompt}\n`);
      const sessionId = round === 0 ? undefined : latest(undefined, priorResults, "session_id");
      let omegaSession: string | undefined;
      const tirion = tirionStep({
        stepId,
        worktree,
        promptFile,
        stateDir,
        providerProfile: choice.profile,
        baseModel: choice.model,
        defaultLimitWaitMs: config.limits.defaultWaitMs,
        onSession: (session) => void (omegaSession = session),
        log,
        now,
        ...(typeof sessionId === "string" ? { resumeSessionId: sessionId } : {}),
        ...(deps.tirionBin === undefined ? {} : { bin: deps.tirionBin }),
        ...(deps.tirionRunner === undefined ? {} : { runner: deps.tirionRunner }),
        ...(deps.sleep === undefined ? {} : { sleep: deps.sleep }),
      });
      const result = obj(await tirion.run({ stepId, idempotencyKey, priorResults }));
      const reply = parseNeedsHuman(typeof result["final_text"] === "string" ? result["final_text"] : undefined);
      if (reply.kind === "asked") {
        // Nothing is committed: whatever it may have touched is never pushed.
        rmSync(budgetFile, { force: true });
        rmSync(fallbackBudgetFile, { force: true });
        log(`job ${job.step_id} ${stepId}: needs a human: ${reply.reason}`);
        return { ...result, round, model: describeModel(choice), fallback, needs_human: { reason: reply.reason, options: [...reply.options] } };
      }
      const message = `Fix ${issue.rule} at ${issue.path ?? issue.component} (${issue.key})`;
      const committed = await commitAll(worktree, message);
      const changed = committed || (await headSha(worktree)) !== base;
      if (changed && previous?.kind === "failed" && previous.feedback.kind === "rejected") {
        // Back to what is on the remote (or where the branch started), so no rejected commit is pushed as history.
        const start = latest(undefined, priorResults, "pushed_sha") ?? obj(priorResults["worktree"])["base"];
        if (typeof start === "string") await squashOnto(worktree, start, message);
      }
      const sha = await headSha(worktree);
      // The base file stays: if this result is lost to a crash, compensation still resets to it. The
      // budget marker goes: a re-run then runs Tirion again, and that real run is counted.
      rmSync(budgetFile, { force: true });
      rmSync(fallbackBudgetFile, { force: true });
      return {
        ...result,
        round,
        model: describeModel(choice),
        fallback,
        changed,
        sha,
        ...(reply.kind === "malformed" ? { needs_human_error: reply.problem } : {}),
        ...(omegaSession === undefined ? {} : { omega_session_id: omegaSession }),
      };
    },
    compensate: async ({ idempotencyKey, afterWait }) => {
      const killed = killRecordedGroup(pidFilePath(stateDir, idempotencyKey));
      const baseFile = stateFile(idempotencyKey, "base");
      if (existsSync(baseFile)) await resetTo(worktree, readFileSync(baseFile, "utf8").trim());
      log(
        afterWait
          ? `job ${job.step_id} fix-${round}: carrying on after the wait, from the round's starting commit`
          : `job ${job.step_id} fix-${round}: compensated (${killed ? "killed leftover tirion group, " : ""}worktree back to the round's start)`,
      );
    },
  });

  const testStep = (round: number): SagaStep => ({
    stepId: `test-${round}`,
    run: async ({ priorResults = {} }) => {
      const fix = priorResults[`fix-${round}`];
      if (skipped(fix) || obj(fix)["needs_human"] !== undefined) return SKIPPED(round);
      // Before the no-change check: a round that leaves an earlier violation in place is still rejected for it.
      const { base, rejected, empty } = await checkChange();
      if (rejected.length > 0) {
        log(`job ${job.step_id}: round ${round} rejected before any push: ${rejected.join("; ")}`);
        return { round, passed: false, rejected, base };
      }
      // After the rules check, so a rule broken by the same round is still reported as such.
      const problem = obj(fix)["needs_human_error"];
      if (typeof problem === "string") return { round, passed: false, needs_human_error: problem };
      if (empty || obj(fix)["changed"] !== true) return { round, passed: false, no_change: true };
      await ensureWorktreeInstalled(clonePath, worktree, installSpec);
      const changedFiles = repo.packages.length > 0 ? await changedFilesBetween(worktree, repo.defaultBranch, gitContext()) : [];
      const selected = selectPackageTests(repo, changedFiles);
      const commands = selected.commands.map((c) => ({
        command: c.command,
        timeoutMs: deps.testTimeoutMs ?? c.timeoutMs,
      }));
      const run = await runTestCommands(worktree, commands);
      return {
        round,
        passed: run.passed,
        exit_code: run.exitCode,
        output_tail: run.outputTail,
        test_ms: run.durationMs,
        ...(run.failedCommand === undefined ? {} : { test_command: run.failedCommand }),
      };
    },
    compensate: () => undefined,
  });

  const prStep = (round: number): SagaStep => ({
    stepId: `pr-${round}`,
    run: async ({ priorResults = {} }) => {
      if (obj(priorResults[`test-${round}`])["passed"] !== true) return SKIPPED(round);
      const targetRepo = `${repo.owner}/${repo.repo}`;
      if (targetRepo !== repo.fork) {
        throw new Error(`fork safety: repo ${repo.name} fork "${repo.fork}" does not match "${targetRepo}"`);
      }
      // The tests ran since the check, and an older version may have journaled them without one.
      const { rejected } = await checkChange();
      if (rejected.length > 0) throw new Error(`change rejected, nothing pushed: ${rejected.join("; ")}`);
      const pushedAt = now();
      await pushBranch(worktree, branch, gitContext());
      const sha = await headSha(worktree);
      const github = deps.github();
      // Reuse the open PR from this branch: a restart (or a repair round) never opens a second one.
      const existing = await github.findOpenPullRequest(repo.fork, branch);
      const pr =
        existing ??
        (await github.createPullRequest(repo.fork, {
          title: `Fix ${issue.rule}: ${issue.message}`.slice(0, 200),
          head: branch,
          base: repo.base,
          body: prBody(issue),
        }));
      inFlight.mark(repo.name, job.step_id);
      if (existing === undefined) log(`job ${job.step_id}: opened PR #${pr.number} ${pr.url}`);
      return { round, pr_number: pr.number, pr_url: pr.url, sha, pushed_sha: sha, pushed_at: pushedAt, reused: existing !== undefined };
    },
    compensate: () => undefined,
  });

  const gateStep = (round: number): SagaStep => ({
    stepId: `gate-${round}`,
    run: async ({ idempotencyKey, priorResults = {} }) => {
      const pr = obj(priorResults[`pr-${round}`]);
      if (skipped(priorResults[`pr-${round}`]) || typeof pr["pr_number"] !== "number") return SKIPPED(round);
      const prNumber = pr["pr_number"];
      const pushedAt = typeof pr["pushed_at"] === "number" ? pr["pushed_at"] : now();
      const pollOpts = {
        timeoutMs: deps.gatePoll?.timeoutMs ?? repo.gateTimeoutMs,
        initialDelayMs: deps.gatePoll?.initialDelayMs ?? DEFAULT_POLL.initialDelayMs,
        maxDelayMs: deps.gatePoll?.maxDelayMs ?? DEFAULT_POLL.maxDelayMs,
        factor: deps.gatePoll?.factor ?? DEFAULT_POLL.factor,
      };
      const gateStateFile = join(gateDir, `${safeId(idempotencyKey)}.json`);
      let state: { startedAt: number; polls: number; delayMs: number } = {
        startedAt: now(),
        polls: 1,
        delayMs: pollOpts.initialDelayMs,
      };
      if (existsSync(gateStateFile)) {
        try {
          const parsed = JSON.parse(readFileSync(gateStateFile, "utf8")) as { startedAt?: number; polls?: number; delayMs?: number };
          if (typeof parsed.startedAt === "number" && typeof parsed.polls === "number" && typeof parsed.delayMs === "number") {
            state = { startedAt: parsed.startedAt, polls: parsed.polls, delayMs: parsed.delayMs };
          }
        } catch {
          // Ignore corrupt gate poll state; start fresh.
        }
      }
      const check = await deps.sonar().checkPrGate(repo.sonarProjectKey, prNumber, {
        ...(typeof pr["sha"] === "string" ? { commitSha: pr["sha"] } : {}),
        // Sonar dates have whole seconds
        analyzedAfter: pushedAt - 1000,
      });
      if (check.status === "PENDING") {
        const remaining = pollOpts.timeoutMs - (now() - state.startedAt);
        if (remaining <= 0) {
          rmSync(gateStateFile, { force: true });
          log(`job ${job.step_id}: quality gate on PR #${prNumber} (round ${round}): gate never answered after ${pollOpts.timeoutMs} ms`);
          return JSON.parse(
            JSON.stringify({ round, gate_status: "TIMEOUT", conditions: [], new_issues: [], polls: state.polls }),
          ) as JsonObject;
        }
        const waitMs = Math.min(state.delayMs, remaining);
        mkdirSync(gateDir, { recursive: true });
        writeFileSync(
          gateStateFile,
          JSON.stringify({
            startedAt: state.startedAt,
            polls: state.polls + 1,
            delayMs: nextDelay(state.delayMs, pollOpts),
          }),
        );
        throw new StepParked(
          `gate-${round}: waiting for SonarQube quality gate on PR #${prNumber}`,
          now() + waitMs,
          "waiting for SonarQube quality gate",
          false,
          "gate",
        );
      }
      rmSync(gateStateFile, { force: true });
      log(`job ${job.step_id}: quality gate on PR #${prNumber} (round ${round}): ${check.status}`);
      return JSON.parse(
        JSON.stringify({
          round,
          gate_status: check.status,
          conditions: check.conditions,
          new_issues: check.newIssues.map((newIssue) => issueSummary(newIssue)),
          polls: state.polls,
        }),
      ) as JsonObject;
    },
    compensate: () => undefined,
  });

  const doneStep: SagaStep = {
    stepId: "done",
    run: async ({ priorResults = {} }) => {
      const last = lastRound(priorResults, rounds);
      const verdict = roundVerdict(priorResults, last, promptTestCommand);
      const prNumber = latest(undefined, priorResults, "pr_number");
      const prUrl = latest(undefined, priorResults, "pr_url");
      const base = {
        ...issueFacts,
        rounds: last + 1,
        branch,
        ...(typeof prNumber === "number" ? { pr_number: prNumber } : {}),
        ...(typeof prUrl === "string" ? { pr_url: prUrl } : {}),
      };
      try {
        if (verdict.kind === "passed") {
          log(`job ${job.step_id}: quality gate passed; PR #${String(prNumber)} stays open for review`);
          return { ...base, result: "passed" };
        }
        if (verdict.kind === "timeout") {
          log(`job ${job.step_id}: gate never answered in time; PR #${String(prNumber)} stays open`);
          return { ...base, result: "gate timeout" };
        }
        const asked = verdict.kind === "needs_human" ? { reason: verdict.reason, options: [...verdict.options] } : undefined;
        if (typeof prNumber !== "number" && asked !== undefined) {
          log(`job ${job.step_id}: left for you to decide; nothing was pushed and no PR was opened`);
          return { ...base, result: "needs human", needs_human: asked };
        }
        const reasons = finalRejection(priorResults, last, promptTestCommand);
        if (typeof prNumber !== "number" && reasons.length > 0) {
          log(`job ${job.step_id}: no allowed fix after ${last} repair round(s); nothing was pushed and no PR was opened`);
          return { ...base, result: "change rejected", rejected: [...reasons] };
        }
        if (typeof prNumber !== "number") {
          log(`job ${job.step_id}: tests still fail after ${last} repair round(s); no PR was opened`);
          return { ...base, result: "tests failing" };
        }
        const github = deps.github();
        const comments = await github.listComments(repo.fork, prNumber);
        if (!comments.some((body) => body.includes(REJECTED_MARKER))) await github.addComment(repo.fork, prNumber, closingComment(last, verdict));
        await github.closePullRequest(repo.fork, prNumber);
        if (asked !== undefined) {
          log(`job ${job.step_id}: left for you to decide; closed PR #${prNumber} (branch kept)`);
          return { ...base, result: "needs human", needs_human: asked };
        }
        if (reasons.length > 0) {
          log(`job ${job.step_id}: no allowed fix after ${last} repair round(s); closed PR #${prNumber} (branch kept)`);
          return { ...base, result: "change rejected", rejected: [...reasons] };
        }
        log(`job ${job.step_id}: rejected by gate after ${last} repair round(s); closed PR #${prNumber} (branch kept)`);
        return { ...base, result: "rejected by gate" };
      } finally {
        inFlight.clear(repo.name, job.step_id);
      }
    },
    compensate: () => undefined,
  };

  /**
   * Removes the worktree once the job is over: after `done`, and when a step fails (a failure is final: the
   * queue never retries it). A parked step is waiting or will be retried, so it keeps its worktree.
   */
  const releasingWorktree = (step: SagaStep): SagaStep => ({
    ...step,
    run: async (stepContext) => {
      try {
        const result = await step.run(stepContext);
        if (step.stepId === doneStep.stepId) await dropWorktree(deps, job.repo, job.step_id);
        return result;
      } catch (error) {
        if (!(error instanceof StepParked)) await dropWorktree(deps, job.repo, job.step_id);
        throw error;
      }
    },
  });

  const roundSteps = Array.from({ length: rounds + 1 }, (_, r) => [fixStep(r), testStep(r), prStep(r), gateStep(r)]).flat();
  return withRunLog([worktreeStep, ...roundSteps, doneStep].map(releasingWorktree), { jobId: job.step_id, path: runLogPath(dataDir), now });
}

/** The saga of a sonar-sweep job: one step that sweeps the repo's project and enqueues its top issues. */
export function sonarSweepSteps(job: Job, deps: GatekeeperDeps): SagaStep[] {
  const repo = repoNamed(deps.config, job.repo);
  const sweep: SagaStep = {
    stepId: "sweep",
    run: async () => {
      const snapshot = await deps.sonar().sweep(repo.sonarProjectKey);
      const attempted = deps.attempted?.() ?? new Set<string>();
      const { eligible, leftOut } = filterIssues(snapshot.issues, repo.issues);
      const fresh = eligible.filter((issue) => !attempted.has(fixJobId(repo.name, issue.key)));
      const listed = readSkipList(deps.config.sonarFix.skipIssuesFile);
      // A branch on the fork is an earlier night's work, whatever became of its PR. A GitHub error fails the sweep.
      const skipReason = async (issue: SonarIssue): Promise<string | undefined> => {
        if (listed.has(issue.key)) return "in skip file";
        const github = deps.github();
        const branch = branchFor(issue.key);
        if (!(await github.branchExists(repo.fork, branch))) return undefined;
        const pr = await github.findPullRequest(repo.fork, branch);
        return `branch already on the fork (${pr === undefined ? "no PR" : `PR #${pr.number}`})`;
      };
      // Every check is done before the first job is queued, so a failed sweep queues nothing.
      const { picked, skipped } = await pickNewIssues((n) => topIssues({ issues: fresh }, n), deps.config.sonarFix.topIssues, skipReason);
      for (const { key, reason } of skipped) deps.log?.(`skip ${key}: ${reason}`);
      let enqueued = 0;
      for (const issue of picked) if (!deps.enqueue(fixJob(repo.name, issue)).deduped) enqueued++;
      deps.log?.(
        `sweep ${repo.name}: ${snapshot.issues.length} open issues${repo.issues === undefined ? "" : ` (${leftOut} left out by the issues filter)`}, picked ${picked.length}, ` +
          `enqueued ${enqueued} fix job(s) (${picked.length - enqueued} already queued, ${skipped.length} skipped)`,
      );
      return { repo: repo.name, issues: snapshot.issues.length, left_out: leftOut, picked: picked.map((i) => i.key), enqueued, deduped: picked.length - enqueued };
    },
    compensate: () => undefined,
  };
  return withRunLog([sweep], { jobId: job.step_id, path: runLogPath(deps.dataDir), ...(deps.now === undefined ? {} : { now: deps.now }) });
}

/** Holds new fix jobs once tonight's Tirion budget is spent. */
export function budgetAdmission(budget: TirionBudget) {
  return (job: Job, now: number) =>
    job.type !== SONAR_FIX_TYPE || budget.hasRoom()
      ? undefined
      : {
          reason: `spend budget reached: ${budget.used()}/${budget.max} tirion runs tonight (${budget.night}); no new fix jobs`,
          until: nextNightStart(now),
        };
}

/**
 * Holds a fix job that has no worktree yet while the disk holding them has less than `minFreeBytes` free, so the
 * worker waits for space instead of crashing on ENOSPC. A job that already has its worktree needs no new space.
 */
export function diskAdmission(
  dataDir: string,
  freeBytes: (path: string) => number = freeBytesAt,
  minFreeBytes: number = LOW_DISK_BYTES,
  retryMs: number = LOW_DISK_RETRY_MS,
) {
  return (job: Job, now: number): Hold | undefined => {
    if (job.type !== SONAR_FIX_TYPE || existsSync(join(worktreesDir(dataDir), safeId(job.step_id)))) return undefined;
    let free: number;
    try {
      free = freeBytes(dataDir);
    } catch {
      return undefined; // unknown free space must not stop the night
    }
    return free < minFreeBytes ? { reason: `low disk: ${gib(free)} GiB free`, until: now + retryMs } : undefined;
  };
}

/**
 * Enforces both tonight's Tirion spend budget and the per-repo concurrent in-flight PR cap.
 * Jobs that already have an open in-flight PR are always admitted so they can finish polling or
 * repairing and free their slot.
 */
export function gatekeeperAdmission(
  budget: TirionBudget,
  inFlight: InFlightPrTracker,
  config: NightshiftConfig,
  queue?: Pick<WorkQueue, "list">,
  disk?: (job: Job, now: number) => Hold | undefined,
) {
  const budgetCheck = budgetAdmission(budget);
  return (job: Job, now: number) => {
    if (job.type !== SONAR_FIX_TYPE) return undefined;
    if (inFlight.has(job.repo, job.step_id)) return undefined;
    const lowDisk = disk?.(job, now);
    if (lowDisk !== undefined) return lowDisk;
    const budgetHold = budgetCheck(job, now);
    if (budgetHold !== undefined) return budgetHold;
    const repo = repoNamed(config, job.repo);
    const active = inFlight.count(repo.name, queue);
    if (active < repo.maxInFlightPrs) return undefined;
    const gateWaiters = (queue?.list() ?? []).filter(
      (item) =>
        item.state === "queued" &&
        item.lastError?.startsWith(GATE_WAIT_REASON_PREFIX) &&
        typeof item.notBefore === "number",
    );
    const nextGateAt = gateWaiters.length > 0 ? Math.min(...gateWaiters.map((item) => item.notBefore!)) : now + 15_000;
    return {
      reason: `in-flight PR cap reached (${active}/${repo.maxInFlightPrs} PRs waiting for gate on ${repo.name})`,
      until: Math.max(now + 1, nextGateAt),
    };
  };
}
