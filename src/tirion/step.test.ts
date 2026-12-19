import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryOmegaDurableTaskJournalStore } from "@future-agi/omega-core";
import { runSaga } from "../saga/saga.js";
import { FAKE_TIRION, isAlive, makeGitRepo, tempDir, waitFor } from "../test-helpers.js";
import { pidFilePath } from "./process-group.js";
import { tirionStep, type TirionStepOptions } from "./step.js";

afterEach(() => void vi.unstubAllEnvs());

function setup(mode: string, extra: Partial<TirionStepOptions> = {}) {
  const worktree = makeGitRepo();
  const dir = tempDir();
  const argsFile = join(dir, "args.txt");
  vi.stubEnv("FAKE_TIRION_MODE", mode);
  vi.stubEnv("FAKE_TIRION_ARGS", argsFile);
  vi.stubEnv("FAKE_TIRION_COUNTER", join(dir, "counter"));
  vi.stubEnv("FAKE_TIRION_CHILD_PID", join(dir, "child.pid"));
  const sleeps: number[] = [];
  const messages: string[] = [];
  const step = tirionStep({
    stepId: "fix",
    worktree,
    promptFile: join(dir, "task.md"),
    stateDir: join(dir, "state"),
    bin: FAKE_TIRION,
    sleep: async (ms) => void sleeps.push(ms),
    log: (m) => void messages.push(m),
    ...extra,
  });
  const args = () => readFileSync(argsFile, "utf8").trim().split("\n");
  return { step, worktree, dir, args, sleeps, messages };
}

const ctx = { stepId: "fix", idempotencyKey: "task::epoch::fix" };

describe("tirionStep run", () => {
  it("runs tirion in the worktree and journals the session id", async () => {
    const { step, worktree, dir, args } = setup("success");
    expect(await step.run(ctx)).toEqual({
      session_id: "sess_fake1234",
      exit_classification: "success",
      final_text: "Added a comment.",
      exit_code: 0,
      attempts: 1,
    });
    expect(args()).toEqual([
      "--prompt", `@${join(dir, "task.md")}`, "--cd", worktree, "--format", "result-json",
      "--prompt-permission-mode", "fail-on-ask", "--timeout", "1200",
      "--build-provider-profile", "google", "--build-base-model", "gemini-flash-latest", "--in-process",
    ]);
  });

  it("retries exit 75 with backoff, then succeeds", async () => {
    vi.stubEnv("FAKE_TIRION_FAIL_TIMES", "2");
    const { step, sleeps, messages } = setup("flaky");
    expect(await step.run(ctx)).toMatchObject({ session_id: "sess_fake1234", attempts: 3 });
    expect(sleeps).toEqual([5000, 10000]);
    expect(messages[0]).toBe("fix: tirion lost its connection (exit 75): provider unreachable; retrying (attempt 2 of 3)");
  });

  it("gives up after maxAttempts exit-75 runs", async () => {
    const { step, sleeps } = setup("conn", { maxAttempts: 2, retryDelayMs: () => 1 });
    await expect(step.run(ctx)).rejects.toThrow("fix: tirion lost its connection (exit 75): provider unreachable (attempt 2 of 2)");
    expect(sleeps).toEqual([1]);
  });

  it("fails at once on a non-retryable exit", async () => {
    const { step, sleeps } = setup("failure");
    await expect(step.run(ctx)).rejects.toThrow("fix: tirion exited 1: model refused (attempt 1 of 3)");
    expect(sleeps).toEqual([]);
  });

  it("fails on output with no result JSON or no session id", async () => {
    await expect(setup("garbage").step.run(ctx)).rejects.toThrow("printed no result JSON");
    await expect(setup("nosession").step.run(ctx)).rejects.toThrow("has no session_id");
  });

  it("passes the timeout, provider and model options through", async () => {
    const { step, args } = setup("success", { timeoutSec: 60, providerProfile: "p", baseModel: "m" });
    await step.run(ctx);
    expect(args().join(" ")).toContain("--timeout 60 --build-provider-profile p --build-base-model m");
  });
});

describe("repair round", () => {
  it("resumes an explicit session id with a new prompt", async () => {
    const { step, args } = setup("success", { resumeSessionId: "sess_abc", promptFile: "/r/repair.md" });
    await step.run(ctx);
    expect(args().slice(0, 4)).toEqual(["--resume", "sess_abc", "--prompt", "@/r/repair.md"]);
  });

  it("resumes the session an earlier saga step journaled", async () => {
    const first = setup("success");
    const repair = tirionStep({
      stepId: "repair-1",
      worktree: first.worktree,
      promptFile: join(first.dir, "repair.md"),
      stateDir: join(first.dir, "state"),
      bin: FAKE_TIRION,
      resumeFrom: "fix",
    });
    const { receipt } = await runSaga({ taskId: "t", epochId: "e", steps: [first.step, repair], journal: new InMemoryOmegaDurableTaskJournalStore() });
    expect(receipt.status).toBe("succeeded");
    expect(first.args().slice(0, 4)).toEqual(["--resume", "sess_fake1234", "--prompt", `@${join(first.dir, "repair.md")}`]);
  });

  it("fails when the earlier step has no session", async () => {
    const { step } = setup("success", { resumeFrom: "fix" });
    await expect(step.run(ctx)).rejects.toThrow("step fix has no session_id to resume");
  });
});

describe("tirionStep compensate", () => {
  it("kills the tirion group a dead worker left running, then resets the worktree", async () => {
    const { step, worktree, dir, messages } = setup("hang");
    writeFileSync(join(worktree, "README.md"), "half-done edit\n");
    writeFileSync(join(worktree, "stray.txt"), "untracked\n");
    const running = step.run(ctx);
    const pidFile = pidFilePath(join(dir, "state"), ctx.idempotencyKey);
    const childPidFile = join(dir, "child.pid");
    await waitFor(() => existsSync(pidFile) && existsSync(childPidFile) && readFileSync(childPidFile, "utf8") !== "");
    const childPid = Number(readFileSync(childPidFile, "utf8"));

    await step.compensate(ctx);

    await expect(running).rejects.toThrow("tirion was killed by SIGKILL");
    await waitFor(() => !isAlive(childPid));
    expect(readFileSync(join(worktree, "README.md"), "utf8")).toBe("# demo\n");
    expect(existsSync(join(worktree, "stray.txt"))).toBe(false);
    expect(messages.at(-1)).toBe(`fix: compensated (killed leftover tirion group, reset and cleaned ${worktree})`);
  }, 10_000);

  it("only resets when no group was left behind", async () => {
    const { step, worktree, messages } = setup("success");
    await step.run(ctx);
    await step.compensate(ctx);
    expect(readFileSync(join(worktree, "README.md"), "utf8")).toBe("# demo\n");
    expect(messages.at(-1)).toBe(`fix: compensated (reset and cleaned ${worktree})`);
  });

  it("kills the group when the step's abort signal fires", async () => {
    const controller = new AbortController();
    const { step, dir } = setup("hang", { signal: controller.signal });
    const running = step.run(ctx);
    await waitFor(() => existsSync(pidFilePath(join(dir, "state"), ctx.idempotencyKey)));
    controller.abort();
    await expect(running).rejects.toThrow("killed by SIGKILL");
  }, 10_000);
});
