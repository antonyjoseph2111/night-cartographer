import { describe, expect, it } from "vitest";
import { fixture } from "../../test/fixtures/sonar/fake-fetch.js";
import { parseIssues } from "./parse.js";
import { isExcludedIssuePath, isTestIssuePath, issuePackage, issueQualities, qualityTier, severityRank, topIssues } from "./top-issues.js";
import type { SonarIssue } from "./types.js";

const issue = (over: Partial<SonarIssue> & { key: string }): SonarIssue => ({
  rule: "r",
  message: "",
  component: `p:${over.path ?? "a.ts"}`,
  path: "a.ts",
  line: undefined,
  type: undefined,
  severity: undefined,
  impacts: [],
  ...over,
});

const recorded = [...parseIssues(JSON.parse(fixture("issues-search.p1"))), ...parseIssues(JSON.parse(fixture("issues-search.p2")))];

describe("topIssues", () => {
  it("puts reliability and security ahead of a more severe maintainability issue", () => {
    // AY-smell-1 is HIGH maintainability; the bug is only MEDIUM reliability
    expect(topIssues({ issues: recorded }, 3).map((i) => i.key)).toEqual(["AY-vuln-1", "AY-bug-1", "AY-smell-1"]);
  });

  it("orders by severity within a tier, then by path, line and key", () => {
    const issues = [
      issue({ key: "low", type: "BUG", severity: "MINOR" }),
      issue({ key: "z", type: "VULNERABILITY", severity: "BLOCKER", path: "b.ts", line: 1 }),
      issue({ key: "y", type: "BUG", severity: "BLOCKER", path: "a.ts", line: 9 }),
      issue({ key: "x", type: "BUG", severity: "BLOCKER", path: "a.ts", line: 2 }),
      issue({ key: "w", type: "BUG", severity: "BLOCKER", path: "a.ts", line: 2 }),
      issue({ key: "smell", type: "CODE_SMELL", severity: "BLOCKER" }),
    ];
    expect(topIssues({ issues }, 10).map((i) => i.key)).toEqual(["w", "x", "y", "z", "low", "smell"]);
  });

  it("takes at most n, and none for n <= 0", () => {
    expect(topIssues({ issues: recorded }, 1.9)).toHaveLength(1);
    expect(topIssues({ issues: recorded }, 0)).toEqual([]);
    expect(topIssues({ issues: recorded }, Number.NaN)).toEqual([]);
  });

  it("does not mutate the snapshot", () => {
    const issues = [...recorded];
    topIssues({ issues }, 3);
    expect(issues.map((i) => i.key)).toEqual(["AY-smell-1", "AY-bug-1", "AY-vuln-1"]);
  });

  it("sorts issues without a path by component key", () => {
    const issues = [issue({ key: "b", path: undefined, component: "p2" }), issue({ key: "a", path: undefined, component: "p1" })];
    expect(topIssues({ issues }, 2).map((i) => i.key)).toEqual(["a", "b"]);
  });

  it("skips generated, vendored, build, coverage and .github files", () => {
    const issues = [
      issue({ key: "gh", path: ".github/workflows/main.yml", type: "BUG", severity: "BLOCKER" }),
      issue({ key: "cov", path: "packages/loot-core/coverage/lcov.js", type: "BUG", severity: "BLOCKER" }),
      issue({ key: "bld", path: "packages/desktop-client/build/app.js", type: "BUG", severity: "BLOCKER" }),
      issue({ key: "dist", path: "packages/api/dist/index.js", type: "BUG", severity: "BLOCKER" }),
      issue({ key: "ven", path: "vendor/lib/foo.ts", type: "BUG", severity: "BLOCKER" }),
      issue({ key: "gen1", path: "packages/loot-core/src/generated/types.ts", type: "BUG", severity: "BLOCKER" }),
      issue({ key: "gen2", path: "packages/loot-core/src/schema.generated.ts", type: "BUG", severity: "BLOCKER" }),
      issue({ key: "min", path: "packages/desktop-client/public/app.min.js", type: "BUG", severity: "BLOCKER" }),
      issue({ key: "src", path: "packages/loot-core/src/real.ts", type: "CODE_SMELL", severity: "MINOR" }),
    ];
    expect(topIssues({ issues }, 10).map((i) => i.key)).toEqual(["src"]);
    expect(isExcludedIssuePath(".github/actions/setup/action.yml")).toBe(true);
    expect(isExcludedIssuePath("packages/loot-core/src/real.ts")).toBe(false);
    expect(isExcludedIssuePath(undefined)).toBe(false);
  });

  it("prefers source files over test files", () => {
    const issues = [
      issue({ key: "t1", path: "packages/loot-core/src/a.test.ts", type: "BUG", severity: "BLOCKER", rule: "r1" }),
      issue({ key: "t2", path: "packages/desktop-client/e2e/login.ts", type: "VULNERABILITY", severity: "BLOCKER", rule: "r2" }),
      issue({ key: "t3", path: "packages/sync-server/src/__tests__/db.ts", type: "BUG", severity: "CRITICAL", rule: "r3" }),
      issue({ key: "s1", path: "packages/loot-core/src/real.ts", type: "CODE_SMELL", severity: "MINOR", rule: "r4" }),
    ];
    expect(topIssues({ issues }, 2).map((i) => i.key)).toEqual(["s1", "t2"]);
    expect(isTestIssuePath("packages/loot-core/src/a.test.tsx")).toBe(true);
    expect(isTestIssuePath("packages/loot-core/src/a.ts")).toBe(false);
  });

  it("spreads jobs across packages and rules and caps consecutive same-rule runs at 5", () => {
    const issues: SonarIssue[] = [
      ...Array.from({ length: 12 }, (_, idx) =>
        issue({
          key: `lc-r1-${idx}`,
          path: `packages/loot-core/src/f${idx}.ts`,
          rule: "typescript:S3776",
          type: "BUG",
          severity: "BLOCKER",
        }),
      ),
      ...Array.from({ length: 4 }, (_, idx) =>
        issue({
          key: `dc-r2-${idx}`,
          path: `packages/desktop-client/src/f${idx}.tsx`,
          rule: "typescript:S6582",
          type: "CODE_SMELL",
          severity: "MAJOR",
        }),
      ),
      ...Array.from({ length: 4 }, (_, idx) =>
        issue({
          key: `ss-r3-${idx}`,
          path: `packages/sync-server/src/f${idx}.ts`,
          rule: "typescript:S1854",
          type: "CODE_SMELL",
          severity: "MINOR",
        }),
      ),
    ];

    const picked = topIssues({ issues }, 12);
    expect(picked).toHaveLength(12);
    const pkgs = new Set(picked.map((i) => issuePackage(i)));
    expect(pkgs).toEqual(new Set(["packages/loot-core", "packages/desktop-client", "packages/sync-server"]));

    // Check first 3 cover all 3 packages and 3 distinct rules
    expect(new Set(picked.slice(0, 3).map((i) => issuePackage(i))).size).toBe(3);
    expect(new Set(picked.slice(0, 3).map((i) => i.rule)).size).toBe(3);

    // Never more than 5 of the same rule in a row
    let maxRun = 0;
    let curRun = 0;
    let prevRule: string | undefined;
    for (const item of picked) {
      curRun = item.rule === prevRule ? curRun + 1 : 1;
      prevRule = item.rule;
      maxRun = Math.max(maxRun, curRun);
    }
    expect(maxRun).toBeLessThanOrEqual(5);
  });
});

