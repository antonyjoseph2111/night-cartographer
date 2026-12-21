import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileOmegaDurableTaskJournalStore, type WorkQueue } from "@future-agi/omega-core";
import { branchSha, fakeGitHub, fakeSonar, makeFork, rawIssue } from "../../test/fixtures/gatekeeper/fakes.js";
import { parseNightshiftConfig } from "../config/nightshift.js";
import { createGitHubClient } from "../github/client.js";
import { openJobQueue, recoverStaleWork, submitJob } from "../jobs/queue.js";
import { journalPath, queuePath } from "../paths.js";
import { generateReport } from "../report/generate.js";
import { runSaga, type SagaStep } from "../saga/saga.js";
import { createSonarClient } from "../sonar/client.js";
import { createSonarHttp } from "../sonar/http.js";
import { FAKE_TIRION, noSleep, tempDir, waitFor } from "../test-helpers.js";
import type { TirionRunner } from "../tirion/runner.js";
import { drainQueue, processNextJob, type JobHandler, type ProcessDeps, type ProcessOutcome } from "../worker/process.js";
import { nextNightStart, openFallbackBudget, openTirionBudget } from "./budget.js";
import { openInFlightTracker } from "./in-flight.js";
import type { RunLogEvent } from "./run-log.js";
import {
  REJECTED_MARKER,
  SONAR_FIX_TYPE,
  SONAR_SWEEP_TYPE,
  budgetAdmission,
  fixJob,
  gatekeeperAdmission,
  runLogPath,
  sonarFixSteps,
  sonarSweepSteps,
  sweepJob,
  type GatekeeperDeps,
} from "./sonar-fix.js";

afterEach(() => void vi.unstubAllEnvs());

const PROJECT = "acme_shop";
const ISSUE_KEY = "AY-bug-1";
const BRANCH = `nightshift/sonar-${ISSUE_KEY}`;
const FIX_ID = `sonar-fix:shop:${ISSUE_KEY}`;
const PASSES = 'grep -q "edited by fake tirion" README.md';
const noTimers = { setInterval: () => 0, clearInterval: () => undefined };

interface Scenario {
  readonly gates: readonly ("OK" | "ERROR")[];
  readonly testCommand?: string;
  readonly maxRepairRounds?: number;
  readonly maxRuns?: number;
  readonly issues?: number;
}

function setup(scenario: Scenario) {
  const dataDir = tempDir();
  const argsLog = join(dataDir, "tirion-args.log");
  vi.stubEnv("FAKE_TIRION_MODE", "success");
  vi.stubEnv("FAKE_TIRION_ARGS_LOG", argsLog);
  const fork = makeFork();
  const config = parseNightshiftConfig({
    repos: [{ name: "shop", fork: "acme/shop", sonarProjectKey: PROJECT, testCommand: scenario.testCommand ?? PASSES, defaultBranch: "main", cloneUrl: fork }],
    sonar_fix: { top_issues: 5, max_repair_rounds: scenario.maxRepairRounds ?? 2 },
    budget: { max_tirion_runs_per_night: scenario.maxRuns ?? 20 },
  });
  const github = fakeGitHub("acme/shop");
  const issues = [rawIssue(ISSUE_KEY, PROJECT, "BUG", "MAJOR", 1), rawIssue("AY-smell-2", PROJECT, "CODE_SMELL", "MINOR", 2)].slice(0, scenario.issues ?? 1);
  const sonar = fakeSonar({ projectKey: PROJECT, issues, gates: scenario.gates, fork, branchOf: (n) => github.prs.find((p) => p.number === n)?.head });
  const sonarClient = createSonarClient({
    http: createSonarHttp({ baseUrl: "https://sonarcloud.io", token: "sq-token", organization: "acme" }, sonar.fetch),
    organization: "acme",
    sleep: noSleep,
    poll: { timeoutMs: 2000, initialDelayMs: 1 },
  });
  const budget = openTirionBudget({ maxRuns: scenario.maxRuns ?? 20, dir: join(dataDir, "budget"), now: Date.now() });
  const messages: string[] = [];
  const log = (m: string) => void messages.push(m);
  let queue: WorkQueue = openJobQueue({ filePath: queuePath(dataDir) });
  const gatekeeper: GatekeeperDeps = {
    config,
    dataDir,
    sonar: () => sonarClient,
    github: () => createGitHubClient({ token: "gh-token" }, github.fetch),
    githubToken: () => "gh-token",
    budget,
    enqueue: (job) => submitJob(queue, job),
    tirionBin: FAKE_TIRION,
    sleep: noSleep,
    log,
  };
  /** Worker deps on the queue and journal files; `crashAt` makes that step hang after its effects, like a killed worker. */
  const worker = (crashAt?: { step: string; crashed: () => void }): ProcessDeps => {
    const wrap = (steps: SagaStep[]): SagaStep[] =>
      crashAt === undefined
        ? steps
        : steps.map((s) =>
            s.stepId !== crashAt.step
              ? s
              : {
                  ...s,
                  run: async (ctx) => {
                    await s.run(ctx);
                    crashAt.crashed();
                    return new Promise<never>(() => undefined);
                  },
                },
          );
    const handlers: Record<string, JobHandler> = {
      [SONAR_SWEEP_TYPE]: (job) => wrap(sonarSweepSteps(job, gatekeeper)),
      [SONAR_FIX_TYPE]: (job, context) => wrap(sonarFixSteps(job, context, gatekeeper)),
    };
    return {
      queue,
      journal: new FileOmegaDurableTaskJournalStore(journalPath(dataDir)),
      handlers,
      workerId: "w",
      log,
      timers: noTimers,
      admit: budgetAdmission(budget),
    };
  };
  /** A new worker process: fresh queue and journal objects on the same files, stale leases returned. */
  const restart = (): void => {
    queue = openJobQueue({ filePath: queuePath(dataDir) });
    recoverStaleWork(queue, Date.now());
  };
  const drain = (deps = worker()): Promise<ProcessOutcome[]> => drainQueue(deps, { exitWhenIdle: true, pollMs: 0, sleep: noSleep });
  const runLog = (): RunLogEvent[] =>
    existsSync(runLogPath(dataDir)) ? readFileSync(runLogPath(dataDir), "utf8").trim().split("\n").map((l) => JSON.parse(l) as RunLogEvent) : [];
  const done = () => runLog().filter((e) => e.jobId === FIX_ID && e.step === "done");
  const tirionRuns = () => (existsSync(argsLog) ? readFileSync(argsLog, "utf8").trim().split("\n") : []);
  const fixJobs = () => queue.list().filter((item) => item.kind === SONAR_FIX_TYPE);
  submitJob(queue, sweepJob("shop", "2026-12-19"));
  return { dataDir, fork, github, sonar, budget, messages, worker, restart, drain, runLog, done, tirionRuns, fixJobs, queue: () => queue };
}

