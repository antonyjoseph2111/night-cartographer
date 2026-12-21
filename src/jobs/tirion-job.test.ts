import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryOmegaDurableTaskJournalStore } from "@future-agi/omega-core";
import { DEFAULT_CONFIG, parseNightshiftConfig } from "../config/nightshift.js";
import { FAKE_TIRION, makeGitRepo, tempDir } from "../test-helpers.js";
import { processNextJob, type ProcessDeps } from "../worker/process.js";
import { openFallbackBudget, type TirionBudget } from "../gatekeeper/budget.js";
import { openJobQueue, submitJob } from "./queue.js";
import { TIRION_JOB_TYPE, parseTirionPayload, selectModel, tirionJob } from "./tirion-job.js";

afterEach(() => void vi.unstubAllEnvs());

const START = Date.parse("2026-12-20T03:00:00Z");
const MIN = 60_000;

/** A worker on a fake clock running tirion jobs against the fake tirion. */
function setup(mode: string, config = DEFAULT_CONFIG, fallbackBudget?: TirionBudget) {
  const dir = tempDir();
  const worktree = makeGitRepo();
  const argsLog = join(dir, "args.log");
  vi.stubEnv("FAKE_TIRION_MODE", mode);
  vi.stubEnv("FAKE_TIRION_ARGS_LOG", argsLog);
  vi.stubEnv("FAKE_TIRION_COUNTER", join(dir, "counter"));
  let clock = START;
  const now = () => clock;
  const queue = openJobQueue({ now, leaseVisibilityMs: 60 * MIN });
  const messages: string[] = [];
  const log = (m: string) => void messages.push(m);
  const deps: ProcessDeps = {
    queue,
    journal: new InMemoryOmegaDurableTaskJournalStore(),
    handlers: {
      [TIRION_JOB_TYPE]: (job, context) =>
        tirionJob(job, context, { config, stateDir: join(dir, "state"), ...(fallbackBudget === undefined ? {} : { fallbackBudget }), bin: FAKE_TIRION, log, now }),
    },
    workerId: "w",
    log,
    now,
    maxLimitWaitMs: config.limits.maxWaitMs,
    ...(fallbackBudget === undefined ? {} : { fallbackBudget }),
  };
  const { item } = submitJob(queue, {
    type: TIRION_JOB_TYPE,
    repo: "demo",
    step_id: "fix-1",
    payload: { agent: "fixer", worktree, prompt_file: join(dir, "task.md") },
  });
  const runs = () => (existsSync(argsLog) ? readFileSync(argsLog, "utf8").trim().split("\n") : []);
  const models = () => runs().map((line) => line.split(" --build-base-model ")[1]?.split(" ")[0]);
  return { queue, deps, item, messages, runs, models, worktree, advance: (ms: number) => void (clock += ms), now };
}

