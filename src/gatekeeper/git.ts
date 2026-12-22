import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { DEFAULT_CLONE_TIMEOUT_MS } from "../config/nightshift.js";
import { gitBin } from "../git-bin.js";
import { runInGroup } from "../tirion/process-group.js";
import { tirionEnv } from "../tirion/runner.js";
import { holdsTests, type AddedLine, type FileChange } from "./change-guard.js";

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
  /** For clones and for deepening a shallow one, which may take far longer than other commands. */
  readonly cloneTimeoutMs?: number;
}

const IDENTITY = ["-c", "user.name=nightshift", "-c", "user.email=nightshift@users.noreply.github.com"];

function runGit(cwd: string, args: readonly string[], context?: GitContext): Promise<CommandResult> {
  const env = { ...tirionEnv(process.env), GIT_TERMINAL_PROMPT: "0", ...(context ? gitAuthEnv(context.remoteUrl, context.token) : {}) };
  return runCommand(gitBin(), ["-C", cwd, ...args], { env, timeoutMs: context?.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS });
}

/** The subcommand in git's arguments, past any `-c key=value` and other global options. */
const subcommand = (args: readonly string[]): string => args.find((arg, i) => !arg.startsWith("-") && args[i - 1] !== "-c") ?? "";

/** Runs git in `cwd` (so path arguments must be absolute); throws with git's stderr (the token never appears: it is in the environment). */
export async function git(cwd: string, args: readonly string[], context?: GitContext): Promise<string> {
  const result = await runGit(cwd, args, context);
  if (result.code !== 0) {
    const limit = Math.round((context?.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS) / 1000);
    const why = result.stderr.trim().slice(0, 500) || (result.code === 137 ? `killed, or timed out after ${limit} s` : "");
    throw new Error(`git ${subcommand(args)} failed (exit ${result.code}): ${why}`);
  }
  return result.stdout.trim();
}

export interface InstallSpec {
  readonly command: string;
  readonly timeoutMs: number;
}

const LOCKFILES = ["yarn.lock", "package-lock.json", "pnpm-lock.yaml"] as const;

/** SHA-256 of the repo's lockfile (first matching of yarn.lock, package-lock.json, pnpm-lock.yaml). */
export function lockfileHash(dir: string): string | undefined {
  for (const name of LOCKFILES) {
    const full = join(dir, name);
    if (existsSync(full)) {
      return `${name}:${createHash("sha256").update(readFileSync(full)).digest("hex")}`;
    }
  }
  return undefined;
}

async function resolveGitDir(worktree: string): Promise<string> {
  const raw = await git(worktree, ["rev-parse", "--git-dir"]);
  return isAbsolute(raw) ? raw : resolve(worktree, raw);
}

function readInstallMarker(markerPath: string): { lockHash?: string; command?: string } | undefined {
  if (!existsSync(markerPath)) return undefined;
  try {
    return JSON.parse(readFileSync(markerPath, "utf8")) as { lockHash?: string; command?: string };
  } catch {
    return undefined;
  }
}

function writeInstallMarker(markerPath: string, lockHash: string | undefined, command: string): void {
  mkdirSync(dirname(markerPath), { recursive: true });
  writeFileSync(markerPath, JSON.stringify({ lockHash: lockHash ?? null, command }));
}

async function runInstallCommand(
  cwd: string,
  command: string,
  timeoutMs: number,
  extraEnv: Record<string, string> = {},
): Promise<void> {
  const result = await runCommand("/bin/sh", ["-c", command], {
    cwd,
    env: { ...tirionEnv(process.env), ...extraEnv },
    timeoutMs,
  });
  if (result.code !== 0) {
    const tail = `${result.stdout}\n${result.stderr}`.trim().slice(-500);
    throw new Error(`install command failed (exit ${result.code}): ${tail}`);
  }
}

/** Returns the current checked-out branch name in `repoDir`. */
export const currentBranch = (repoDir: string): Promise<string> => git(repoDir, ["rev-parse", "--abbrev-ref", "HEAD"]);

const cloneTimeout = (context: GitContext): GitContext => ({ ...context, timeoutMs: context.cloneTimeoutMs ?? DEFAULT_CLONE_TIMEOUT_MS });

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

const scratchPrefix = (dest: string): string => `.cloning-${basename(dest)}-`;

