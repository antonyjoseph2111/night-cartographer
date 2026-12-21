import { describe, expect, it } from "vitest";
import { compileGlob, expandBraces, filterIssues } from "./issue-filter.js";
import type { SonarIssue } from "./types.js";

const issue = (path: string | undefined): SonarIssue => ({
  key: path ?? "project",
  rule: "r",
  message: "",
  component: "p",
  path,
  line: undefined,
  type: undefined,
  severity: undefined,
  impacts: [],
});

describe("compileGlob", () => {
  it.each([
    ["src/*.ts", "src/a.ts", true],
    ["src/*.ts", "src/deep/a.ts", false],
    ["src/**/*.ts", "src/a.ts", true],
    ["src/**/*.ts", "src/x/y/a.ts", true],
    ["src/**/*.ts", "srcs/a.ts", false],
    ["./src/**", "src/x/a.ts", true],
    ["src/a?.ts", "src/ab.ts", true],
    ["src/a.ts", "src/axts", false],
    ["src/[id]/(x)+.ts", "src/[id]/(x)+.ts", true],
    ["**/migrations/**", "migrations/1.sql", true],
    ["**/migrations/**", "a/b/migrations/c/1.js", true],
    ["**/migrations/**", "a/my-migrations/1.js", false],
    ["**/migrations/**", "a/migrations.ts", false],
  ])("%s on %s: %s", (glob, path, expected) => {
    expect(compileGlob(glob)(path)).toBe(expected);
  });

  it("expands braces, nested ones too", () => {
    expect(expandBraces("{a,b}.{ts,js}")).toEqual(["a.ts", "a.js", "b.ts", "b.js"]);
    expect(expandBraces("x{a,b{1,2}}")).toEqual(["xa", "xb1", "xb2"]);
  });

  it("refuses globs that could never match as written", () => {
    expect(() => compileGlob("!a")).toThrow("use exclude");
    expect(() => compileGlob("/src/**")).toThrow("relative to the repo root");
    expect(() => compileGlob("a.{ts,js")).toThrow("unclosed {");
    expect(() => compileGlob("a.ts}")).toThrow("unopened }");
  });
});

describe("filterIssues", () => {
  const issues = [issue("src/a.ts"), issue("src/migrations/1.ts"), issue("README.md"), issue(undefined)];
  const keys = (list: readonly SonarIssue[]) => list.map((i) => i.key);

  it("keeps everything without a filter", () => {
    expect(filterIssues(issues)).toEqual({ eligible: issues, leftOut: 0 });
  });

  it("applies include and exclude; exclude wins", () => {
    const { eligible, leftOut } = filterIssues(issues, { include: ["src/**"], exclude: ["**/migrations/**"] });
    expect([keys(eligible), leftOut]).toEqual([["src/a.ts"], 3]);
  });

  it("keeps issues without a path when there is only an exclude", () => {
    expect(keys(filterIssues(issues, { exclude: ["**/*.ts"] }).eligible)).toEqual(["README.md", "project"]);
  });
});