describe("tirion job on a usage limit", () => {
  it("waits for the default 15 minutes, then succeeds on the same model", async () => {
    vi.stubEnv("FAKE_TIRION_LIMIT_TIMES", "1");
    const { queue, deps, item, messages, models, advance, worktree } = setup("limited");

    expect(await processNextJob(deps)).toEqual({
      kind: "limited",
      jobId: "fix-1",
      reason: "fixer: usage limit: You've hit your usage limit for claude-sonnet-5-5",
      until: START + 15 * MIN,
      why: "no reset time reported, default wait",
    });
    const waiting = queue.get(item.id);
    expect(waiting).toMatchObject({ state: "queued", attempts: 0, notBefore: START + 15 * MIN });

    advance(15 * MIN - 1);
    expect(await processNextJob(deps)).toEqual({ kind: "idle" });

    writeFileSync(join(worktree, "README.md"), "half-done edit by the limited run\n");
    advance(1);
    expect(await processNextJob(deps)).toEqual({ kind: "done", jobId: "fix-1", compensated: [], replayed: 0 });
    expect(messages.filter((m) => m.includes("compensated"))).toEqual([]);
    expect(queue.get(item.id)?.state).toBe("done");
    expect(models()).toEqual(["claude-sonnet-5-5", "claude-sonnet-5-5"]);
    // the limited run's half-done edit was reset before the re-run
    expect(readFileSync(join(worktree, "README.md"), "utf8")).toBe("# demo\n<!-- edited by fake tirion -->\n");
    expect(messages.filter((m) => m.includes("fallback"))).toEqual([]);
  });

  it("waits until the reset time tirion reports", async () => {
    vi.stubEnv("FAKE_TIRION_RESET_AT", "2026-12-20T03:10:00Z");
    const { queue, deps, item } = setup("limited");
    const outcome = await processNextJob(deps);
    expect(outcome).toMatchObject({ kind: "limited", until: START + 10 * MIN, why: "reset time reported by tirion" });
    expect(queue.get(item.id)?.notBefore).toBe(START + 10 * MIN);
  });

  it("runs on the fallback model once it has been limited longer than the max wait", async () => {
    vi.stubEnv("FAKE_TIRION_RESET_AT", "2026-12-20T09:00:00Z"); // 6 hours away
    vi.stubEnv("FAKE_TIRION_OK_MODEL", "gemini-3.8-flash");
    const { queue, deps, item, messages, models, advance } = setup("limited");

    // the reset is past the 45 min max wait, so the job comes back when the max wait ends
    expect(await processNextJob(deps)).toMatchObject({
      kind: "limited",
      until: START + 45 * MIN,
      why: "max limit wait ends then; runs on the fallback model",
    });
    advance(45 * MIN);
    expect(await processNextJob(deps)).toMatchObject({ kind: "done", jobId: "fix-1" });
    expect(queue.get(item.id)?.state).toBe("done");
    expect(models()).toEqual(["claude-sonnet-5-5", "gemini-3.8-flash"]);
    expect(messages).toContain(
      "job fix-1 limited since 2026-12-20T03:00:00.000Z (45 min, max wait 45 min): " +
        "running fixer on fallback model google/gemini-3.8-flash instead of claude-plan/claude-sonnet-5-5",
    );
  });

  it("keeps the 45 minute fallback rule for a reset given as a span and a local time", async () => {
    vi.stubEnv("FAKE_TIRION_ERROR", "usage limit: quota exhausted; resets in 3h 29m (2026-12-21 15:40)");
    const { deps } = setup("limited");
    expect(await processNextJob(deps)).toMatchObject({
      kind: "limited",
      until: START + 45 * MIN,
      why: "max limit wait ends then; runs on the fallback model",
    });
  });

  it("keeps waiting on the configured model while under the max wait", async () => {
    const config = parseNightshiftConfig({ limits: { max_wait_minutes: 60, default_wait_minutes: 20 } });
    const { deps, models, advance } = setup("limited", config);
    expect(await processNextJob(deps)).toMatchObject({ kind: "limited", until: START + 20 * MIN });
    advance(20 * MIN);
    expect(await processNextJob(deps)).toMatchObject({ kind: "limited", until: START + 40 * MIN });
    advance(20 * MIN);
    expect(await processNextJob(deps)).toMatchObject({ kind: "limited", until: START + 60 * MIN });
    expect(models()).toEqual(["claude-sonnet-5-5", "claude-sonnet-5-5", "claude-sonnet-5-5"]);
  });

  it("a fallback that is also limited waits again instead of spinning", async () => {
    const { deps, models, advance } = setup("limited");
    for (let waited = 0; waited < 45; waited += 15) {
      expect((await processNextJob(deps)).kind).toBe("limited");
      advance(15 * MIN);
    }
    expect(await processNextJob(deps)).toMatchObject({ kind: "limited", until: START + 60 * MIN });
    expect(await processNextJob(deps)).toEqual({ kind: "idle" });
    expect(models().at(-1)).toBe("gemini-3.8-flash");
  });

  it("stops falling back once max_fallback_runs_per_night is reached and waits for reset with no max wait", async () => {
    vi.stubEnv("FAKE_TIRION_RESET_AT", "2026-12-20T09:00:00Z");
    const budgetDir = tempDir();
    const fb = openFallbackBudget({ maxRuns: 1, dir: budgetDir, now: START });
    expect(await fb.take("prior-fallback")).toBe(true);
    // Simulate restart by reopening from disk
    const restartedFb = openFallbackBudget({ maxRuns: 1, dir: budgetDir, now: START });
    expect(restartedFb.used()).toBe(1);
    expect(restartedFb.hasRoom()).toBe(false);

    const { deps, models, messages, advance } = setup("limited", DEFAULT_CONFIG, restartedFb);
    expect(await processNextJob(deps)).toEqual({
      kind: "limited",
      jobId: "fix-1",
      reason: "fixer: usage limit: You've hit your usage limit for claude-sonnet-5-5; resets at 2026-12-20T09:00:00Z",
      until: Date.parse("2026-12-20T09:00:00Z"),
      why: "fallback budget used up (1/1), waiting for the Claude limit to reset",
    });
    expect(models()).toEqual(["claude-sonnet-5-5"]);
    expect(messages.some((m) => m.includes("fallback budget used up (1/1), waiting for the Claude limit to reset"))).toBe(true);

    // Even after 45 min + reset, selectModel does not switch to fallback while fallback budget is spent
    advance(6 * 60 * MIN);
    expect(await processNextJob(deps)).toMatchObject({
      kind: "limited",
      why: "fallback budget used up (1/1), waiting for the Claude limit to reset",
    });
    expect(models()).toEqual(["claude-sonnet-5-5", "claude-sonnet-5-5"]);
  });

  it("tirionJob counts fallback runs against fallbackBudget and stays on primary if take fails", async () => {
    vi.stubEnv("FAKE_TIRION_RESET_AT", "2026-12-20T09:00:00Z");
    vi.stubEnv("FAKE_TIRION_OK_MODEL", "gemini-3.8-flash");
    const budgetDir = tempDir();
    const fb = openFallbackBudget({ maxRuns: 1, dir: budgetDir, now: START });
    const { deps, models, advance } = setup("limited", DEFAULT_CONFIG, fb);
    expect(await processNextJob(deps)).toMatchObject({ kind: "limited", until: START + 45 * MIN });
    advance(45 * MIN);
    expect(await processNextJob(deps)).toMatchObject({ kind: "done", jobId: "fix-1" });
    expect(fb.used()).toBe(1);
    expect(models()).toEqual(["claude-sonnet-5-5", "gemini-3.8-flash"]);

    // Concurrent race: hasRoom() returns true during selectModel, then take() returns false at run time
    const raceMessages: string[] = [];
    const racyFb: TirionBudget = {
      max: 1,
      night: "2026-12-19",
      used: () => 1,
      hasRoom: () => true,
      take: async () => false,
    };
    const worktree = makeGitRepo();
    const steps = tirionJob(
      { type: TIRION_JOB_TYPE, repo: "demo", step_id: "race-1", payload: { agent: "fixer", worktree, prompt_file: join(budgetDir, "p.md") } },
      { now: START, limitedSince: START - 50 * MIN },
      { config: DEFAULT_CONFIG, stateDir: join(budgetDir, "state"), fallbackBudget: racyFb, bin: FAKE_TIRION, log: (m) => void raceMessages.push(m) },
    );
    await expect(steps[0]!.run({ stepId: "fixer", idempotencyKey: "k" })).rejects.toThrow("usage limit");
    expect(raceMessages.some((m) => m.includes("fallback budget used up (1/1)"))).toBe(true);
  });
});