describe("sonar-fix job", () => {
  it("a fix that passes the gate the first time leaves its PR open", async () => {
    const s = setup({ gates: ["OK"] });
    const outcomes = await s.drain();
    expect(outcomes.map((o) => o.kind)).toEqual(["done", "done"]);
    expect(s.done()).toEqual([expect.objectContaining({ outcome: "passed", prNumber: 1, sessionId: "sess_fake1234" })]);
    expect(s.github.prs).toEqual([expect.objectContaining({ number: 1, head: BRANCH, base: "main", state: "open", comments: [] })]);
    expect(s.github.prs[0]?.title).toBe("Fix typescript:S2259: BUG AY-bug-1 needs a fix");
    expect(branchSha(s.fork, BRANCH)).toBeDefined();
    expect(s.tirionRuns()).toHaveLength(1);
    expect(s.tirionRuns()[0]).toContain("--build-provider-profile claude-plan --build-base-model claude-sonnet-5-5");
    expect(s.budget.used()).toBe(1);

    const steps = s.runLog().filter((e) => e.jobId === FIX_ID);
    expect(steps.map((e) => [e.step, e.outcome])).toEqual([
      ["worktree", "ok"], ["fix-0", "ok"], ["test-0", "ok"], ["pr-0", "ok"], ["gate-0", "ok"],
      ["fix-1", "skipped"], ["test-1", "skipped"], ["pr-1", "skipped"], ["gate-1", "skipped"],
      ["fix-2", "skipped"], ["test-2", "skipped"], ["pr-2", "skipped"], ["gate-2", "skipped"],
      ["done", "passed"],
    ]);
    expect(steps.find((e) => e.step === "fix-0")).toMatchObject({ model: "claude-plan/claude-sonnet-5-5", sessionId: "sess_fake1234", prNumber: null });
    expect(steps.find((e) => e.step === "gate-0")).toMatchObject({ gateStatus: "OK", prNumber: 1 });
    expect(steps.every((e) => typeof e.durationMs === "number" && e.at !== "")).toBe(true);
    const prompt = readFileSync(join(s.dataDir, "prompts", "sonar-fix_shop_AY-bug-1-fix-0.md"), "utf8");
    expect(prompt).toContain("- Rule: typescript:S2259");
    expect(prompt).toContain("- File: README.md:1");
    expect(prompt).toContain("never\nmark the issue as false positive");
    expect(s.messages).toContain("sweep shop: 1 open issues, picked 1, enqueued 1 fix job(s) (0 already queued)");
  }, 30_000);

  it("a fix that fails the gate is repaired in the same Tirion session and passes", async () => {
    const s = setup({ gates: ["ERROR", "OK"] });
    await s.drain();
    expect(s.done()).toEqual([expect.objectContaining({ outcome: "passed", prNumber: 1 })]);
    expect(s.github.created()).toBe(1);
    expect(s.github.prs[0]?.state).toBe("open");
    expect(s.tirionRuns()).toHaveLength(2);
    expect(s.tirionRuns()[1]).toMatch(/^--resume sess_fake1234 --prompt @/);
    const repair = readFileSync(join(s.dataDir, "prompts", "sonar-fix_shop_AY-bug-1-fix-1.md"), "utf8");
    expect(repair).toContain("The SonarQube quality gate failed");
    expect(repair).toContain("- new_coverage: 41.0 (LT 80)");
    expect(repair).toContain("- typescript:S1854 at README.md:3: Remove this useless assignment.");
    expect(s.runLog().filter((e) => e.step.startsWith("gate-")).map((e) => e.gateStatus)).toEqual(["ERROR", "OK", null]);
    expect(s.sonar.analysedCommits()).toBe(2);
    expect(s.budget.used()).toBe(2);
  }, 30_000);

  it("a fix still failing after the last repair round is closed with a comment, branch kept", async () => {
    const s = setup({ gates: ["ERROR"] });
    await s.drain();
    expect(s.done()).toEqual([expect.objectContaining({ outcome: "rejected by gate", prNumber: 1 })]);
    expect(s.tirionRuns()).toHaveLength(3);
    const pr = s.github.prs[0];
    expect(pr?.state).toBe("closed");
    expect(pr?.comments).toHaveLength(1);
    expect(pr?.comments[0]).toContain(REJECTED_MARKER);
    expect(pr?.comments[0]).toContain("After 2 repair rounds, the SonarQube quality gate still fails.");
    expect(pr?.comments[0]).toContain("- `new_coverage`: 41.0 (LT 80)");
    expect(branchSha(s.fork, BRANCH)).toBeDefined();
    expect(s.messages).toContain(`job ${FIX_ID}: rejected by gate after 2 repair round(s); closed PR #1 (branch kept)`);
  }, 30_000);

  it("failing tests count as a failed round; the repair round fixes them", async () => {
    const s = setup({ gates: ["OK"], testCommand: 'test "$(grep -c "edited by fake tirion" README.md)" -ge 2' });
    await s.drain();
    expect(s.done()).toEqual([expect.objectContaining({ outcome: "passed", prNumber: 1 })]);
    expect(s.runLog().filter((e) => e.jobId === FIX_ID).map((e) => [e.step, e.outcome]).slice(0, 7)).toEqual([
      ["worktree", "ok"], ["fix-0", "ok"], ["test-0", "ok"], ["pr-0", "skipped"], ["gate-0", "skipped"], ["fix-1", "ok"], ["test-1", "ok"],
    ]);
    const repair = readFileSync(join(s.dataDir, "prompts", "sonar-fix_shop_AY-bug-1-fix-1.md"), "utf8");
    expect(repair).toContain("The tests failed:");
  }, 30_000);

  it("tests that never pass open no PR", async () => {
    const s = setup({ gates: ["OK"], testCommand: "echo broken; exit 3", maxRepairRounds: 1 });
    await s.drain();
    expect(s.done()).toEqual([expect.objectContaining({ outcome: "tests failing", prNumber: null })]);
    expect(s.github.prs).toEqual([]);
    expect(readFileSync(join(s.dataDir, "prompts", "sonar-fix_shop_AY-bug-1-fix-1.md"), "utf8")).toContain("exited 3");
  }, 30_000);

  it("a round in which Tirion changed nothing is a failed round", async () => {
    const s = setup({ gates: ["OK"], maxRepairRounds: 1 });
    vi.stubEnv("FAKE_TIRION_MODE", "nochange");
    await s.drain();
    expect(s.done()).toEqual([expect.objectContaining({ outcome: "tests failing" })]);
    expect(readFileSync(join(s.dataDir, "prompts", "sonar-fix_shop_AY-bug-1-fix-1.md"), "utf8")).toContain("changed no files");
  }, 30_000);
});

