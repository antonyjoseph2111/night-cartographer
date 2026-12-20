import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { gitBin } from "../git-bin.js";

const git = (worktree: string, args: readonly string[]): string =>
  execFileSync(gitBin(), ["-C", worktree, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

/**
 * Throws unless `worktree` is the top of a git work tree, so a reset can never reach a parent
 * repository from one of its subfolders.
 */
export function assertWorktreeRoot(worktree: string): void {
  const top = git(worktree, ["rev-parse", "--show-toplevel"]);
  if (realpathSync(top) !== realpathSync(worktree)) {
    throw new Error(`${worktree} is not the root of a git worktree (its root is ${top})`);
  }
}

/** Compensation for a Tirion step: `git reset --hard` and `git clean -fd` in its worktree. */
export function resetWorktree(worktree: string): void {
  assertWorktreeRoot(worktree);
  git(worktree, ["reset", "--hard", "--quiet"]);
  git(worktree, ["clean", "-fd", "--quiet"]);
}
