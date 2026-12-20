import { describe, expect, it } from "vitest";
import { fixture } from "../../test/fixtures/sonar/fake-fetch.js";
import { parseIssues } from "./parse.js";
import { issueQualities, qualityTier, severityRank, topIssues } from "./top-issues.js";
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
