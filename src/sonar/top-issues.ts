import type { SoftwareQuality, SonarIssue, SonarSnapshot } from "./types.js";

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

/** 0 for issues touching reliability or security, 1 for the rest. */
export const qualityTier = (issue: SonarIssue): number =>
  issueQualities(issue).some((q) => q === "RELIABILITY" || q === "SECURITY") ? 0 : 1;

export function compareIssues(a: SonarIssue, b: SonarIssue): number {
  return (
    qualityTier(a) - qualityTier(b) ||
    severityRank(b) - severityRank(a) ||
    (a.path ?? a.component).localeCompare(b.path ?? b.component) ||
    (a.line ?? 0) - (b.line ?? 0) ||
    a.key.localeCompare(b.key)
  );
}

/** The top `n` issues for Sonar-fix jobs: reliability and security first, then by severity; ties are deterministic. */
export function topIssues(snapshot: Pick<SonarSnapshot, "issues">, n: number): SonarIssue[] {
  if (!(n > 0)) return [];
  return [...snapshot.issues].sort(compareIssues).slice(0, Math.floor(n));
}