/** Removes the scratch directories of clones of `dest` whose process is gone (a worker killed mid-clone). */
function removeDeadClones(dest: string): void {
  const prefix = scratchPrefix(dest);
  for (const name of readdirSync(dirname(dest))) {
    const owner = name.startsWith(prefix) ? /^(\d+)-[A-Za-z0-9]{6}$/.exec(name.slice(prefix.length))?.[1] : undefined;
    if (owner !== undefined && !isRunning(Number(owner))) rmSync(join(dirname(dest), name), { recursive: true, force: true, maxRetries: 3 });
  }
}

/**
 * A shallow, single-branch clone at `path`. It is made in a scratch directory next to `path` and moved
 * there when complete: `path` never holds a partial clone, and clearing up after a failed or killed one
 * only ever removes that scratch directory.
 */
async function cloneShallow(path: string, defaultBranch: string, context: GitContext, extra: readonly string[] = []): Promise<void> {
  const dest = resolve(path);
  mkdirSync(dirname(dest), { recursive: true });
  if (existsSync(dest) && readdirSync(dest).length > 0) throw new Error(`cannot clone into ${dest}: it is not empty and not a git checkout; move it away`);
  removeDeadClones(dest);
  const scratch = mkdtempSync(join(dirname(dest), `${scratchPrefix(dest)}${process.pid}-`));
  try {
    const partial = join(scratch, "repo");
    const flags = ["--quiet", "--depth", "1", "--single-branch", "--no-tags", ...extra, "--branch", defaultBranch];
    await git(dirname(dest), ["clone", ...flags, context.remoteUrl, partial], cloneTimeout(context));
    renameSync(partial, dest);
  } finally {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
  }
}

const branchRefspec = (branch: string): string => `+refs/heads/${branch}:refs/remotes/origin/${branch}`;

/**
 * Fetches `origin/<defaultBranch>`. Without `--depth` on purpose: in a shallow clone git then fetches only
 * the commits since the last fetch and keeps them connected, so older fix branches keep their merge base.
 */
async function fetchBranch(repoDir: string, defaultBranch: string, context: GitContext): Promise<void> {
  await git(repoDir, ["fetch", "--quiet", "--no-tags", "origin", branchRefspec(defaultBranch)], context);
}

/**
 * Ensures a prepared base checkout exists at `basePath` on `defaultBranch` with dependencies installed.
 * Re-runs `install.command` only when `node_modules` is missing or the lockfile changed.
 */
export async function ensureBaseCheckout(
  basePath: string,
  defaultBranch: string,
  context: GitContext,
  install?: InstallSpec,
): Promise<{ installed: boolean }> {
  if (!existsSync(join(basePath, ".git"))) {
    await cloneShallow(basePath, defaultBranch, context);
  } else {
    await fetchBranch(basePath, defaultBranch, context);
    await git(basePath, ["checkout", "--quiet", "-B", defaultBranch, `origin/${defaultBranch}`]);
  }
  if (install === undefined) return { installed: false };
  const hash = lockfileHash(basePath);
  const markerPath = join(await resolveGitDir(basePath), "nightshift-install.json");
  const marker = readInstallMarker(markerPath);
  if (existsSync(join(basePath, "node_modules")) && marker?.command === install.command && marker.lockHash === (hash ?? null)) {
    return { installed: false };
  }
  await runInstallCommand(basePath, install.command, install.timeoutMs);
  writeInstallMarker(markerPath, hash, install.command);
  return { installed: true };
}

/**
 * Installs dependencies in `worktreePath`, reusing the base checkout's `.yarn/cache` (and offline
 * mode when the lockfile matches the base checkout). Skips installing if the worktree's lockfile has
 * not changed since its last install.
 */
