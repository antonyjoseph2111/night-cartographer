import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { branchSha, makeFork } from "../../test/fixtures/gatekeeper/fakes.js";
import { gitBin, resetGitBinCache } from "../git-bin.js";
import { tempDir } from "../test-helpers.js";
import { changedFilesBetween, commitAll, ensureBaseCheckout, ensureClone, ensureWorktree, git, headSha, mergeBase, pushBranch, readChanges } from "./git.js";

afterEach(() => {
  vi.unstubAllEnvs();
  resetGitBinCache();
});

/** A bare fork with some history and a tag, served over file:// so that --depth is honoured. */
async function setup() {
  const fork = makeFork();
  const seed = join(tempDir(), "seed");
  await git(tempDir(), ["clone", "--quiet", fork, seed]);
  /** Commits `count` new files to the fork's main. */
  const advance = async (name: string, count = 1): Promise<void> => {
    for (let i = 0; i < count; i++) {
      writeFileSync(join(seed, `${name}${i}.txt`), `${i}\n`);
      await commitAll(seed, `${name} ${i}`);
    }
    await git(seed, ["push", "--quiet", "origin", "main"]);
  };
  await advance("old", 3);
  await git(seed, ["tag", "v1"]);
  await git(seed, ["push", "--quiet", "origin", "v1"]);
  const base = join(tempDir(), "base");
  return { fork, advance, base, context: { remoteUrl: `file://${fork}` } };
}

const commits = (dir: string, ref = "HEAD"): Promise<string> => git(dir, ["rev-list", "--count", ref]);

/** Makes git a script that starts a clone, leaves part of it behind and hangs. */
function hangingClone(): void {
  const real = gitBin();
  const script = join(tempDir(), "git.sh");
  writeFileSync(
    script,
    `#!/bin/sh\nfor last; do :; done\ncase " $* " in\n  *" clone "*) mkdir -p "$last/.git"; echo x > "$last/.git/partial"; sleep 30 ;;\nesac\nexec ${real} "$@"\n`,
  );
  chmodSync(script, 0o755);
  vi.stubEnv("NIGHTSHIFT_GIT_BIN", script);
  resetGitBinCache();
}