describe("the issues filter", () => {
  it("is applied before the top N are picked, and logs how many it left out", async () => {
    const dataDir = tempDir();
    const at = (key: string, path: string) => ({ ...rawIssue(key, PROJECT, "BUG", "MAJOR", 1), component: `${PROJECT}:${path}` });
    const issues = [at("A", "a/migrations/1.ts"), at("B", "b.css"), at("C", "src/z.ts")];
    const fetch = fakeSonar({ projectKey: PROJECT, issues, gates: ["OK"], fork: "", branchOf: () => undefined }).fetch;
    const config = parseNightshiftConfig({
      repos: [{ name: "shop", fork: "acme/shop", sonarProjectKey: PROJECT, testCommand: "true", defaultBranch: "main", issues: { include: ["**/*.ts"], exclude: ["**/migrations/**"] } }],
      sonar_fix: { top_issues: 1 },
    });
    const messages: string[] = [];
    const queued: string[] = [];
    const steps = sonarSweepSteps(sweepJob("shop", "2026-12-19"), {
      config,
      dataDir,
      sonar: () => createSonarClient({ http: createSonarHttp({ baseUrl: "https://sonarcloud.io", token: "t", organization: "acme" }, fetch), organization: "acme" }),
      github: () => createGitHubClient({ token: "gh" }),
      githubToken: () => undefined,
      budget: openTirionBudget({ maxRuns: 1, dir: join(dataDir, "budget"), now: Date.now() }),
      enqueue: (job) => {
        queued.push(job.step_id);
        return { deduped: false };
      },
      log: (m) => void messages.push(m),
    });
    await steps[0]?.run({ stepId: "sweep", idempotencyKey: "k" });
    expect(queued).toEqual(["sonar-fix:shop:C"]);
    expect(messages).toEqual(["sweep shop: 3 open issues (2 left out by the issues filter), picked 1, enqueued 1 fix job(s) (0 already queued)"]);
    expect(JSON.parse(readFileSync(runLogPath(dataDir), "utf8"))).toMatchObject({ data: { issues: 3, left_out: 2 } });
  });
});

