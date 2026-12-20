import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { tempDir } from "./test-helpers.js";
import { GIT_BIN_CANDIDATES, gitBin, isExecutableFile, resetGitBinCache, resolveGitBin } from "./git-bin.js";

afterEach(() => {
  vi.unstubAllEnvs();
  resetGitBinCache();
});

const only = (...present: string[]) => (path: string) => present.includes(path);

describe("resolveGitBin", () => {
  it("uses NIGHTSHIFT_GIT_BIN when set", () => {
    expect(resolveGitBin({ NIGHTSHIFT_GIT_BIN: " /opt/git/bin/git " }, only("/opt/git/bin/git", "/usr/bin/git"))).toBe("/opt/git/bin/git");
  });

  it("rejects a relative or missing NIGHTSHIFT_GIT_BIN instead of falling back", () => {
    expect(() => resolveGitBin({ NIGHTSHIFT_GIT_BIN: "git" }, only("/usr/bin/git"))).toThrow(
      'NIGHTSHIFT_GIT_BIN must be an absolute path, got "git"',
    );
    expect(() => resolveGitBin({ NIGHTSHIFT_GIT_BIN: "/nope/git" }, only("/usr/bin/git"))).toThrow(
      "NIGHTSHIFT_GIT_BIN is not an executable file: /nope/git",
    );
  });

  it("checks the fixed list in order, ignoring a blank NIGHTSHIFT_GIT_BIN", () => {
    expect(resolveGitBin({}, only("/usr/bin/git", "/bin/git"))).toBe("/usr/bin/git");
    expect(resolveGitBin({ NIGHTSHIFT_GIT_BIN: "  " }, only("/bin/git", "/usr/local/bin/git"))).toBe("/bin/git");
    expect(resolveGitBin({}, only("/usr/local/bin/git"))).toBe("/usr/local/bin/git");
  });

  it("never searches PATH", () => {
    const checked: string[] = [];
    expect(() => resolveGitBin({ PATH: "/somewhere/bin" }, (p) => {
      checked.push(p);
      return false;
    })).toThrow(
      "git not found: checked /usr/bin/git, /bin/git, /usr/local/bin/git; set NIGHTSHIFT_GIT_BIN to its absolute path",
    );
    expect(checked).toEqual([...GIT_BIN_CANDIDATES]);
  });
});

describe("isExecutableFile", () => {
  it("accepts executable files only", () => {
    const dir = tempDir();
    const exe = join(dir, "exe");
    const plain = join(dir, "plain");
    writeFileSync(exe, "#!/bin/sh\n");
    chmodSync(exe, 0o755);
    writeFileSync(plain, "");
    chmodSync(plain, 0o644);
    expect(isExecutableFile(exe)).toBe(true);
    expect(isExecutableFile(plain)).toBe(false);
    expect(isExecutableFile(dir)).toBe(false);
    expect(isExecutableFile(join(dir, "missing"))).toBe(false);
  });
});

describe("gitBin", () => {
  it("resolves once from the environment and caches the result", () => {
    const dir = tempDir();
    const fake = join(dir, "git");
    writeFileSync(fake, "#!/bin/sh\n");
    chmodSync(fake, 0o755);
    vi.stubEnv("NIGHTSHIFT_GIT_BIN", fake);
    expect(gitBin()).toBe(fake);
    vi.stubEnv("NIGHTSHIFT_GIT_BIN", "/elsewhere/git");
    expect(gitBin()).toBe(fake);
    resetGitBinCache();
    expect(() => gitBin()).toThrow("NIGHTSHIFT_GIT_BIN is not an executable file: /elsewhere/git");
  });
});