describe("a shallow base checkout", () => {
  it.each([
    ["ensureBaseCheckout", ensureBaseCheckout],
    ["ensureClone", ensureClone],
  ])("%s clones one commit of one branch without tags, and later fetches keep it shallow", async (_name, ensure) => {
    const { base, context, advance } = await setup();
    await ensure(base, "main", context);
    expect(await commits(base, "origin/main")).toBe("1");
    expect(await git(base, ["tag"])).toBe("");
    expect(await git(base, ["branch", "-r"])).not.toContain("nightshift");
    await advance("new", 2);
    await ensure(base, "main", context);
    expect(await commits(base, "origin/main")).toBe("3");
    expect(await git(base, ["ls-tree", "--name-only", "origin/main"])).toContain("new1.txt");
    expect(await git(base, ["rev-parse", "--is-shallow-repository"])).toBe("true");
  });

  it("supports worktrees, commits, diffs and repeated pushes, also after main moved on", async () => {
    const { fork, base, context, advance } = await setup();
    await ensureBaseCheckout(base, "main", context);
    const wt = join(tempDir(), "wt");
    await ensureWorktree(base, wt, "nightshift/x", "main");
    writeFileSync(join(wt, "fix.txt"), "1\n");
    await commitAll(wt, "fix");
    await pushBranch(wt, "nightshift/x", context);
    expect(branchSha(fork, "nightshift/x")).toBe(await headSha(wt));

    await advance("later", 2);
    await ensureBaseCheckout(base, "main", context);
    expect(await ensureWorktree(base, wt, "nightshift/x", "main")).toEqual({ created: false });
    writeFileSync(join(wt, "repair.txt"), "2\n");
    await commitAll(wt, "repair");
    // main's own commits are not part of the change
    expect(await changedFilesBetween(wt, "main", context)).toEqual(["fix.txt", "repair.txt"]);
    // a repair round pushes again, and may replace what an interrupted attempt pushed
    await pushBranch(wt, "nightshift/x", context);
    await git(wt, ["reset", "--quiet", "--hard", "HEAD~1"]);
    writeFileSync(join(wt, "other.txt"), "3\n");
    await commitAll(wt, "repair again");
    await pushBranch(wt, "nightshift/x", context);
    expect(branchSha(fork, "nightshift/x")).toBe(await headSha(wt));
    expect(await commits(fork, "main..nightshift/x")).toBe("2");
  });

  it.each([3, 60])("deepens when main moved %i commits and the merge base is missing", async (count) => {
    const { base, context, advance } = await setup();
    await ensureBaseCheckout(base, "main", context);
    const start = await headSha(base);
    const wt = join(tempDir(), "wt");
    await ensureWorktree(base, wt, "nightshift/x", "main");
    writeFileSync(join(wt, "fix.txt"), "1\n");
    await commitAll(wt, "fix");
    await advance("later", count);
    await git(base, ["fetch", "--quiet", "--depth", "1", "origin", "+refs/heads/main:refs/remotes/origin/main"]);
    await expect(git(wt, ["merge-base", "origin/main", "HEAD"])).rejects.toThrow("exit 1");

    expect(await mergeBase(wt, "main", context)).toBe(start);
    expect((await readChanges(wt, start)).map((c) => [c.status, c.path])).toEqual([["A", "fix.txt"]]);
  }, 30_000);

  it("refuses to diff against a base with no common commit", async () => {
    const { base } = await setup();
    const { context, advance } = await setup();
    await ensureBaseCheckout(base, "main", context);
    await git(base, ["checkout", "--quiet", "--orphan", "alone"]);
    await commitAll(base, "alone");
    await advance("x");
    await expect(changedFilesBetween(base, "main")).rejects.toThrow("HEAD and origin/main have no common commit");
    await expect(mergeBase(base, "nope")).rejects.toThrow("git merge-base failed (exit 128)");
  });
});

describe("a clone that does not finish", () => {
  it("times out on its own limit, leaves nothing behind, and the next start retries", async () => {
    const { base, context } = await setup();
    hangingClone();
    await expect(ensureBaseCheckout(base, "main", { ...context, cloneTimeoutMs: 500 })).rejects.toThrow("git clone failed (exit 137): killed, or timed out after");
    expect(readdirSync(join(base, ".."))).toEqual([]);

    vi.unstubAllEnvs();
    resetGitBinCache();
    await ensureBaseCheckout(base, "main", context);
    expect(existsSync(join(base, "old2.txt"))).toBe(true);
  });

  it("clears what a killed worker left, but not a clone still running or another repo's", async () => {
    const { base, context } = await setup();
    const parent = join(base, "..");
    const dead = spawnSync("true").pid;
    const names = [`.cloning-base-${dead}-abc123`, `.cloning-base-${process.pid}-abc123`, `.cloning-base-2-${dead}-abc123`];
    for (const name of names) mkdirSync(join(parent, name, "repo", ".git"), { recursive: true });
    await ensureBaseCheckout(base, "main", context);
    expect(readdirSync(parent).sort()).toEqual([...names.slice(1), "base"].sort());
  });

  it("never deletes what was already there", async () => {
    const { base, context } = await setup();
    mkdirSync(base);
    writeFileSync(join(base, "mine.txt"), "keep\n");
    await expect(ensureBaseCheckout(base, "main", context)).rejects.toThrow("it is not empty and not a git checkout");
    expect(readdirSync(base)).toEqual(["mine.txt"]);

    const checkout = join(tempDir(), "base");
    await ensureBaseCheckout(checkout, "main", context);
    await git(checkout, ["remote", "set-url", "origin", "file:///no/such/fork.git"]);
    await expect(ensureBaseCheckout(checkout, "main", context)).rejects.toThrow("git fetch failed");
    expect(existsSync(join(checkout, "old2.txt"))).toBe(true);
  });
});
