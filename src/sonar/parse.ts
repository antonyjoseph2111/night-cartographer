import type {
  ComponentMeasures,
  GateCondition,
  QualityCounts,
  QualityMetricSet,
  SoftwareQuality,
  SonarHotspot,
  SonarImpact,
  SonarIssue,
} from "./types.js";

type Json = Record<string, unknown>;

export const asRecord = (value: unknown): Json =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : {};
export const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const num = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) ? value : undefined);

/** `org_repo:src/a.ts` → `src/a.ts`; a key with no `:` has no path. */
export function pathOf(componentKey: string): string | undefined {
  const at = componentKey.indexOf(":");
  return at < 0 ? undefined : componentKey.slice(at + 1);
}

/** Paging total for any search response (`paging.total`, or a top-level `total` on older servers). */
export function totalOf(body: unknown): number {
  const record = asRecord(body);
  return num(asRecord(record["paging"])["total"]) ?? num(record["total"]) ?? 0;
}

// ---- measures ----

/** Never add plain `reliability_issues` and the like: component_tree answers 400 to the whole request. */
export const MQR_METRICS = [
  "software_quality_reliability_issues",
  "software_quality_security_issues",
  "software_quality_maintainability_issues",
] as const;
export const LEGACY_METRICS = ["bugs", "vulnerabilities", "code_smells"] as const;
export const COMMON_METRICS = ["coverage", "cognitive_complexity", "ncloc"] as const;

/** A measure value as a number: plain numbers, or the `total` of MQR JSON values like `{"total":3,...}`. */
export function measureNumber(value: unknown): number | undefined {
  if (typeof value !== "string" || value.trim() === "") return undefined;
  const plain = Number(value);
  if (Number.isFinite(plain)) return plain;
  try {
    return num(asRecord(JSON.parse(value))["total"]);
  } catch {
    return undefined;
  }
}

export function measureValues(measures: unknown): Record<string, number> {
  const values: Record<string, number> = {};
  for (const entry of asArray(measures)) {
    const record = asRecord(entry);
    const metric = str(record["metric"]);
    // `period.value` holds new-code measures when the metric has no overall value
    const value = measureNumber(record["value"]) ?? measureNumber(asRecord(record["period"])["value"]);
    if (metric !== undefined && value !== undefined) values[metric] = value;
  }
  return values;
}

const QUALITY_SOURCES: Record<keyof QualityCounts, { mqr: readonly string[]; legacy: string }> = {
  reliability: { mqr: ["software_quality_reliability_issues", "reliability_issues"], legacy: "bugs" },
  security: { mqr: ["software_quality_security_issues", "security_issues"], legacy: "vulnerabilities" },
  maintainability: { mqr: ["software_quality_maintainability_issues", "maintainability_issues"], legacy: "code_smells" },
};

export function qualityCounts(values: Readonly<Record<string, number>>, set: QualityMetricSet): QualityCounts {
  const counts: { -readonly [K in keyof QualityCounts]: number } = {};
  if (set === "none") return counts;
  for (const [quality, sources] of Object.entries(QUALITY_SOURCES) as [keyof QualityCounts, (typeof QUALITY_SOURCES)["security"]][]) {
    const keys = set === "mqr" ? sources.mqr : [sources.legacy];
    const found = keys.map((k) => values[k]).find((v) => v !== undefined);
    if (found !== undefined) counts[quality] = found;
  }
  return counts;
}

export const hasAnyMetric = (values: Readonly<Record<string, number>>, metrics: readonly string[]): boolean =>
  metrics.some((m) => values[m] !== undefined);

export function componentMeasures(component: unknown, set: QualityMetricSet): ComponentMeasures {
  const record = asRecord(component);
  const key = str(record["key"]) ?? "";
  const values = measureValues(record["measures"]);
  return {
    key,
    path: str(record["path"]) ?? pathOf(key),
    qualifier: str(record["qualifier"]),
    values,
    quality: qualityCounts(values, set),
  };
}

// ---- issues and hotspots ----

const QUALITIES: readonly string[] = ["RELIABILITY", "SECURITY", "MAINTAINABILITY"];

function parseImpacts(value: unknown): SonarImpact[] {
  return asArray(value).flatMap((entry) => {
    const record = asRecord(entry);
    const quality = str(record["softwareQuality"]);
    const severity = str(record["severity"]);
    return quality !== undefined && QUALITIES.includes(quality) && severity !== undefined
      ? [{ softwareQuality: quality as SoftwareQuality, severity }]
      : [];
  });
}

export function parseIssue(value: unknown): SonarIssue | undefined {
  const record = asRecord(value);
  const key = str(record["key"]);
  if (key === undefined) return undefined;
  const component = str(record["component"]) ?? "";
  return {
    key,
    rule: str(record["rule"]) ?? "",
    message: str(record["message"]) ?? "",
    component,
    path: pathOf(component),
    line: num(record["line"]) ?? num(asRecord(record["textRange"])["startLine"]),
    type: str(record["type"]),
    severity: str(record["severity"]),
    impacts: parseImpacts(record["impacts"]),
  };
}

export const parseIssues = (body: unknown): SonarIssue[] =>
  asArray(asRecord(body)["issues"]).flatMap((i) => parseIssue(i) ?? []);

export function parseHotspot(value: unknown): SonarHotspot | undefined {
  const record = asRecord(value);
  const key = str(record["key"]);
  if (key === undefined) return undefined;
  const component = str(record["component"]) ?? "";
  return {
    key,
    component,
    path: pathOf(component),
    line: num(record["line"]),
    message: str(record["message"]) ?? "",
    ruleKey: str(record["ruleKey"]),
    securityCategory: str(record["securityCategory"]),
    vulnerabilityProbability: str(record["vulnerabilityProbability"]),
    status: str(record["status"]),
  };
}

export const parseHotspots = (body: unknown): SonarHotspot[] =>
  asArray(asRecord(body)["hotspots"]).flatMap((h) => parseHotspot(h) ?? []);

// ---- quality gate ----

export interface ParsedGate {
  /** OK, WARN, ERROR or NONE as the server reports it; undefined when absent. */
  readonly status: string | undefined;
  readonly conditions: GateCondition[];
}

export function parseGate(body: unknown): ParsedGate {
  const status = asRecord(asRecord(body)["projectStatus"]);
  return {
    status: str(status["status"]),
    conditions: asArray(status["conditions"]).flatMap((entry) => {
      const c = asRecord(entry);
      const metricKey = str(c["metricKey"]);
      return metricKey === undefined
        ? []
        : [{
            status: str(c["status"]) ?? "",
            metricKey,
            comparator: str(c["comparator"]),
            errorThreshold: str(c["errorThreshold"]),
            actualValue: str(c["actualValue"]),
          }];
    }),
  };
}
