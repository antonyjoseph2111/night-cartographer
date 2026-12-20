import { accessSync, constants, statSync } from "node:fs";
import { isAbsolute } from "node:path";

/** Where git is looked for when NIGHTSHIFT_GIT_BIN is not set. PATH is never searched. */
export const GIT_BIN_CANDIDATES = ["/usr/bin/git", "/bin/git", "/usr/local/bin/git"] as const;

type Env = Readonly<Record<string, string | undefined>>;

/** True for an executable regular file. */
export function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * The absolute path of git: NIGHTSHIFT_GIT_BIN when set (it must be an absolute path to an executable),
 * otherwise the first executable in GIT_BIN_CANDIDATES. Throws when none is usable.
 */
export function resolveGitBin(env: Env, isExecutable: (path: string) => boolean = isExecutableFile): string {
  const configured = env["NIGHTSHIFT_GIT_BIN"]?.trim();
  if (configured) {
    if (!isAbsolute(configured)) throw new Error(`NIGHTSHIFT_GIT_BIN must be an absolute path, got "${configured}"`);
    if (!isExecutable(configured)) throw new Error(`NIGHTSHIFT_GIT_BIN is not an executable file: ${configured}`);
    return configured;
  }
  const found = GIT_BIN_CANDIDATES.find((path) => isExecutable(path));
  if (found === undefined) {
    throw new Error(`git not found: checked ${GIT_BIN_CANDIDATES.join(", ")}; set NIGHTSHIFT_GIT_BIN to its absolute path`);
  }
  return found;
}

let cached: string | undefined;

/** The absolute git path for this process, resolved once from process.env. */
export function gitBin(): string {
  cached ??= resolveGitBin(process.env);
  return cached;
}

/** Test hook: forget the cached path so the next `gitBin()` resolves again. */
export function resetGitBinCache(): void {
  cached = undefined;
}
