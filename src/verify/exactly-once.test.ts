import { describe, expect, it } from "vitest";
import { checkRun, effectCounts, formatReport } from "./exactly-once.js";

const steps = ["step-1", "step-2"];
const effect = (stepId: string, jobId = "j") => ({ jobId, stepId, idempotencyKey: `k-${stepId}` });

describe("effectCounts", () => {
  it("counts one job's effects per step, ignoring other jobs", () => {
    const counts = effectCounts([effect("step-1"), effect("step-1", "other")], "j", steps);
    expect([...counts]).toEqual([["step-1", 1], ["step-2", 0]]);
  });
});

describe("checkRun", () => {
  it("passes when each step happened once and the job is done", () => {
    const result = checkRun({ effects: [effect("step-1"), effect("step-2")], jobId: "j", stepIds: steps, jobState: "done" });
    expect(result.ok).toBe(true);
    expect(formatReport(result)).toBe("effects per step:\n  step-1: 1\n  step-2: 1\nPASS");
  });

  it("fails on a duplicate, a missing, or an unexpected effect", () => {
    const result = checkRun({
      effects: [effect("step-1"), effect("step-1"), effect("step-9")],
      jobId: "j",
      stepIds: steps,
      jobState: "done",
    });
    expect(result.ok).toBe(false);
    expect(result.problems).toEqual([
      "step-1: side effect happened 2 times, expected 1",
      "step-2: side effect happened 0 times, expected 1",
      "step-9: unexpected step",
    ]);
    expect(formatReport(result)).toMatch(/FAIL$/);
  });

  it("fails when the job is not done or missing", () => {
    const effects = [effect("step-1"), effect("step-2")];
    expect(checkRun({ effects, jobId: "j", stepIds: steps, jobState: "leased" }).problems).toEqual(["job j is leased, expected done"]);
    expect(checkRun({ effects, jobId: "j", stepIds: steps, jobState: undefined }).problems).toEqual(["job j is missing, expected done"]);
  });
});
