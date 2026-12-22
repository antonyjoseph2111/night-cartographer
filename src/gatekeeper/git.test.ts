import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { branchSha, makeFork } from "../../test/fixtures/gatekeeper/fakes.js";
import { resetGitBinCache } from "../git-bin.js";
import { isAlive, tempDir, waitFor } from "../test-helpers.js";
import {
  changedFilesBetween,
  commitAll,
  currentBranch,
  ensureBaseCheckout,
  ensureClone,
  ensureWorktree,
  ensureWorktreeInstalled,
  git,
  gitAuthEnv,
  pushBranch,
  removeWorktree,
  runCommand,
  runTestCommands,
  runTests,
} from "./git.js";

afterEach(() => {
  vi.unstubAllEnvs();
  resetGitBinCache();
});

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
    const slowGit = join(tempDir(), "slow-git.sh");
    writeFileSync(slowGit, "#!/bin/sh\nsleep 5\n");
    chmodSync(slowGit, 0o755);
    vi.stubEnv("NIGHTSHIFT_GIT_BIN", slowGit);
    resetGitBinCache();
    await expect(git(clone, ["status"], { remoteUrl: fork, timeoutMs: 50 })).rejects.toThrow(/git status failed \(exit 137\)/);
  });

  it("removes a worktree with its node_modules but keeps the branch and the clone, and repeats safely", async () => {
    const fork = makeFork();
    const clone = join(tempDir(), "clone");
    await ensureClone(clone, "main", { remoteUrl: fork });
    const root = join(tempDir(), "worktrees");
    const wt = join(root, "job-1");
    await ensureWorktree(clone, wt, "nightshift/x", "main");
    mkdirSync(join(wt, "node_modules", "dep"), { recursive: true });
    writeFileSync(join(wt, "node_modules", "dep", "index.js"), "x");
    writeFileSync(join(wt, "uncommitted.txt"), "x");

    await removeWorktree(clone, root, wt);
    expect(existsSync(wt)).toBe(false);
    expect(await git(clone, ["worktree", "list", "--porcelain"])).not.toContain("job-1");
    expect(await git(clone, ["branch", "--list", "nightshift/x"])).toContain("nightshift/x");
    expect(existsSync(join(clone, ".git"))).toBe(true);
    expect(existsSync(root)).toBe(true);

    // a worktree that is already gone (a replayed job) is not an error
    await removeWorktree(clone, root, wt);
    // and a directory deleted behind git's back is pruned
    await ensureWorktree(clone, wt, "nightshift/x", "main");
    rmSync(wt, { recursive: true, force: true });
    await removeWorktree(clone, root, wt);
    expect(await git(clone, ["worktree", "list", "--porcelain"])).not.toContain("job-1");
    // a missing clone is not an error either
    await removeWorktree(join(tempDir(), "no-clone"), root, wt);
  });

  it("refuses to remove anything but a direct child of the worktrees directory", async () => {
    const fork = makeFork();
    const clone = join(tempDir(), "clone");
    await ensureClone(clone, "main", { remoteUrl: fork });
    const root = join(tempDir(), "worktrees");
    const outside = join(tempDir(), "precious");
    mkdirSync(join(outside, "keep"), { recursive: true });
    for (const target of [outside, clone, root, join(root, "a", "b"), join(root, "..", "precious"), dirname(root)]) {
      await expect(removeWorktree(clone, root, target)).rejects.toThrow("refusing to remove");
    }
    expect(existsSync(join(outside, "keep"))).toBe(true);
    expect(existsSync(join(clone, ".git"))).toBe(true);
  });

  it("does not push over a branch already on the fork that this clone never pushed", async () => {
    const fork = makeFork();
    const context = { remoteUrl: fork };
    const push = async (content: string): Promise<void> => {
      const clone = join(tempDir(), "clone");
      await ensureClone(clone, "main", context);
      const wt = join(tempDir(), "wt");
      await ensureWorktree(clone, wt, "nightshift/x", "main");
      writeFileSync(join(wt, "fix.txt"), content);
      await commitAll(wt, content);
      await pushBranch(wt, "nightshift/x", context);
    };
    await push("earlier night");
    const before = branchSha(fork, "nightshift/x");
    await expect(push("new night")).rejects.toThrow("git push failed");
    expect(branchSha(fork, "nightshift/x")).toBe(before);
  });

  it("prepares a base checkout, reuses yarn cache in worktrees, and re-installs only when yarn.lock changes", async () => {
    const fork = makeFork();
    const seed = join(tempDir(), "seed");
    await git(tempDir(), ["clone", "--quiet", fork, seed]);
    writeFileSync(join(seed, "yarn.lock"), "lock-v1\n");
    await git(seed, ["add", "yarn.lock"]);
    await git(seed, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "add lockfile"]);
    await git(seed, ["push", "--quiet", "origin", "main"]);

    const base = join(tempDir(), "base");
    const installLog = join(tempDir(), "install.log");
    const installCmd = `echo "cache=$YARN_CACHE_FOLDER net=$YARN_ENABLE_NETWORK dir=$(pwd)" >> ${installLog} && mkdir -p node_modules`;

    expect(await ensureBaseCheckout(base, "main", { remoteUrl: fork }, { command: installCmd, timeoutMs: 10_000 })).toEqual({
      installed: true,
    });
    expect(await currentBranch(base)).toBe("main");
    mkdirSync(join(base, ".yarn", "cache"), { recursive: true });

    // Second run with unchanged yarn.lock skips install
    expect(await ensureBaseCheckout(base, "main", { remoteUrl: fork }, { command: installCmd, timeoutMs: 10_000 })).toEqual({
      installed: false,
    });

    // Worktree reuses base .yarn/cache offline
    const wt = join(tempDir(), "wt-fast");
    await ensureWorktree(base, wt, "nightshift/fast", "main");
    expect(await ensureWorktreeInstalled(base, wt, { command: installCmd, timeoutMs: 10_000 })).toEqual({ installed: true });
    // Second check in worktree with unchanged yarn.lock skips install
    expect(await ensureWorktreeInstalled(base, wt, { command: installCmd, timeoutMs: 10_000 })).toEqual({ installed: false });

    // Changing yarn.lock in worktree triggers a re-install
    writeFileSync(join(wt, "yarn.lock"), "lock-v2\n");
    expect(await ensureWorktreeInstalled(base, wt, { command: installCmd, timeoutMs: 10_000 })).toEqual({ installed: true });

    const lines = readFileSync(installLog, "utf8").trim().split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[1]).toContain(`cache=${join(base, ".yarn", "cache")} net=0 dir=${wt}`);
    expect(lines[2]).toContain(`cache=${join(base, ".yarn", "cache")} net= dir=${wt}`);
    expect(existsSync(join(wt, "node_modules"))).toBe(true);

    // changedFilesBetween detects changed files vs origin/main
    mkdirSync(join(wt, "packages", "loot-core", "src"), { recursive: true });
    writeFileSync(join(wt, "packages", "loot-core", "src", "x.ts"), "export const x = 1;\n");
    await git(wt, ["add", "-A"]);
    await git(wt, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "touch loot-core"]);
    expect(await changedFilesBetween(wt, "main")).toEqual(["packages/loot-core/src/x.ts", "yarn.lock"]);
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
    expect(
      await runTestCommands(tempDir(), [
        { command: "echo step1", timeoutMs: 5000 },
        { command: "echo step2", timeoutMs: 5000 },
      ]),
    ).toMatchObject({ passed: true, exitCode: 0 });
    expect(
      await runTestCommands(tempDir(), [
        { command: "echo ok", timeoutMs: 5000 },
        { command: "echo bad >&2; exit 4", timeoutMs: 5000 },
        { command: "echo skipped", timeoutMs: 5000 },
      ]),
    ).toMatchObject({ passed: false, exitCode: 4, failedCommand: "echo bad >&2; exit 4" });
  });
});
