/** Software qualities of the Sonar MQR (Multi-Quality Rule) mode. */
export type SoftwareQuality = "RELIABILITY" | "SECURITY" | "MAINTAINABILITY";

export interface SonarImpact {
  readonly softwareQuality: SoftwareQuality;
  /** BLOCKER, HIGH, MEDIUM, LOW or INFO. */
  readonly severity: string;
}

export interface SonarIssue {
  readonly key: string;
  readonly rule: string;
  readonly message: string;
  /** Component key, e.g. `org_repo:src/a.ts`. */
  readonly component: string;
  /** Path inside the project, derived from the component key. */
  readonly path: string | undefined;
  readonly line: number | undefined;
  /** Legacy type: BUG, VULNERABILITY or CODE_SMELL. */
  readonly type: string | undefined;
  /** Legacy severity: BLOCKER, CRITICAL, MAJOR, MINOR or INFO. */
  readonly severity: string | undefined;
  readonly impacts: readonly SonarImpact[];
}

export interface SonarHotspot {
  readonly key: string;
  readonly component: string;
  readonly path: string | undefined;
  readonly line: number | undefined;
  readonly message: string;
  readonly ruleKey: string | undefined;
  readonly securityCategory: string | undefined;
  /** HIGH, MEDIUM or LOW. */
  readonly vulnerabilityProbability: string | undefined;
  readonly status: string | undefined;
}

/** Which quality metrics the server answered: MQR, the legacy bugs/vulnerabilities/code_smells, or neither. */
export type QualityMetricSet = "mqr" | "legacy" | "none";

export interface QualityCounts {
  readonly reliability?: number;
  readonly security?: number;
  readonly maintainability?: number;
}

export interface ComponentMeasures {
  readonly key: string;
  readonly path: string | undefined;
  readonly qualifier: string | undefined;
  /** Every numeric measure returned, by metric key (JSON-valued MQR metrics hold their `total`). */
  readonly values: Readonly<Record<string, number>>;
  readonly quality: QualityCounts;
}

export interface SonarMeasures {
  readonly metricSet: QualityMetricSet;
  readonly project: ComponentMeasures;
  readonly files: readonly ComponentMeasures[];
}

export interface SonarSnapshot {
  readonly projectKey: string;
  readonly fetchedAt: string;
  readonly measures: SonarMeasures;
  readonly issues: readonly SonarIssue[];
  /** The server's total; larger than `issues.length` when the 10,000-result search cap truncated it. */
  readonly issuesTotal: number;
  readonly hotspots: readonly SonarHotspot[];
}

export interface GateCondition {
  readonly status: string;
  readonly metricKey: string;
  readonly comparator: string | undefined;
  readonly errorThreshold: string | undefined;
  readonly actualValue: string | undefined;
}

export type PrGateStatus = "OK" | "ERROR" | "TIMEOUT";

export type PrGateCheckStatus = "OK" | "ERROR" | "PENDING";

export interface PrGateResult {
  readonly status: PrGateStatus;
  readonly conditions: readonly GateCondition[];
  readonly newIssues: readonly SonarIssue[];
  /** Status polls made, the last included. */
  readonly polls: number;
}

export interface PrGateCheck {
  readonly status: PrGateCheckStatus;
  readonly conditions: readonly GateCondition[];
  readonly newIssues: readonly SonarIssue[];
}