describe("a restart in the middle of a step", () => {
  const cases: [string, readonly ("OK" | "ERROR")[], number, string][] = [
    ["sweep", ["OK"], 2, "passed"],
    ["worktree", ["OK"], 2, "passed"],
    ["fix-0", ["OK"], 2, "passed"],
    ["test-0", ["OK"], 2, "passed"],
    ["pr-0", ["OK"], 2, "passed"],
    ["gate-0", ["ERROR", "OK"], 2, "passed"],
    ["fix-1", ["ERROR", "OK"], 2, "passed"],
    ["pr-1", ["ERROR", "OK"], 2, "passed"],
    ["done", ["ERROR"], 1, "rejected by gate"],
  ];

  it.each(cases)("after %s duplicates no PR, job, comment or budget", async (step, gates, maxRepairRounds, result) => {
    const s = setup({ gates, maxRepairRounds });
    let crashed = false;
    if (step !== "sweep") expect((await processNextJob(s.worker())).kind).toBe("done");
    void processNextJob(s.worker({ step, crashed: () => void (crashed = true) }));
    await waitFor(() => crashed, 20_000);

    s.restart();
    await s.drain();

    // the run log has one event per attempt of a step, so a crashed `done` shows up twice
    expect(s.done().at(-1)).toMatchObject({ outcome: result });
    expect(s.fixJobs()).toHaveLength(1);
    expect(s.fixJobs()[0]?.state).toBe("done");
    expect(s.github.created()).toBe(1);
    expect(s.github.prs[0]?.comments.length ?? 0).toBeLessThanOrEqual(1);
    const rounds = gates.length === 1 && gates[0] === "ERROR" ? maxRepairRounds + 1 : gates.length;
    // a fix round that finished but was not journaled runs Tirion again, and the budget counts that real run
    expect(s.budget.used()).toBe(step.startsWith("fix-") ? rounds + 1 : rounds);
    expect(s.tirionRuns()).toHaveLength(s.budget.used());
    if (step === "fix-0") {
      // the re-run started from the round's base commit: one fix commit on the branch, not two
      expect(s.messages.some((m) => m.includes("fix-0: compensated"))).toBe(true);
      expect(readFileSync(join(s.dataDir, "worktrees", "sonar-fix_shop_AY-bug-1", "README.md"), "utf8").match(/edited by fake tirion/g)).toHaveLength(1);
    }
  }, 40_000);
});

describe("the spend budget", () => {
  it("stops new fix jobs once tonight's Tirion runs are spent", async () => {
    const s = setup({ gates: ["OK"], maxRuns: 1, issues: 2 });
    const outcomes = await s.drain();
    expect(outcomes.map((o) => o.kind)).toEqual(["done", "done", "held"]);
    const held = outcomes[2];
    expect(held).toMatchObject({ kind: "held", jobId: "sonar-fix:shop:AY-smell-2", reason: expect.stringContaining("spend budget reached: 1/1 tirion runs tonight") });
    expect(s.fixJobs().find((j) => j.idempotencyKey === "sonar-fix:shop:AY-smell-2")).toMatchObject({ state: "queued", attempts: 0 });
    expect(s.messages.some((m) => m.startsWith("job sonar-fix:shop:AY-smell-2 held (spend budget reached"))).toBe(true);
    expect(s.tirionRuns()).toHaveLength(1);
  }, 30_000);

  it("parks a job whose repair round finds the budget spent, without failing it", async () => {
    const s = setup({ gates: ["ERROR", "OK"], maxRuns: 1 });
    const outcomes = await s.drain();
    expect(outcomes.map((o) => o.kind)).toEqual(["done", "held"]);
    expect(outcomes[1]).toMatchObject({ reason: "fix-1: spend budget reached (1/1 tirion runs tonight, " + s.budget.night + ")" });
    expect(s.fixJobs()[0]).toMatchObject({ state: "queued", attempts: 0, notBefore: nextNightStart(Date.now()) });
    expect(s.runLog().at(-1)).toMatchObject({ step: "fix-1", outcome: "parked" });
  }, 30_000);
});

