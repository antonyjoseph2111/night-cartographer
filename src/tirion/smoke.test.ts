import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FAKE_TIRION, makeGitRepo, tempDir } from "../test-helpers.js";
import { parseSmokeArgs, runSmoke } from "./smoke.js";

afterEach(() => void vi.unstubAllEnvs());

describe("parseSmokeArgs", () => {
  it("needs a worktree, a prompt file and a state dir", () => {
    expect(parseSmokeArgs(["--worktree", "w", "--prompt-file", "p", "--state", "s"])).toEqual({ worktree: "w", promptFile: "p", stateDir: "s" });
    expect(parseSmokeArgs(["--worktree", "w", "--prompt-file", "p", "--state", "s", "--bin", "b"]).bin).toBe("b");
    expect(() => parseSmokeArgs(["--worktree", "w"])).toThrow("--prompt-file is required");
  });
});

describe("runSmoke", () => {
  const args = () => ({ worktree: makeGitRepo(), promptFile: "/dev/null", stateDir: join(tempDir(), "state"), bin: FAKE_TIRION });

  it("reports the journaled result of one run", async () => {
    vi.stubEnv("FAKE_TIRION_MODE", "success");
    const { ok, report } = await runSmoke(args(), () => undefined);
    expect(ok).toBe(true);
    expect(JSON.parse(report)).toMatchObject({ status: "succeeded", result: { session_id: "sess_fake1234" }, error: null });
  });

  it("reports a failed run", async () => {
    vi.stubEnv("FAKE_TIRION_MODE", "failure");
    const { ok, report } = await runSmoke(args(), () => undefined);
    expect(ok).toBe(false);
    expect(JSON.parse(report)).toMatchObject({ status: "failed", result: null, error: expect.stringContaining("model refused") });
  });
});
