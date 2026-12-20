import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryOmegaDurableTaskJournalStore } from "@future-agi/omega-core";
import { DEFAULT_CONFIG, parseNightshiftConfig } from "../config/nightshift.js";
import { FAKE_TIRION, makeGitRepo, tempDir } from "../test-helpers.js";
import { processNextJob, type ProcessDeps } from "../worker/process.js";
import { openJobQueue, submitJob } from "./queue.js";
import { TIRION_JOB_TYPE, parseTirionPayload, selectModel, tirionJob } from "./tirion-job.js";

afterEach(() => void vi.unstubAllEnvs());

const START = Date.parse("2026-12-20T03:00:00Z");
const MIN = 60_000;

/** A worker on a fake clock running tirion jobs against the fake tirion. */
function setup(mode: string, config = DEFAULT_CONFIG) {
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
      [TIRION_JOB_TYPE]: (job, context) => tirionJob(job, context, { config, stateDir: join(dir, "state"), bin: FAKE_TIRION, log, now }),
    },
    workerId: "w",
    log,
    now,
    maxLimitWaitMs: config.limits.maxWaitMs,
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
    expect(await processNextJob(deps)).toEqual({ kind: "done", jobId: "fix-1", compensated: ["fixer"], replayed: 0 });
    expect(queue.get(item.id)?.state).toBe("done");
    expect(models()).toEqual(["claude-sonnet-5-5", "claude-sonnet-5-5"]);
    // the limited run's half-done edit was reset before the re-run
    expect(readFileSync(join(worktree, "README.md"), "utf8")).toBe("# demo\n<!-- edited by fake tirion -->\n");
    expect(messages.filter((m) => m.includes("fallback"))).toEqual([]);
  });

  it("waits until the reset time tirion reports", async () => {
    vi.stubEnv("FAKE_TIRION_RESET_AT", "2026-12-20T03:40:00Z");
    const { queue, deps, item } = setup("limited");
    const outcome = await processNextJob(deps);
    expect(outcome).toMatchObject({ kind: "limited", until: START + 40 * MIN, why: "reset time reported by tirion" });
    expect(queue.get(item.id)?.notBefore).toBe(START + 40 * MIN);
  });

  it("runs on the fallback model once it has been limited longer than the max wait", async () => {
    vi.stubEnv("FAKE_TIRION_RESET_AT", "2026-12-20T09:00:00Z"); // 6 hours away
    vi.stubEnv("FAKE_TIRION_OK_MODEL", "gemini-flash-latest");
    const { queue, deps, item, messages, models, advance } = setup("limited");

    // the reset is past the 2 h max wait, so the job comes back when the max wait ends
    expect(await processNextJob(deps)).toMatchObject({
      kind: "limited",
      until: START + 120 * MIN,
      why: "max limit wait ends then; runs on the fallback model",
    });
    advance(120 * MIN);
    expect(await processNextJob(deps)).toMatchObject({ kind: "done", jobId: "fix-1" });
    expect(queue.get(item.id)?.state).toBe("done");
    expect(models()).toEqual(["claude-sonnet-5-5", "gemini-flash-latest"]);
    expect(messages).toContain(
      "job fix-1 limited since 2026-12-20T03:00:00.000Z (120 min, max wait 120 min): " +
        "running fixer on fallback model google/gemini-flash-latest instead of claude-plan/claude-sonnet-5-5",
    );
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
    for (let waited = 0; waited < 120; waited += 15) {
      expect((await processNextJob(deps)).kind).toBe("limited");
      advance(15 * MIN);
    }
    expect(await processNextJob(deps)).toMatchObject({ kind: "limited", until: START + 135 * MIN });
    expect(await processNextJob(deps)).toEqual({ kind: "idle" });
    expect(models().at(-1)).toBe("gemini-flash-latest");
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
    const at = (limitedFor: number | undefined) =>
      selectModel(DEFAULT_CONFIG, "mapper", { now: START, limitedSince: limitedFor === undefined ? undefined : START - limitedFor });
    expect(at(undefined)).toEqual({ choice: { profile: "claude-plan", model: "claude-haiku-5-5" }, fallback: false });
    expect(at(120 * MIN - 1).fallback).toBe(false);
    expect(at(120 * MIN)).toEqual({ choice: { profile: "google", model: "gemini-flash-latest" }, fallback: true });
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