export async function ensureWorktreeInstalled(
  basePath: string,
  worktreePath: string,
  install?: InstallSpec,
): Promise<{ installed: boolean }> {
  if (install === undefined) return { installed: false };
  const hash = lockfileHash(worktreePath);
  const markerPath = join(await resolveGitDir(worktreePath), "nightshift-install.json");
  const marker = readInstallMarker(markerPath);
  if (existsSync(join(worktreePath, "node_modules")) && marker?.command === install.command && marker.lockHash === (hash ?? null)) {
    return { installed: false };
  }
  const yarnCache = join(basePath, ".yarn", "cache");
  const hasYarnCache = existsSync(yarnCache);
  const sameLockAsBase = hash !== undefined && hash === lockfileHash(basePath);
  const sharedEnv: Record<string, string> = hasYarnCache ? { YARN_CACHE_FOLDER: yarnCache } : {};
  if (hasYarnCache && sameLockAsBase) {
    try {
      await runInstallCommand(worktreePath, install.command, install.timeoutMs, { ...sharedEnv, YARN_ENABLE_NETWORK: "0" });
      writeInstallMarker(markerPath, hash, install.command);
      return { installed: true };
    } catch {
      // Fall back to allowing network if the shared cache missed an entry.
    }
  }
  await runInstallCommand(worktreePath, install.command, install.timeoutMs, sharedEnv);
  writeInstallMarker(markerPath, hash, install.command);
  return { installed: true };
}

/** How a shallow clone is deepened, step by step, until the merge base shows up. */
const DEEPEN_STEPS = ["--deepen=50", "--deepen=500", "--unshallow"] as const;

/**
 * The commit HEAD branched off `origin/<defaultBranch>` at. A shallow clone may not hold it, so history is
 * then fetched until it does. Throws when there is none: a diff against anything else would be wrong.
 */
export async function mergeBase(worktree: string, defaultBranch: string, context?: GitContext): Promise<string> {
  const baseRef = `origin/${defaultBranch}`;
  const find = async (): Promise<string | undefined> => {
    const result = await runGit(worktree, ["merge-base", baseRef, "HEAD"]);
    if (result.code > 1) throw new Error(`git merge-base failed (exit ${result.code}): ${result.stderr.trim().slice(0, 500)}`);
    return result.code === 0 ? result.stdout.trim() : undefined;
  };
  let found = await find();
  for (const step of DEEPEN_STEPS) {
    if (found !== undefined || (await git(worktree, ["rev-parse", "--is-shallow-repository"])) !== "true") break;
    await git(worktree, ["fetch", "--quiet", "--no-tags", step, "origin", branchRefspec(defaultBranch)], cloneTimeout(context ?? { remoteUrl: "" }));
    found = await find();
  }
  if (found === undefined) throw new Error(`HEAD and ${baseRef} have no common commit`);
  return found;
}

/** The added and removed lines of one file's `--unified=0` patch. */
export function parsePatch(patch: string): { added: AddedLine[]; removed: string[] } {
  const added: AddedLine[] = [];
  const removed: string[] = [];
  let line = 0;
  let inHunk = false;
  for (const text of patch.split("\n")) {
    const hunk = /^@@ -\S+ \+(\d+)/.exec(text);
    if (hunk !== null) {
      line = Number(hunk[1]);
      inHunk = true;
    } else if (text.startsWith("diff --git ")) inHunk = false;
    else if (inHunk && text.startsWith("+")) added.push({ line: line++, text: text.slice(1) });
    else if (inHunk && text.startsWith("-")) removed.push(text.slice(1));
  }
  return { added, removed };
}

/** Everything committed on HEAD since `base`, file by file; settings in the repo cannot hide a file's diff. */
export async function readChanges(worktree: string, base: string): Promise<FileChange[]> {
  const fields = (await git(worktree, ["diff", "--no-renames", "--name-status", "-z", base, "HEAD"])).split("\0");
  const changes: FileChange[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const status = fields[i] ?? "";
    const path = fields[i + 1] ?? "";
    const patch = await git(worktree, ["--literal-pathspecs", "diff", "--no-renames", "--unified=0", "--text", "--no-color", "--no-ext-diff", "--no-textconv", base, "HEAD", "--", path]);
    const read = holdsTests(path);
    changes.push({
      path,
      status,
      ...parsePatch(patch),
      ...(read && status !== "A" ? { before: await git(worktree, ["show", `${base}:${path}`]) } : {}),
      ...(read && status !== "D" ? { after: await git(worktree, ["show", `HEAD:${path}`]) } : {}),
    });
  }
  return changes;
}