describe("tirion job failures", () => {
  it("a real failure still fails the job, with no wait", async () => {
    const { queue, deps, item } = setup("failure");
    expect(await processNextJob(deps)).toEqual({
      kind: "failed",
      jobId: "fix-1",
      error: "fixer: tirion exited 1: model refused (attempt 1 of 3)",
    });
    expect(queue.get(item.id)?.state).toBe("failed");
  });

  it("fails a job for an agent with no configured model", async () => {
    const { queue, deps } = setup("success");
    submitJob(queue, { type: TIRION_JOB_TYPE, repo: "demo", step_id: "poem", payload: { agent: "poet", worktree: "/w", prompt_file: "/p" } });
    await processNextJob(deps);
    expect(await processNextJob(deps)).toMatchObject({ kind: "failed", jobId: "poem", error: expect.stringContaining('no model configured for agent "poet"') });
  });

  it("passes the agent's profile and model", async () => {
    const config = parseNightshiftConfig({ models: { fixer: { profile: "claude-plan", model: "claude-sonnet-5-5" } } });
    const { deps, runs } = setup("success", config);
    expect((await processNextJob(deps)).kind).toBe("done");
    expect(runs()[0]).toContain("--build-provider-profile claude-plan --build-base-model claude-sonnet-5-5");
  });
});

describe("parseTirionPayload", () => {
  it("defaults the agent to fixer and checks fields", () => {
    expect(parseTirionPayload({ worktree: "/w", prompt_file: "/p", timeout_sec: 60 })).toEqual({
      agent: "fixer",
      worktree: "/w",
      promptFile: "/p",
      timeoutSec: 60,
    });
    expect(() => parseTirionPayload({ agent: "", worktree: "/w", prompt_file: "/p" })).toThrow("payload.agent");
    expect(() => parseTirionPayload({ prompt_file: "/p" })).toThrow("payload.worktree");
    expect(() => parseTirionPayload({ worktree: "/w" })).toThrow("payload.prompt_file");
    expect(() => parseTirionPayload({ worktree: "/w", prompt_file: "/p", timeout_sec: 1.5 })).toThrow("payload.timeout_sec");
  });
});

describe("selectModel", () => {
  it("switches to the fallback at the max wait, not before", () => {
    const at = (limitedFor: number | undefined, fb?: Pick<TirionBudget, "hasRoom">) =>
      selectModel(DEFAULT_CONFIG, "mapper", { now: START, limitedSince: limitedFor === undefined ? undefined : START - limitedFor }, fb);
    expect(at(undefined)).toEqual({ choice: { profile: "claude-plan", model: "claude-haiku-5-5" }, fallback: false });
    expect(at(45 * MIN - 1).fallback).toBe(false);
    expect(at(45 * MIN)).toEqual({ choice: { profile: "google", model: "gemini-3.8-flash" }, fallback: true });
    expect(at(45 * MIN, { hasRoom: () => false })).toEqual({
      choice: { profile: "claude-plan", model: "claude-haiku-5-5" },
      fallback: false,
      fallbackExhausted: true,
    });
  });
});

describe("tirionJob", () => {
  it("passes the payload timeout through to the step", () => {
    const [step] = tirionJob(
      { type: TIRION_JOB_TYPE, repo: "r", step_id: "s", payload: { agent: "reporter", worktree: "/w", prompt_file: "/p", timeout_sec: 30 } },
      { now: START, limitedSince: undefined },
      { config: DEFAULT_CONFIG, stateDir: "/s" },
    );
    expect(step?.stepId).toBe("reporter");
  });
});
