import { describe, expect, it } from "vitest";
import type { WorkQueueItem } from "@future-agi/omega-core";
import { assertJob, jobFromItem, toEnqueueInput, type Job } from "./job.js";

const job: Job = { type: "echo-steps", repo: "acme/shop", payload: { n: 1 }, step_id: "job-1" };

const itemWith = (payload: WorkQueueItem["payload"]): WorkQueueItem =>
  ({ id: "work-1", idempotencyKey: "job-1", kind: "echo-steps", payload }) as WorkQueueItem;

describe("toEnqueueInput", () => {
  it("uses step_id as the idempotency key and type as the kind", () => {
    expect(toEnqueueInput(job)).toEqual({
      idempotencyKey: "job-1",
      kind: "echo-steps",
      payload: { repo: "acme/shop", payload: { n: 1 }, step_id: "job-1" },
    });
  });

  it("rejects a blank field", () => {
    expect(() => toEnqueueInput({ ...job, step_id: " " })).toThrow("job.step_id");
    expect(() => assertJob({ ...job, repo: "" })).toThrow("job.repo");
  });

  it("rejects a non-object payload", () => {
    expect(() => assertJob({ ...job, payload: [] as unknown as Job["payload"] })).toThrow("job.payload");
  });
});

describe("jobFromItem", () => {
  it("round-trips a submitted job", () => {
    expect(jobFromItem(itemWith(toEnqueueInput(job).payload))).toEqual(job);
  });

  it("throws on an item that does not hold a job", () => {
    expect(() => jobFromItem(itemWith({ repo: "x" }))).toThrow("work item work-1 does not hold a job");
    expect(() => jobFromItem(itemWith({ repo: "x", step_id: "s", payload: null }))).toThrow("does not hold a job");
  });
});
