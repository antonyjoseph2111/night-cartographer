import { describe, expect, it } from "vitest";
import {
  asRecord,
  componentMeasures,
  measureNumber,
  measureValues,
  parseGate,
  parseHotspots,
  parseIssue,
  parseIssues,
  pathOf,
  qualityCounts,
  totalOf,
} from "./parse.js";

describe("measureNumber", () => {
  it("reads plain numbers and MQR JSON totals", () => {
    expect(measureNumber("81.4")).toBe(81.4);
    expect(measureNumber('{"LOW":1,"total":4}')).toBe(4);
  });

  it("ignores empty, non-numeric and total-less values", () => {
    expect(measureNumber("")).toBeUndefined();
    expect(measureNumber(3)).toBeUndefined();
    expect(measureNumber("WORK_DUR")).toBeUndefined();
    expect(measureNumber('{"LOW":1}')).toBeUndefined();
  });
});

describe("measures", () => {
  it("measureValues skips entries without a metric or a value", () => {
    expect(measureValues([{ metric: "a", value: "1" }, { value: "2" }, { metric: "b" }, "junk"])).toEqual({ a: 1 });
    expect(measureValues(undefined)).toEqual({});
  });

  it("qualityCounts prefers software_quality_* over the JSON MQR metric", () => {
    expect(qualityCounts({ software_quality_reliability_issues: 2, reliability_issues: 9 }, "mqr")).toEqual({ reliability: 2 });
    expect(qualityCounts({ bugs: 1 }, "none")).toEqual({});
  });

  it("componentMeasures derives the path from the key when absent", () => {
    expect(componentMeasures({ key: "p:a/b.ts", measures: [] }, "legacy")).toEqual({
      key: "p:a/b.ts", path: "a/b.ts", qualifier: undefined, values: {}, quality: {},
    });
    expect(componentMeasures(undefined, "none").key).toBe("");
  });
});

describe("small helpers", () => {
  it("pathOf, totalOf and asRecord", () => {
    expect(pathOf("proj")).toBeUndefined();
    expect(pathOf("proj:src/x:y.ts")).toBe("src/x:y.ts");
    expect(totalOf({ paging: { total: 5 } })).toBe(5);
    expect(totalOf({ total: 4 })).toBe(4);
    expect(totalOf(null)).toBe(0);
    expect(asRecord([1])).toEqual({});
  });
});

describe("issues and hotspots", () => {
  it("parseIssue tolerates missing fields and filters unknown impacts", () => {
    expect(parseIssue({ key: "k", impacts: [{ softwareQuality: "SECURITY", severity: "LOW" }, { softwareQuality: "SPEED", severity: "HIGH" }, { softwareQuality: "RELIABILITY" }] })).toEqual({
      key: "k",
      rule: "",
      message: "",
      component: "",
      path: undefined,
      line: undefined,
      type: undefined,
      severity: undefined,
      impacts: [{ softwareQuality: "SECURITY", severity: "LOW" }],
    });
  });

  it("drops issues and hotspots without a key", () => {
    expect(parseIssues({ issues: [{ rule: "r" }, { key: "a" }] }).map((i) => i.key)).toEqual(["a"]);
    expect(parseHotspots({ hotspots: [{}, { key: "h" }] })).toEqual([
      {
        key: "h", component: "", path: undefined, line: undefined, message: "",
        ruleKey: undefined, securityCategory: undefined, vulnerabilityProbability: undefined, status: undefined,
      },
    ]);
    expect(parseIssues(undefined)).toEqual([]);
  });
});

describe("parseGate", () => {
  it("drops conditions without a metric key", () => {
    expect(parseGate({ projectStatus: { status: "WARN", conditions: [{ status: "WARN" }, { metricKey: "m" }] } })).toEqual({
      status: "WARN",
      conditions: [{ status: "", metricKey: "m", comparator: undefined, errorThreshold: undefined, actualValue: undefined }],
    });
    expect(parseGate({})).toEqual({ status: undefined, conditions: [] });
  });
});