describe("fixer model", () => {
  it("runs on the fallback model once the job has been limited past the max wait", async () => {
    const s = setup({ gates: ["OK"], maxRepairRounds: 0 });
    await processNextJob(s.worker());
    const fix = s.fixJobs()[0];
    const job = { type: SONAR_FIX_TYPE, repo: "shop", step_id: FIX_ID, payload: fix?.payload["payload"] as never };
    const deps = s.worker();
    const steps = (deps.handlers[SONAR_FIX_TYPE] as JobHandler)(job, { now: Date.now(), limitedSince: Date.now() - 3 * 3_600_000 });
    const { receipt } = await runSaga({ taskId: "t", epochId: "e", steps, journal: deps.journal });
    expect(receipt.status).toBe("succeeded");
    expect(s.tirionRuns()[0]).toContain("--build-provider-profile google --build-base-model gemini-3.8-flash");
    expect(s.messages).toContain(`job ${FIX_ID} fix-0: limited too long, running on fallback model google/gemini-3.8-flash`);
  }, 30_000);

  it("enforces max_fallback_runs_per_night across restarts and waits for Claude reset when exhausted", async () => {
    const dataDir = tempDir();
    const fork = makeFork();
    const budgetDir = join(dataDir, "budget");
    const clock = Date.parse("2026-12-20T01:00:00Z");
    const config = parseNightshiftConfig({
      repos: [{ name: "shop", fork: "acme/shop", sonarProjectKey: PROJECT, testCommand: "true", defaultBranch: "main", cloneUrl: fork }],
      sonar_fix: { top_issues: 5, max_repair_rounds: 0 },
      budget: { max_tirion_runs_per_night: 10, max_fallback_runs_per_night: 1 },
    });
    const github = fakeGitHub("acme/shop");
    const issues = [rawIssue("AY-1", PROJECT, "BUG", "MAJOR", 1), rawIssue("AY-2", PROJECT, "BUG", "MAJOR", 2)];
    const sonar = fakeSonar({ projectKey: PROJECT, issues, gates: ["OK"], fork, branchOf: (n) => github.prs.find((p) => p.number === n)?.head });
    const sonarClient = createSonarClient({
      http: createSonarHttp({ baseUrl: "https://sonarcloud.io", token: "sq", organization: "acme" }, sonar.fetch),
      organization: "acme",
      sleep: noSleep,
    });
    const modelsUsed: string[] = [];
    const tirionRunner: TirionRunner = async (inv) => {
      const mIdx = inv.args.indexOf("--build-base-model");
      const model = mIdx >= 0 ? (inv.args[mIdx + 1] ?? "") : "";
      modelsUsed.push(model);
      if (model === "claude-sonnet-5-5") {
        return {
          exitCode: 1,
          signal: null,
          stderr: "429",
          stdout: JSON.stringify({
            schema_version: 1,
            exit_code: 1,
            exit_classification: "failure",
            error: "usage limit; resets at 2026-12-20T08:00:00Z",
          }),
        };
      }
      const cdIdx = inv.args.indexOf("--cd");
      writeFileSync(join(cdIdx >= 0 ? (inv.args[cdIdx + 1] ?? "") : "", "README.md"), `fixed by ${model}\n`);
      return {
        exitCode: 0,
        signal: null,
        stderr: "",
        stdout: JSON.stringify({ schema_version: 1, exit_code: 0, exit_classification: "success", session_id: "sf", final_text: "ok" }),
      };
    };

    const budget = openTirionBudget({ maxRuns: 10, dir: budgetDir, now: clock });
    let fallbackBudget = openFallbackBudget({ maxRuns: 1, dir: budgetDir, now: clock });
    const messages: string[] = [];
    const queue = openJobQueue({ filePath: queuePath(dataDir), now: () => clock });
    const makeGatekeeper = (fb: typeof fallbackBudget): GatekeeperDeps => ({
      config,
      dataDir,
      sonar: () => sonarClient,
      github: () => createGitHubClient({ token: "gh" }, github.fetch),
      githubToken: () => "gh",
      budget,
      fallbackBudget: fb,
      enqueue: (job) => submitJob(queue, job),
      tirionRunner,
      sleep: noSleep,
      now: () => clock,
      log: (m) => void messages.push(m),
    });

    // Job 1 has been limited for > 45 min -> uses the 1 allowed fallback run
    const job1 = fixJob("shop", issues[0]! as never);
    const steps1 = sonarFixSteps(job1, { now: clock, limitedSince: clock - 50 * 60_000 }, makeGatekeeper(fallbackBudget));
    const res1 = await runSaga({ taskId: job1.step_id, epochId: "e1", steps: steps1, journal: new FileOmegaDurableTaskJournalStore(journalPath(dataDir)) });
    expect(res1.receipt.status).toBe("succeeded");
    expect(fallbackBudget.used()).toBe(1);

    // Simulate worker restart: reopen fallbackBudget from disk
    fallbackBudget = openFallbackBudget({ maxRuns: 1, dir: budgetDir, now: clock });
    expect(fallbackBudget.used()).toBe(1);
    expect(fallbackBudget.hasRoom()).toBe(false);

    // Job 2 is past max wait, but fallback budget (1/1) is spent -> stays on Claude and waits for Claude reset
    const job2 = fixJob("shop", issues[1]! as never);
    submitJob(queue, job2);
    const outcome2 = await processNextJob({
      queue,
      journal: new FileOmegaDurableTaskJournalStore(journalPath(dataDir)),
      handlers: { [SONAR_FIX_TYPE]: (j, c) => sonarFixSteps(j, c, makeGatekeeper(fallbackBudget)) },
      workerId: "w",
      now: () => clock,
      maxLimitWaitMs: config.limits.maxWaitMs,
      fallbackBudget,
      timers: noTimers,
      log: (m) => void messages.push(m),
    });
    expect(outcome2).toMatchObject({
      kind: "limited",
      until: Date.parse("2026-12-20T08:00:00Z"),
      why: "fallback budget used up (1/1), waiting for the Claude limit to reset",
    });
    expect(modelsUsed).toEqual(["gemini-3.8-flash", "claude-sonnet-5-5"]);
    expect(messages.some((m) => m.includes("fallback budget used up (1/1), waiting for the Claude limit to reset"))).toBe(true);
  }, 30_000);

  it("refuses a job whose payload holds no issue", () => {
    const s = setup({ gates: ["OK"] });
    const deps = s.worker();
    expect(() => (deps.handlers[SONAR_FIX_TYPE] as JobHandler)({ type: SONAR_FIX_TYPE, repo: "shop", step_id: "x", payload: {} }, { now: 0, limitedSince: undefined })).toThrow(
      "payload.issue is not a Sonar issue",
    );
  });
});