/** File paths changed on HEAD since it branched off `origin/<defaultBranch>`. */
export async function changedFilesBetween(worktree: string, defaultBranch: string, context?: GitContext): Promise<string[]> {
  const out = await git(worktree, ["diff", "--name-only", await mergeBase(worktree, defaultBranch, context), "HEAD"]);
  return out
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

/** A clone of the fork with `origin/<defaultBranch>` fetched, created on first use. */
export async function ensureClone(clonePath: string, defaultBranch: string, context: GitContext): Promise<void> {
  if (!existsSync(join(clonePath, ".git"))) {
    await cloneShallow(clonePath, defaultBranch, context, ["--no-checkout"]);
  }
  await fetchBranch(clonePath, defaultBranch, context);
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

/**
 * Removes a job's worktree, node_modules and all, then prunes; the branch and the clone stay. A worktree
 * that is already gone is not an error. Refuses any path that is not a direct child of `worktreesRoot`.
 */
export async function removeWorktree(clonePath: string, worktreesRoot: string, worktreePath: string): Promise<void> {
  const target = resolve(worktreePath);
  if (dirname(target) !== resolve(worktreesRoot)) throw new Error(`refusing to remove ${target}: not a directory directly under ${resolve(worktreesRoot)}`);
  if (existsSync(target)) await git(clonePath, ["worktree", "remove", "--force", target]);
  if (existsSync(join(clonePath, ".git"))) await git(clonePath, ["worktree", "prune"]);
}

export const headSha = (worktree: string): Promise<string> => git(worktree, ["rev-parse", "HEAD"]);

/** Commits every change in the worktree; returns false when there was nothing to commit. */
export async function commitAll(worktree: string, message: string): Promise<boolean> {
  await git(worktree, ["add", "-A"]);
  if ((await git(worktree, ["status", "--porcelain"])) === "") return false;
  await git(worktree, [...IDENTITY, "commit", "--quiet", "--no-verify", "-m", message]);
  return true;
}

/** Replaces the commits since `sha` by one with the same end result, so what they undid is never pushed. */
export async function squashOnto(worktree: string, sha: string, message: string): Promise<void> {
  await git(worktree, ["reset", "--soft", sha]);
  await commitAll(worktree, message);
}

/** Resets the worktree to `sha` and removes untracked files (a fix attempt's leftovers). */
export async function resetTo(worktree: string, sha: string): Promise<void> {
  await git(worktree, ["reset", "--hard", "--quiet", sha]);
  await git(worktree, ["clean", "-fd", "--quiet"]);
}

/**
 * Pushes HEAD to `branch` on origin. `--force-with-lease`: the branch is nightshift's own, and a fix
 * round re-run after a restart may replace a commit an interrupted attempt already pushed. The lease is
 * the remote-tracking ref, which a single-branch clone only keeps for our branch with this refspec added.
 */
export async function pushBranch(worktree: string, branch: string, context: GitContext): Promise<void> {
  await git(worktree, ["-c", `remote.origin.fetch=${branchRefspec(branch)}`, "push", "--quiet", "--force-with-lease", "origin", `HEAD:refs/heads/${branch}`], context);
}

export interface TestRun {
  readonly passed: boolean;
  readonly exitCode: number;
  /** The last part of stdout and stderr, for a repair prompt. */
  readonly outputTail: string;
  readonly durationMs: number;
  readonly failedCommand?: string;
}

/** Runs the repo's test command with `/bin/sh -c` in the worktree, without our service tokens. */
export async function runTests(worktree: string, command: string, timeoutMs: number): Promise<TestRun> {
  const started = Date.now();
  const result = await runCommand("/bin/sh", ["-c", command], { cwd: worktree, env: tirionEnv(process.env), timeoutMs });
  const output = `${result.stdout}${result.stderr === "" ? "" : `\n${result.stderr}`}`;
  const passed = result.code === 0;
  return {
    passed,
    exitCode: result.code,
    outputTail: output.slice(-4000),
    durationMs: Date.now() - started,
    ...(passed ? {} : { failedCommand: command }),
  };
}

/** Runs a sequence of test/typecheck commands, stopping at the first failure. */
export async function runTestCommands(
  worktree: string,
  commands: readonly { readonly command: string; readonly timeoutMs: number }[],
): Promise<TestRun> {
  let totalMs = 0;
  let lastTail = "";
  for (const item of commands) {
    const run = await runTests(worktree, item.command, item.timeoutMs);
    totalMs += run.durationMs;
    lastTail = run.outputTail;
    if (!run.passed) {
      return {
        passed: false,
        exitCode: run.exitCode,
        outputTail: run.outputTail,
        durationMs: totalMs,
        failedCommand: item.command,
      };
    }
  }
  return { passed: true, exitCode: 0, outputTail: lastTail, durationMs: totalMs };
}
