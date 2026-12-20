import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { makeGitRepo } from "../test-helpers.js";
import { assertWorktreeRoot, resetWorktree } from "./worktree.js";

describe("resetWorktree", () => {
  it("drops tracked edits and untracked files", () => {
    const repo = makeGitRepo();
    writeFileSync(join(repo, "README.md"), "changed\n");
    mkdirSync(join(repo, "new-dir"));
    writeFileSync(join(repo, "new-dir", "file.ts"), "x");
    resetWorktree(repo);
    expect(readFileSync(join(repo, "README.md"), "utf8")).toBe("# demo\n");
    expect(existsSync(join(repo, "new-dir"))).toBe(false);
  });

  it("refuses a folder inside a worktree", () => {
    const repo = makeGitRepo();
    mkdirSync(join(repo, "sub"));
    expect(() => assertWorktreeRoot(join(repo, "sub"))).toThrow("is not the root of a git worktree");
  });
});
