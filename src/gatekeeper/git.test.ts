import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { makeFork } from "../../test/fixtures/gatekeeper/fakes.js";
import { readFileSync } from "node:fs";
import { isAlive, tempDir, waitFor } from "../test-helpers.js";
import { ensureClone, ensureWorktree, git, gitAuthEnv, runCommand, runTests } from "./git.js";

describe("gitAuthEnv", () => {
  it("authenticates github.com over HTTPS through env config, never argv", () => {
    const env = gitAuthEnv("https://github.com/acme/shop.git", "tok");
    expect(env).toEqual({
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
      GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from("x-access-token:tok").toString("base64")}`,
    });
    expect(gitAuthEnv("/tmp/fork.git", "tok")).toEqual({});
    expect(gitAuthEnv("https://github.com/acme/shop.git", undefined)).toEqual({});
  });
});

describe("worktrees", () => {
  it("reuses a branch left by an interrupted attempt, and refuses a worktree on another branch", async () => {
    const fork = makeFork();
    const clone = join(tempDir(), "clone");
    const context = { remoteUrl: fork };
    await ensureClone(clone, "main", context);
    await ensureClone(clone, "main", context);
    const first = join(tempDir(), "wt");
    expect(await ensureWorktree(clone, first, "nightshift/x", "main")).toEqual({ created: true });
    expect(await ensureWorktree(clone, first, "nightshift/x", "main")).toEqual({ created: false });
    await git(clone, ["worktree", "remove", "--force", first]);
    const second = join(tempDir(), "wt2");
    expect(await ensureWorktree(clone, second, "nightshift/x", "main")).toEqual({ created: false });
    await expect(ensureWorktree(clone, second, "nightshift/y", "main")).rejects.toThrow("is on nightshift/x, expected nightshift/y");
    await expect(git(clone, ["rev-parse", "no-such-ref"])).rejects.toThrow("git rev-parse failed");
  });
});

describe("commands", () => {
  it("reports exit codes, timeouts and a missing program", async () => {
    expect(await runCommand("/bin/sh", ["-c", "echo out; echo err >&2; exit 2"])).toEqual({ code: 2, stdout: "out\n", stderr: "err\n" });
    const pidFile = join(tempDir(), "child.pid");
    expect((await runCommand("/bin/sh", ["-c", `sleep 30 & echo $! > ${pidFile}; wait`], { timeoutMs: 100 })).code).toBe(137);
    // the shell's child went down with the group
    const child = Number(readFileSync(pidFile, "utf8"));
    await waitFor(() => !isAlive(child));
    await expect(runCommand("/no/such/program", [])).rejects.toThrow();
    expect(await runTests(tempDir(), "echo ok", 5000)).toMatchObject({ passed: true, exitCode: 0, outputTail: "ok\n" });
  });
});