describe("fixJob and sweepJob", () => {
  it("keys fix jobs by repo and issue, sweeps by repo and night", () => {
    expect(sweepJob("shop", "2026-12-19").step_id).toBe("sonar-sweep:shop:2026-12-19");
    const issue = { key: "K/1", rule: "r", message: "m", component: "p:a.ts", path: "a.ts", line: undefined, type: undefined, severity: undefined, impacts: [] };
    expect(fixJob("shop", issue)).toEqual({ type: SONAR_FIX_TYPE, repo: "shop", step_id: "sonar-fix:shop:K/1", payload: { issue: { key: "K/1", rule: "r", message: "m", component: "p:a.ts", path: "a.ts", impacts: [] } } });
  });

  it("the data dir keeps one worktree per job", async () => {
    const s = setup({ gates: ["OK"] });
    await s.drain();
    expect(readdirSync(join(s.dataDir, "worktrees"))).toEqual(["sonar-fix_shop_AY-bug-1"]);
  }, 30_000);
});

describe("monorepo gatekeeper features", () => {
  it("runs only the tests and typecheck for packages touched by the diff, or default when none match", async () => {
    const dataDir = tempDir();
    const fork = makeFork();
    const ranLog = join(dataDir, "ran-commands.log");
    const logCmd = (label: string) => `echo "${label}" >> ${ranLog}`;
    const config = parseNightshiftConfig({
      repos: [
        {
          name: "actual",
          owner: "antonyjoseph2111",
          repo: "actual",
          base: "master",
          defaultBranch: "master",
          sonarProjectKey: "antonyjoseph2111_actual",
          cloneUrl: fork,
          testCommand: logCmd("default"),
          packages: {
            "packages/loot-core": {
              commands: [logCmd("core:node"), logCmd("core:web")],
              typecheck: logCmd("core:typecheck"),
            },
            "packages/desktop-client": {
              commands: [logCmd("web:test")],
              typecheck: logCmd("web:typecheck"),
            },
          },
        },
      ],
      sonar_fix: { top_issues: 5, max_repair_rounds: 0 },
      budget: { max_tirion_runs_per_night: 10 },
    });
    // Ensure fork has master branch
    const { git: runGit } = await import("./git.js");
    await runGit(fork, ["branch", "-m", "main", "master"]);

    const github = fakeGitHub("antonyjoseph2111/actual");
    const issues = [
      { ...rawIssue("K-core", "antonyjoseph2111_actual", "BUG", "MAJOR", 1), component: "antonyjoseph2111_actual:packages/loot-core/src/a.ts" },
      { ...rawIssue("K-root", "antonyjoseph2111_actual", "CODE_SMELL", "MINOR", 1), component: "antonyjoseph2111_actual:README.md" },
    ];
    const sonar = fakeSonar({
      projectKey: "antonyjoseph2111_actual",
      issues,
      gates: ["OK"],
      fork,
      branchOf: (n) => github.prs.find((p) => p.number === n)?.head,
    });
    const sonarClient = createSonarClient({
      http: createSonarHttp({ baseUrl: "https://sonarcloud.io", token: "sq", organization: "antonyjoseph2111" }, sonar.fetch),
      organization: "antonyjoseph2111",
      sleep: noSleep,
    });
    const argValue = (args: readonly string[], flag: string): string => {
      const idx = args.indexOf(flag);
      return idx >= 0 ? (args[idx + 1] ?? "") : "";
    };
    const tirionRunner: TirionRunner = async (inv) => {
      const worktreeDir = argValue(inv.args, "--cd");
      const promptPath = argValue(inv.args, "--prompt").replace(/^@/, "");
      const promptText = existsSync(promptPath) ? readFileSync(promptPath, "utf8") : "";
      const target = promptText.includes("packages/loot-core/src/a.ts")
        ? join(worktreeDir, "packages/loot-core/src/a.ts")
        : join(worktreeDir, "README.md");
      mkdirSync(join(target, ".."), { recursive: true });
      writeFileSync(target, "// fixed\n");
      return {
        exitCode: 0,
        signal: null,
        stderr: "",
        stdout: JSON.stringify({ schema_version: 1, exit_code: 0, exit_classification: "success", session_id: "sess_1", final_text: "fixed" }),
      };
    };
    const queue = openJobQueue({ filePath: queuePath(dataDir) });
    const budget = openTirionBudget({ maxRuns: 10, dir: join(dataDir, "budget"), now: Date.now() });
    const inFlight = openInFlightTracker(join(dataDir, "gate", "in-flight.json"));
    const gatekeeper: GatekeeperDeps = {
      config,
      dataDir,
      sonar: () => sonarClient,
      github: () => createGitHubClient({ token: "gh", allowedTargets: [{ repo: "antonyjoseph2111/actual", base: "master" }] }, github.fetch),
      githubToken: () => "gh",
      budget,
      inFlight,
      enqueue: (job) => submitJob(queue, job),
      tirionRunner,
      sleep: noSleep,
    };
    submitJob(queue, sweepJob("actual", "2026-12-20"));
    const outcomes = await drainQueue(
      {
        queue,
        journal: new FileOmegaDurableTaskJournalStore(journalPath(dataDir)),
        handlers: {
          [SONAR_SWEEP_TYPE]: (job) => sonarSweepSteps(job, gatekeeper),
          [SONAR_FIX_TYPE]: (job, ctx) => sonarFixSteps(job, ctx, gatekeeper),
        },
        workerId: "w",
        timers: noTimers,
        admit: gatekeeperAdmission(budget, inFlight, config, queue),
      },
      { exitWhenIdle: true, pollMs: 0, sleep: noSleep },
    );
    expect(outcomes.map((o) => o.kind)).toEqual(["done", "done", "done"]);
    const commandsRan = readFileSync(ranLog, "utf8").trim().split("\n");
    expect(commandsRan).toEqual(["core:typecheck", "core:node", "core:web", "default"]);
    expect(github.prs.every((p) => p.base === "master")).toBe(true);
  }, 30_000);

  it("keeps working on other jobs while PRs wait for slow CI and enforces the per-repo in-flight cap", async () => {
    const dataDir = tempDir();
    const fork = makeFork();
    let clock = Date.parse("2026-12-20T01:00:00Z");
    const now = () => clock;
    const sleep = async (ms: number) => {
      clock += ms;
    };
    const config = parseNightshiftConfig({
      repos: [
        {
          name: "shop",
          fork: "acme/shop",
          sonarProjectKey: "acme_shop",
          testCommand: "true",
          defaultBranch: "main",
          cloneUrl: fork,
          gateTimeoutMinutes: 30,
          maxInFlightPrs: 2,
        },
      ],
      sonar_fix: { top_issues: 5, max_repair_rounds: 0 },
      budget: { max_tirion_runs_per_night: 10 },
    });
    const github = fakeGitHub("acme/shop");
    const checksPerPr = new Map<number, number>();
    const sonarFetch = async (url: string) => {
      const parsed = new URL(url);
      const path = parsed.pathname.replace(/^\/+/, "");
      const pr = Number(parsed.searchParams.get("pullRequest"));
      const ok = (body: unknown) => ({ status: 200, ok: true, text: async () => JSON.stringify(body) });
      if (path === "api/measures/component_tree") {
        return ok({ paging: { total: 0 }, baseComponent: { key: "acme_shop", measures: [{ metric: "bugs", value: "4" }] }, components: [] });
      }
      if (path === "api/hotspots/search") return ok({ paging: { total: 0 }, hotspots: [] });
      if (path === "api/issues/search") {
        if (!Number.isNaN(pr) && pr > 0) return ok({ paging: { total: 0 }, issues: [] });
        const issues = [1, 2, 3, 4].map((i) => rawIssue(`AY-${i}`, "acme_shop", "BUG", "MAJOR", i));
        return ok({ paging: { total: issues.length }, issues });
      }
      if (path === "api/project_pull_requests/list") {
        const pullRequests = github.prs.map((p) => ({
          key: String(p.number),
          analysisDate: new Date(clock).toISOString(),
          commit: { sha: branchSha(fork, p.head) },
        }));
        return ok({ pullRequests });
      }
      if (path === "api/qualitygates/project_status") {
        const seen = (checksPerPr.get(pr) ?? 0) + 1;
        checksPerPr.set(pr, seen);
        // Pending on the first poll for every PR; OK on the second poll.
        if (seen < 2) return { status: 404, ok: false, text: async () => '{"errors":[{"msg":"not ready"}]}' };
        return ok({ projectStatus: { status: "OK", conditions: [{ status: "OK", metricKey: "new_coverage", comparator: "LT", errorThreshold: "80", actualValue: "90.0" }] } });
      }
      throw new Error(`unexpected sonar route ${path}`);
    };
    const sonarClient = createSonarClient({
      http: createSonarHttp({ baseUrl: "https://sonarcloud.io", token: "sq", organization: "acme" }, sonarFetch),
      organization: "acme",
      sleep,
      now,
    });
    let fixCounter = 0;
    const tirionRunner: TirionRunner = async (inv) => {
      fixCounter++;
      const idx = inv.args.indexOf("--cd");
      const worktreeDir = idx >= 0 ? (inv.args[idx + 1] ?? "") : "";
      writeFileSync(join(worktreeDir, "README.md"), `fix ${fixCounter}\n`);
      return {
        exitCode: 0,
        signal: null,
        stderr: "",
        stdout: JSON.stringify({ schema_version: 1, exit_code: 0, exit_classification: "success", session_id: `s${fixCounter}`, final_text: "ok" }),
      };
    };
    const queue = openJobQueue({ filePath: queuePath(dataDir), now });
    const budget = openTirionBudget({ maxRuns: 10, dir: join(dataDir, "budget"), now: clock });
    const inFlight = openInFlightTracker(join(dataDir, "gate", "in-flight.json"));
    let maxObservedInFlight = 0;
    const gatekeeper: GatekeeperDeps = {
      config,
      dataDir,
      sonar: () => sonarClient,
      github: () => createGitHubClient({ token: "gh" }, github.fetch),
      githubToken: () => "gh",
      budget,
      inFlight,
      enqueue: (job) => submitJob(queue, job),
      tirionRunner,
      gatePoll: { initialDelayMs: 5_000, maxDelayMs: 10_000, factor: 2 },
      sleep,
      now,
    };
    submitJob(queue, sweepJob("shop", "2026-12-20"));
    const outcomes = await drainQueue(
      {
        queue,
        journal: new FileOmegaDurableTaskJournalStore(journalPath(dataDir)),
        handlers: {
          [SONAR_SWEEP_TYPE]: (job) => sonarSweepSteps(job, gatekeeper),
          [SONAR_FIX_TYPE]: (job, ctx) => sonarFixSteps(job, ctx, gatekeeper),
        },
        workerId: "w",
        now,
        timers: noTimers,
        admit: gatekeeperAdmission(budget, inFlight, config, queue),
        onOutcome: () => {
          maxObservedInFlight = Math.max(maxObservedInFlight, inFlight.count("shop", queue));
        },
      },
      { exitWhenIdle: true, pollMs: 0, sleep },
    );

    expect(maxObservedInFlight).toBe(2);
    expect(outcomes.filter((o) => o.kind === "done")).toHaveLength(5);
    // every PR waited for its gate, and none of that is reported as undone
    expect(outcomes.flatMap((o) => (o.kind === "done" ? o.compensated : []))).toEqual([]);
    expect(outcomes.some((o) => o.kind === "waiting")).toBe(true);
    expect(outcomes.some((o) => o.kind === "held" && o.reason.includes("in-flight PR cap reached (2/2"))).toBe(true);
    expect(github.prs).toHaveLength(4);
    expect(inFlight.count("shop", queue)).toBe(0);
  }, 30_000);

  it('reports a gate wait timeout honestly as "gate never answered", not as a failure of the fix', async () => {
    const dataDir = tempDir();
    const fork = makeFork();
    let clock = Date.parse("2026-12-20T01:00:00Z");
    const now = () => clock;
    const sleep = async (ms: number) => {
      clock += ms;
    };
    const config = parseNightshiftConfig({
      repos: [
        {
          name: "shop",
          fork: "acme/shop",
          sonarProjectKey: "acme_shop",
          testCommand: "true",
          defaultBranch: "main",
          cloneUrl: fork,
          gateTimeoutMinutes: 30,
        },
      ],
      sonar_fix: { top_issues: 1, max_repair_rounds: 0 },
      budget: { max_tirion_runs_per_night: 5 },
    });
    const github = fakeGitHub("acme/shop");
    const sonarFetch = async (url: string) => {
      const path = new URL(url).pathname.replace(/^\/+/, "");
      const ok = (body: unknown) => ({ status: 200, ok: true, text: async () => JSON.stringify(body) });
      if (path === "api/measures/component_tree") return ok({ paging: { total: 0 }, baseComponent: { key: "acme_shop", measures: [] }, components: [] });
      if (path === "api/hotspots/search") return ok({ paging: { total: 0 }, hotspots: [] });
      if (path === "api/issues/search") return ok({ paging: { total: 1 }, issues: [rawIssue("AY-to", "acme_shop", "BUG", "MAJOR", 1)] });
      if (path === "api/project_pull_requests/list") return ok({ pullRequests: [] });
      if (path === "api/qualitygates/project_status") return { status: 404, ok: false, text: async () => '{"errors":[{"msg":"not ready"}]}' };
      throw new Error(`unexpected ${path}`);
    };
    const sonarClient = createSonarClient({
      http: createSonarHttp({ baseUrl: "https://sonarcloud.io", token: "sq", organization: "acme" }, sonarFetch),
      organization: "acme",
      sleep,
      now,
    });
    const tirionRunner: TirionRunner = async (inv) => {
      const idx = inv.args.indexOf("--cd");
      const worktreeDir = idx >= 0 ? (inv.args[idx + 1] ?? "") : "";
      writeFileSync(join(worktreeDir, "README.md"), "fixed\n");
      return {
        exitCode: 0,
        signal: null,
        stderr: "",
        stdout: JSON.stringify({ schema_version: 1, exit_code: 0, exit_classification: "success", session_id: "s1", final_text: "ok" }),
      };
    };
    const messages: string[] = [];
    const queue = openJobQueue({ filePath: queuePath(dataDir), now });
    const budget = openTirionBudget({ maxRuns: 5, dir: join(dataDir, "budget"), now: clock });
    const inFlight = openInFlightTracker(join(dataDir, "gate", "in-flight.json"));
    const gatekeeper: GatekeeperDeps = {
      config,
      dataDir,
      sonar: () => sonarClient,
      github: () => createGitHubClient({ token: "gh" }, github.fetch),
      githubToken: () => "gh",
      budget,
      inFlight,
      enqueue: (job) => submitJob(queue, job),
      tirionRunner,
      gatePoll: { initialDelayMs: 10 * 60_000, maxDelayMs: 10 * 60_000, factor: 1 },
      sleep,
      now,
      log: (m) => void messages.push(m),
    };
    submitJob(queue, sweepJob("shop", "2026-12-20"));
    const outcomes = await drainQueue(
      {
        queue,
        journal: new FileOmegaDurableTaskJournalStore(journalPath(dataDir)),
        handlers: {
          [SONAR_SWEEP_TYPE]: (job) => sonarSweepSteps(job, gatekeeper),
          [SONAR_FIX_TYPE]: (job, ctx) => sonarFixSteps(job, ctx, gatekeeper),
        },
        workerId: "w",
        now,
        timers: noTimers,
        admit: gatekeeperAdmission(budget, inFlight, config, queue),
      },
      { exitWhenIdle: true, pollMs: 0, sleep },
    );
    expect(outcomes.filter((o) => o.kind === "done")).toHaveLength(2);
    // PR stays open for review rather than being closed as a rejected fix
    expect(github.prs).toHaveLength(1);
    expect(github.prs[0]?.state).toBe("open");
    expect(messages.some((m) => m.includes("gate never answered in time; PR #1 stays open"))).toBe(true);

    const report = await generateReport({ dataDir, timeZone: "UTC", now: clock });
    expect(report.details).toContain("gate never answered");
    expect(report.main).not.toContain("_A rough night, honestly.");
  }, 30_000);
});
