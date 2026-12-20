import { describe, expect, it } from "vitest";
import { StepParked } from "../saga/saga.js";
import { fixPrompt, repairPrompt } from "./prompt.js";
import { latest, runLogEvent, withRunLog } from "./run-log.js";
import { appendRunLog } from "./run-log.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "../test-helpers.js";

const issue = { key: "k", rule: "ts:S1", message: "m", component: "p", path: undefined, line: undefined, type: undefined, severity: undefined, impacts: [] };

describe("prompts", () => {
  it("fixPrompt falls back to the component and leaves out empty impacts", () => {
    const text = fixPrompt(issue, "npm test");
    expect(text).toContain("- File: p\n");
    expect(text).not.toContain("Impacts");
    expect(text).toContain("`npm test` must succeed");
  });

  it("repairPrompt for a gate with nothing listed", () => {
    const text = repairPrompt({ kind: "gate", conditions: [{ status: "OK", metricKey: "x", comparator: undefined, errorThreshold: undefined, actualValue: undefined }], newIssues: [] }, "t");
    expect(text).toContain("Failing conditions:\n- (none reported)");
    expect(text).toContain("New issues on the pull request:\n- (none)");
    const odd = repairPrompt({ kind: "gate", conditions: [{ status: "ERROR", metricKey: "x", comparator: undefined, errorThreshold: undefined, actualValue: undefined }], newIssues: [] }, "t");
    expect(odd).toContain("- x: ? (? ?)");
  });
});

describe("run log", () => {
  it("latest prefers the step's own value, then the newest earlier one", () => {
    expect(latest({ a: 1 }, { s1: { a: 2 } }, "a")).toBe(1);
    expect(latest({ a: null }, { s1: { a: 2 }, s2: { a: 3 }, s3: "x" }, "a")).toBe(3);
    expect(latest(undefined, {}, "a")).toBeUndefined();
  });

  it("records failures, parks and non-Error throws", () => {
    const base = { jobId: "j", step: "s", at: 0, durationMs: 5, prior: {} };
    expect(runLogEvent({ ...base, error: new StepParked("wait", 1) })).toMatchObject({ outcome: "parked", error: "wait" });
    expect(runLogEvent({ ...base, error: "boom" })).toMatchObject({ outcome: "failed", error: "boom" });
    expect(runLogEvent({ ...base, result: "plain" })).toMatchObject({ outcome: "ok", model: null, prNumber: null });
  });

  it("withRunLog logs a failed step and rethrows; compensation passes through", async () => {
    const path = join(tempDir(), "log", "run.jsonl");
    let compensated = false;
    const [step] = withRunLog(
      [{ stepId: "s", run: () => Promise.reject(new Error("nope")), compensate: () => void (compensated = true) }],
      { jobId: "j", path },
    );
    await expect(step?.run({ stepId: "s", idempotencyKey: "k" })).rejects.toThrow("nope");
    await step?.compensate({ stepId: "s", idempotencyKey: "k" });
    expect(compensated).toBe(true);
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ jobId: "j", step: "s", outcome: "failed", error: "nope" });
    appendRunLog(path, runLogEvent({ jobId: "j", step: "t", at: 0, durationMs: 0, prior: {} }));
    expect(readFileSync(path, "utf8").trim().split("\n")).toHaveLength(2);
  });
});
