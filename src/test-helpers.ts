import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gitBin } from "./git-bin.js";

/** The fake tirion binary the tests run instead of the real one (no model calls). */
export const FAKE_TIRION = fileURLToPath(new URL("../test/fixtures/fake-tirion.sh", import.meta.url));

/** A temp git repo with one commit holding README.md. */
export function makeGitRepo(): string {
  const dir = tempDir("nc-repo-");
  const git = (...args: string[]) => execFileSync(gitBin(), ["-C", dir, ...args], { stdio: "ignore" });
  git("init", "-q");
  writeFileSync(join(dir, "README.md"), "# demo\n");
  git("add", ".");
  git("-c", "user.email=test@example.com", "-c", "user.name=test", "commit", "-qm", "init");
  return dir;
}

/** False once a process is gone or a zombie. Linux only (reads /proc). */
export function isAlive(pid: number): boolean {
  const stat = `/proc/${pid}/stat`;
  if (!existsSync(stat)) return false;
  const state = readFileSync(stat, "utf8").split(") ")[1]?.[0];
  return state !== undefined && state !== "Z";
}

export const tempDir = (prefix = "nc-test-"): string => mkdtempSync(join(tmpdir(), prefix));

export const noSleep = (): Promise<void> => Promise.resolve();

export async function waitFor(check: () => Promise<boolean> | boolean, timeoutMs = 2000): Promise<void> {
  const started = Date.now();
  while (!(await check())) {
    if (Date.now() - started > timeoutMs) throw new Error("waitFor timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