describe("ranking helpers", () => {
  it("issueQualities uses impacts, else the legacy type", () => {
    expect(issueQualities(issue({ key: "a", type: "BUG", impacts: [{ softwareQuality: "SECURITY", severity: "LOW" }, { softwareQuality: "SECURITY", severity: "HIGH" }] }))).toEqual(["SECURITY"]);
    expect(issueQualities(issue({ key: "a", type: "VULNERABILITY" }))).toEqual(["SECURITY"]);
    expect(issueQualities(issue({ key: "a", type: "SECURITY_HOTSPOT" }))).toEqual([]);
    expect(issueQualities(issue({ key: "a" }))).toEqual([]);
  });

  it("severityRank takes the highest of impacts and legacy severity", () => {
    expect(severityRank(issue({ key: "a", severity: "MINOR", impacts: [{ softwareQuality: "RELIABILITY", severity: "HIGH" }] }))).toBe(4);
    expect(severityRank(issue({ key: "a", severity: "WEIRD" }))).toBe(0);
    expect(severityRank(issue({ key: "a" }))).toBe(0);
  });

  it("qualityTier", () => {
    expect(qualityTier(issue({ key: "a", type: "CODE_SMELL", impacts: [{ softwareQuality: "MAINTAINABILITY", severity: "LOW" }, { softwareQuality: "RELIABILITY", severity: "LOW" }] }))).toBe(0);
    expect(qualityTier(issue({ key: "a", type: "CODE_SMELL" }))).toBe(1);
  });
});
