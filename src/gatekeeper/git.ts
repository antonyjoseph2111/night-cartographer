import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { gitBin } from "../git-bin.js";
import { runInGroup } from "../tirion/process-group.js";
import { tirionEnv } from "../tirion/runner.js";

export interface CommandResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * Runs a program without a shell, as the leader of its own process group; resolves with its exit code
 * instead of throwing on non-zero. At `timeoutMs` the whole group is killed (exit 137), so a test
 * command's children cannot outlive it.
 */
export async function runCommand(
  bin: string,
  args: readonly string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<CommandResult> {
  const timeout = options.timeoutMs === undefined ? undefined : AbortSignal.timeout(options.timeoutMs);
  const run = await runInGroup({
    bin,
    args,
    ...(timeout === undefined ? {} : { signal: timeout }),
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    ...(options.env === undefined ? {} : { env: options.env }),
  });
  return { code: run.exitCode ?? 137, stdout: run.stdout, stderr: run.stderr };
}

/**
 * Git config, passed through the environment (never argv, so it never shows in `ps` or an error
 * message), that authenticates HTTPS requests to github.com with `token`. Empty for other remotes.
 */
export function gitAuthEnv(remoteUrl: string, token: string | undefined): Record<string, string> {
  if (!token || !remoteUrl.startsWith("https://github.com/")) return {};
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  return {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
  };
}

export const DEFAULT_GIT_TIMEOUT_MS = 5 * 60_000;

export interface GitContext {
  readonly remoteUrl: string;
  readonly token?: string | undefined;
  readonly timeoutMs?: number;
}

const IDENTITY = ["-c", "user.name=nightshift", "-c", "user.email=nightshift@users.noreply.github.com"];

/** Runs git in `cwd`; throws with git's stderr (the token never appears: it is in the environment). */
export async function git(cwd: string, args: readonly string[], context?: GitContext): Promise<string> {
  const env = { ...tirionEnv(process.env), GIT_TERMINAL_PROMPT: "0", ...(context ? gitAuthEnv(context.remoteUrl, context.token) : {}) };
  const result = await runCommand(gitBin(), ["-C", cwd, ...args], {
    env,
    timeoutMs: context?.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS,
  });
  if (result.code !== 0) throw new Error(`git ${args[0] ?? ""} failed (exit ${result.code}): ${result.stderr.trim().slice(0, 500)}`);
  return result.stdout.trim();
}

/** A clone of the fork with `origin/<defaultBranch>` fetched, created on first use. */
export async function ensureClone(clonePath: string, defaultBranch: string, context: GitContext): Promise<void> {
  if (!existsSync(join(clonePath, ".git"))) {
    mkdirSync(dirname(clonePath), { recursive: true });
    await git(dirname(clonePath), ["clone", "--quiet", "--no-checkout", context.remoteUrl, clonePath], context);
  }
  await git(clonePath, ["fetch", "--quiet", "origin", `+refs/heads/${defaultBranch}:refs/remotes/origin/${defaultBranch}`], context);
}

const branchExists = async (clonePath: string, branch: string): Promise<boolean> =>
  (await git(clonePath, ["branch", "--list", branch])) !== "";

/**
 * A worktree at `worktreePath` on `branch`, created from `origin/<defaultBranch>` when the branch is
 * new. Safe to repeat: an existing worktree is reused, and a branch left by an interrupted attempt is
 * checked out again rather than created twice.
 */
export async function ensureWorktree(clonePath: string, worktreePath: string, branch: string, defaultBranch: string): Promise<{ created: boolean }> {
  if (existsSync(join(worktreePath, ".git"))) {
    const current = await git(worktreePath, ["rev-parse", "--abbrev-ref", "HEAD"]);
    if (current !== branch) throw new Error(`${worktreePath} is on ${current}, expected ${branch}`);
    return { created: false };
  }
  await git(clonePath, ["worktree", "prune"]);
  mkdirSync(dirname(worktreePath), { recursive: true });
  if (await branchExists(clonePath, branch)) {
    await git(clonePath, ["worktree", "add", "--quiet", worktreePath, branch]);
    return { created: false };
  }
  await git(clonePath, ["worktree", "add", "--quiet", "-b", branch, worktreePath, `origin/${defaultBranch}`]);
  return { created: true };
}

export const headSha = (worktree: string): Promise<string> => git(worktree, ["rev-parse", "HEAD"]);

/** Commits every change in the worktree; returns false when there was nothing to commit. */
export async function commitAll(worktree: string, message: string): Promise<boolean> {
  await git(worktree, ["add", "-A"]);
  if ((await git(worktree, ["status", "--porcelain"])) === "") return false;
  await git(worktree, [...IDENTITY, "commit", "--quiet", "--no-verify", "-m", message]);
  return true;
}

/** Resets the worktree to `sha` and removes untracked files (a fix attempt's leftovers). */
export async function resetTo(worktree: string, sha: string): Promise<void> {
  await git(worktree, ["reset", "--hard", "--quiet", sha]);
  await git(worktree, ["clean", "-fd", "--quiet"]);
}

/**
 * Pushes HEAD to `branch` on origin. `--force-with-lease`: the branch is nightshift's own, and a fix
 * round re-run after a restart may replace a commit an interrupted attempt already pushed.
 */
export async function pushBranch(worktree: string, branch: string, context: GitContext): Promise<void> {
  await git(worktree, ["push", "--quiet", "--force-with-lease", "origin", `HEAD:refs/heads/${branch}`], context);
}

export interface TestRun {
  readonly passed: boolean;
  readonly exitCode: number;
  /** The last part of stdout and stderr, for a repair prompt. */
  readonly outputTail: string;
  readonly durationMs: number;
}

/** Runs the repo's test command with `/bin/sh -c` in the worktree, without our service tokens. */
export async function runTests(worktree: string, command: string, timeoutMs: number): Promise<TestRun> {
  const started = Date.now();
  const result = await runCommand("/bin/sh", ["-c", command], { cwd: worktree, env: tirionEnv(process.env), timeoutMs });
  const output = `${result.stdout}${result.stderr === "" ? "" : `\n${result.stderr}`}`;
  return { passed: result.code === 0, exitCode: result.code, outputTail: output.slice(-4000), durationMs: Date.now() - started };
}
