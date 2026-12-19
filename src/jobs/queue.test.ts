import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { tempDir } from "../test-helpers.js";
import { JOB_LEASE_MS, openJobQueue, recoverStaleWork, startupSweepInstant, submitJob } from "./queue.js";
import type { Job } from "./job.js";

const job: Job = { type: "echo-steps", repo: "demo", payload: {}, step_id: "job-1" };

describe("submitJob", () => {
  it("dedups a second submission with the same step_id", () => {
    const queue = openJobQueue();
    const first = submitJob(queue, job);
    const second = submitJob(queue, { ...job, payload: { other: true } });
    expect(first.deduped).toBe(false);
    expect(second.deduped).toBe(true);
    expect(second.item.id).toBe(first.item.id);
    expect(queue.size()).toBe(1);
  });

  it("persists to the JSONL log and replays on reopen", () => {
    const filePath = join(tempDir(), "queue.jsonl");
    const queue = openJobQueue({ filePath });
    submitJob(queue, job);
    queue.close?.();
    const reopened = openJobQueue({ filePath });
    expect(reopened.getLiveByIdempotencyKey("job-1")?.state).toBe("queued");
    reopened.close?.();
  });
});

describe("startupSweepInstant", () => {
  it("lies past every lease granted before now", () => {
    expect(startupSweepInstant(1000, 50)).toBe(1051);
    expect(startupSweepInstant(0)).toBe(JOB_LEASE_MS + 1);
  });
});

describe("recoverStaleWork", () => {
  it("returns a dead worker's lease to the queue immediately", () => {
    let now = 1_000_000;
    const queue = openJobQueue({ now: () => now });
    submitJob(queue, job);
    expect(queue.lease("dead-worker")).toBeDefined();
    now += 10; // far inside the lease window
    expect(queue.lease("new-worker")).toBeUndefined();

    const recovered = recoverStaleWork(queue, now);

    expect(recovered.map((item) => [item.idempotencyKey, item.state])).toEqual([["job-1", "queued"]]);
    expect(queue.lease("new-worker")?.item.idempotencyKey).toBe("job-1");
  });

  it("does nothing when no lease is held", () => {
    const queue = openJobQueue();
    submitJob(queue, job);
    expect(recoverStaleWork(queue, Date.now())).toEqual([]);
  });
});
