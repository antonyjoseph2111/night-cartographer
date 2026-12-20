import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FAKE_TIRION, isAlive, tempDir, waitFor } from "../test-helpers.js";
import { killGroup, killRecordedGroup, parsePid, pidFilePath, runInGroup } from "./process-group.js";

afterEach(() => void vi.unstubAllEnvs());

/** Starts the fake tirion in hang mode; resolves once its child `sleep` is running. */
async function startHanging(options: { pidFile?: string; signal?: AbortSignal } = {}) {
  const dir = tempDir();
  const childPidFile = join(dir, "child.pid");
  vi.stubEnv("FAKE_TIRION_MODE", "hang");
  vi.stubEnv("FAKE_TIRION_CHILD_PID", childPidFile);
  const run = runInGroup({ bin: FAKE_TIRION, args: [], ...options });
  await waitFor(() => existsSync(childPidFile) && readFileSync(childPidFile, "utf8").trim() !== "");
  return { run, childPid: Number(readFileSync(childPidFile, "utf8")) };
}

describe("pidFilePath and parsePid", () => {
  it("makes a safe file name from the idempotency key", () => {
    expect(pidFilePath("/s", "task::epoch/step 1")).toBe("/s/tirion-task__epoch_step_1.pid");
  });

  it("accepts only a plausible pid", () => {
    expect(parsePid("1234\n")).toBe(1234);
    expect(parsePid("1")).toBeUndefined();
    expect(parsePid("abc")).toBeUndefined();
    expect(parsePid("12.5")).toBeUndefined();
  });
});

describe("killGroup and killRecordedGroup", () => {
  it("report a group that no longer exists", async () => {
    const pidFile = join(tempDir(), "t.pid");
    let pgid = 0;
    const run = runInGroup({ bin: "bash", args: ["-c", "sleep 0.2"], pidFile });
    await waitFor(() => existsSync(pidFile));
    pgid = Number(readFileSync(pidFile, "utf8"));
    await run;
    expect(killGroup(pgid)).toBe(false);
  });

  it("ignore a missing or unreadable pid file, removing the bad one", () => {
    const dir = tempDir();
    expect(killRecordedGroup(join(dir, "none.pid"))).toBe(false);
    const bad = join(dir, "bad.pid");
    writeFileSync(bad, "garbage");
    expect(killRecordedGroup(bad)).toBe(false);
    expect(existsSync(bad)).toBe(false);
  });

  it("rethrows errors other than a missing group", () => {
    const spy = vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("not permitted"), { code: "EPERM" });
    });
    expect(() => killGroup(4242)).toThrow("not permitted");
    spy.mockRestore();
  });
});

describe("runInGroup", () => {
  it("collects stdout, stderr and the exit code", async () => {
    vi.stubEnv("FAKE_TIRION_MODE", "failure");
    const run = await runInGroup({ bin: FAKE_TIRION, args: [] });
    expect(run.exitCode).toBe(1);
    expect(run.stdout).toContain("model refused");
    const stderr = await runInGroup({ bin: "bash", args: ["-c", "echo oops >&2"] });
    expect(stderr.stderr).toBe("oops\n");
  });

  it("records the group in a pid file while running and removes it after", async () => {
    const pidFile = join(tempDir(), "state", "t.pid");
    const controller = new AbortController();
    const { run } = await startHanging({ pidFile, signal: controller.signal });
    await waitFor(() => existsSync(pidFile));
    expect(parsePid(readFileSync(pidFile, "utf8"))).toBeGreaterThan(1);
    controller.abort();
    await run;
    expect(existsSync(pidFile)).toBe(false);
  }, 10_000);

  it("kills the whole process group, grandchildren included, on abort", async () => {
    const controller = new AbortController();
    const { run, childPid } = await startHanging({ signal: controller.signal });
    expect(isAlive(childPid)).toBe(true);
    controller.abort();
    expect(await run).toMatchObject({ exitCode: null, signal: "SIGKILL" });
    await waitFor(() => !isAlive(childPid));
  }, 10_000);

  it("kills at once when the signal is already aborted", async () => {
    vi.stubEnv("FAKE_TIRION_MODE", "hang");
    vi.stubEnv("FAKE_TIRION_CHILD_PID", join(tempDir(), "c.pid"));
    expect(await runInGroup({ bin: FAKE_TIRION, args: [], signal: AbortSignal.abort() })).toMatchObject({ signal: "SIGKILL" });
  });

  it("kills a group left by a dead process through its pid file", async () => {
    const pidFile = join(tempDir(), "t.pid");
    const { run, childPid } = await startHanging({ pidFile });
    const leftover = join(tempDir(), "leftover.pid"); // what a SIGKILLed worker leaves behind
    writeFileSync(leftover, readFileSync(pidFile));
    expect(killRecordedGroup(leftover)).toBe(true);
    expect(existsSync(leftover)).toBe(false);
    expect(await run).toMatchObject({ signal: "SIGKILL" });
    await waitFor(() => !isAlive(childPid));
  }, 10_000);

  it("rejects when the binary cannot start", async () => {
    await expect(runInGroup({ bin: join(tempDir(), "missing-tirion"), args: [] })).rejects.toThrow("ENOENT");
  });
});
