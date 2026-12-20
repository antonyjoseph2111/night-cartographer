import { pathOf } from "./parse.js";
import type { SoftwareQuality, SonarIssue, SonarSnapshot } from "./types.js";

export const DEFAULT_MAX_CONSECUTIVE_RULE = 5;

const EXCLUDED_DIR_PATTERN =
  /(?:^|\/)(?:\.github|\.yarn|coverage|build|dist|lib-dist|dev-dist|out|storybook-static|vendor|vendored|third_party|third-party|generated|__generated__|node_modules)(?:\/|$)/i;
const EXCLUDED_FILE_PATTERN = /\.(?:generated|gen)\.[^/]+$|\.min\.(?:js|css)$|\.bundle(?:\.[^/]+)?\.js$/i;
const TEST_DIR_PATTERN = /(?:^|\/)(?:__tests__|__mocks__|test|tests|e2e|vrt)(?:\/|$)/i;
const TEST_FILE_PATTERN = /\.(?:test|spec|e2e)\.[^/]+$/i;

const issueRawPath = (issue: Pick<SonarIssue, "path" | "component">): string =>
  (issue.path ?? pathOf(issue.component) ?? issue.component).replace(/^\.\//, "");

/** Issues in generated, vendored, build, coverage or `.github` files are skipped during sweep selection. */
export function isExcludedIssuePath(path: string | undefined): boolean {
  if (path === undefined || path.trim() === "") return false;
  const clean = path.trim().replace(/^\.\//, "");
  return EXCLUDED_DIR_PATTERN.test(clean) || EXCLUDED_FILE_PATTERN.test(clean);
}

/** True for test files and directories so source issues are preferred ahead of tests. */
export function isTestIssuePath(path: string | undefined): boolean {
  if (path === undefined || path.trim() === "") return false;
  const clean = path.trim().replace(/^\.\//, "");
  return TEST_DIR_PATTERN.test(clean) || TEST_FILE_PATTERN.test(clean);
}

/** Package bucket for spreading jobs across a monorepo (`packages/<name>` or top-level directory). */
export function issuePackage(issue: Pick<SonarIssue, "path" | "component">): string {
  const clean = issueRawPath(issue);
  const parts = clean.split("/").filter(Boolean);
  if (parts.length <= 1) return "root";
  if ((parts[0] === "packages" || parts[0] === "apps") && parts[1] !== undefined) {
    return `${parts[0]}/${parts[1]}`;
  }
  return parts[0] ?? "root";
}

const SEVERITY_RANK: Readonly<Record<string, number>> = {
  BLOCKER: 5,
  HIGH: 4,
  CRITICAL: 4,
  MEDIUM: 3,
  MAJOR: 3,
  LOW: 2,
  MINOR: 2,
  INFO: 1,
};

const LEGACY_TYPE_QUALITY: Readonly<Record<string, SoftwareQuality>> = {
  BUG: "RELIABILITY",
  VULNERABILITY: "SECURITY",
  CODE_SMELL: "MAINTAINABILITY",
};

/** The qualities an issue affects: its MQR impacts, else its legacy type. */
export function issueQualities(issue: SonarIssue): SoftwareQuality[] {
  if (issue.impacts.length > 0) return [...new Set(issue.impacts.map((i) => i.softwareQuality))];
  const quality = issue.type === undefined ? undefined : LEGACY_TYPE_QUALITY[issue.type];
  return quality === undefined ? [] : [quality];
}

/** The highest severity across impacts and the legacy severity, 0 when none is known. */
export function severityRank(issue: SonarIssue): number {
  const ranks = [...issue.impacts.map((i) => i.severity), issue.severity].map((s) => (s === undefined ? 0 : (SEVERITY_RANK[s] ?? 0)));
  return Math.max(0, ...ranks);
}

/** 0 for source issues, 1 for test issues. */
export const sourceTier = (issue: Pick<SonarIssue, "path" | "component">): number =>
  isTestIssuePath(issue.path ?? pathOf(issue.component)) ? 1 : 0;

/** 0 for issues touching reliability or security, 1 for the rest. */
export const qualityTier = (issue: SonarIssue): number =>
  issueQualities(issue).some((q) => q === "RELIABILITY" || q === "SECURITY") ? 0 : 1;

export function compareIssues(a: SonarIssue, b: SonarIssue): number {
  return (
    sourceTier(a) - sourceTier(b) ||
    qualityTier(a) - qualityTier(b) ||
    severityRank(b) - severityRank(a) ||
    (a.path ?? a.component).localeCompare(b.path ?? b.component) ||
    (a.line ?? 0) - (b.line ?? 0) ||
    a.key.localeCompare(b.key)
  );
}

export interface TopIssuesOptions {
  readonly maxConsecutiveRule?: number;
}

/**
 * Picks up to `n` eligible issues: skips generated/vendored/build/coverage/.github paths, prefers
 * source over tests, and spreads jobs across packages and rules (never exceeding `maxConsecutiveRule`
 * of the same rule in a row when another rule is available).
 */
export function topIssues(snapshot: Pick<SonarSnapshot, "issues">, n: number, options: TopIssuesOptions = {}): SonarIssue[] {
  if (!(n > 0)) return [];
  const limit = Math.floor(n);
  const maxRun = Math.max(1, options.maxConsecutiveRule ?? DEFAULT_MAX_CONSECUTIVE_RULE);
  const remaining = snapshot.issues
    .filter((issue) => !isExcludedIssuePath(issue.path ?? pathOf(issue.component)))
    .sort(compareIssues);

  const picked: SonarIssue[] = [];
  const pkgCounts = new Map<string, number>();
  const ruleCounts = new Map<string, number>();
  let lastRule: string | undefined;
  let lastPkg: string | undefined;
  let consecutiveRule = 0;

  while (picked.length < limit && remaining.length > 0) {
    // Source issues always take priority over test issues.
    const activeTier = sourceTier(remaining[0]!);
    const tierIndices: number[] = [];
    for (let i = 0; i < remaining.length; i++) {
      if (sourceTier(remaining[i]!) === activeTier) tierIndices.push(i);
    }
    const nonRepeating =
      lastRule !== undefined && consecutiveRule >= maxRun
        ? tierIndices.filter((i) => remaining[i]!.rule !== lastRule)
        : tierIndices;
    const pool = nonRepeating.length > 0 ? nonRepeating : tierIndices;

    let bestIdx = pool[0]!;
    for (let p = 1; p < pool.length; p++) {
      const idx = pool[p]!;
      const cand = remaining[idx]!;
      const best = remaining[bestIdx]!;
      const candPkg = issuePackage(cand);
      const bestPkg = issuePackage(best);
      const cmp =
        (pkgCounts.get(candPkg) ?? 0) - (pkgCounts.get(bestPkg) ?? 0) ||
        (ruleCounts.get(cand.rule) ?? 0) - (ruleCounts.get(best.rule) ?? 0) ||
        Number(cand.rule === lastRule) - Number(best.rule === lastRule) ||
        Number(candPkg === lastPkg) - Number(bestPkg === lastPkg) ||
        idx - bestIdx;
      if (cmp < 0) bestIdx = idx;
    }

    const chosen = remaining.splice(bestIdx, 1)[0]!;
    picked.push(chosen);
    const pkg = issuePackage(chosen);
    pkgCounts.set(pkg, (pkgCounts.get(pkg) ?? 0) + 1);
    ruleCounts.set(chosen.rule, (ruleCounts.get(chosen.rule) ?? 0) + 1);
    if (chosen.rule === lastRule) consecutiveRule++;
    else {
      lastRule = chosen.rule;
      consecutiveRule = 1;
    }
    lastPkg = pkg;
  }
  return picked;
}
