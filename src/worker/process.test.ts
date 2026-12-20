import { describe, expect, it } from "vitest";
import { InMemoryOmegaDurableTaskJournalStore } from "@future-agi/omega-core";
import { openJobQueue, submitJob } from "../jobs/queue.js";
import { noSleep } from "../test-helpers.js";
import { StepParked } from "../saga/saga.js";
import {
  DEFAULT_MAX_LIMIT_WAIT_MS,
  LIMITED_REASON_PREFIX,
  describeOutcome,
  drainQueue,
  limitWait,
  limitedSince,
  processNextJob,
  type JobHandler,
  type ProcessDeps,
} from "./process.js";

const okHandler: JobHandler = () => [{ stepId: "only", run: () => "ok", compensate: () => undefined }];
const failingHandler: JobHandler = () => [
  { stepId: "only", run: () => Promise.reject(new Error("step broke")), compensate: () => undefined },
];

function setup(handlers: ProcessDeps["handlers"] = { ok: okHandler, failing: failingHandler }) {
  const queue = openJobQueue();
  const messages: string[] = [];
  const deps: ProcessDeps = {
    queue,
    journal: new InMemoryOmegaDurableTaskJournalStore(),
    handlers,
    workerId: "w",
    log: (m) => void messages.push(m),
  };
  return { queue, deps, messages };
}

const job = (type: string, id = "job-1") => ({ type, repo: "demo", payload: {}, step_id: id });

describe("processNextJob", () => {
  it("is idle on an empty queue", async () => {
    expect(await processNextJob(setup().deps)).toEqual({ kind: "idle" });
  });

  it("runs the job's saga and completes the lease", async () => {
    const { queue, deps } = setup();
    submitJob(queue, job("ok"));
    expect(await processNextJob(deps)).toEqual({ kind: "done", jobId: "job-1", compensated: [], replayed: 0 });
    const item = queue.getLiveByIdempotencyKey("job-1");
    expect(item?.state).toBe("done");
    expect(item?.result).toEqual({ steps: 1, replayed: 0, compensated: [] });
  });

  it("fails the job permanently when a step fails", async () => {
    const { queue, deps } = setup();
    const { item } = submitJob(queue, job("failing"));
    const outcome = await processNextJob(deps);
    expect(outcome.kind).toBe("failed");
    expect(outcome.kind === "failed" && outcome.error).toContain("step broke");
    expect(queue.get(item.id)?.state).toBe("failed");
  });

  it("fails a job with no handler", async () => {
    const { queue, deps } = setup();
    submitJob(queue, job("unknown"));
    expect(await processNextJob(deps)).toEqual({ kind: "failed", jobId: "job-1", error: "no handler for job type unknown" });
  });

  it("fails an item that does not hold a job", async () => {
    const { queue, deps } = setup();
    queue.enqueue({ idempotencyKey: "bad", kind: "ok", payload: {} });
    const outcome = await processNextJob(deps);
    expect(outcome).toEqual({ kind: "failed", jobId: "bad", error: expect.stringContaining("does not hold a job") });
  });

  it("reports a non-Error throw", async () => {
    const { queue, deps } = setup({
      ok: () => {
        throw "plain string";
      },
    });
    submitJob(queue, job("ok"));
    expect(await processNextJob(deps)).toEqual({ kind: "failed", jobId: "job-1", error: "plain string" });
  });
});

describe("processNextJob heartbeat", () => {
  function slowJobSetup(tickDuringJob: boolean) {
    let now = 1_000;
    let tick: (() => void) | undefined;
    const queue = openJobQueue({ now: () => now, leaseVisibilityMs: 100 });
    const slow: JobHandler = () => [
      {
        stepId: "slow",
        run: () => {
          for (let i = 0; i < 4; i++) {
            now += 80; // 320 ms in total: three times the lease window
            if (tickDuringJob) tick?.();
          }
          return "ok";
        },
        compensate: () => undefined,
      },
    ];
    const deps: ProcessDeps = {
      queue,
      journal: new InMemoryOmegaDurableTaskJournalStore(),
      handlers: { slow },
      workerId: "w",
      heartbeatMs: 30,
      timers: { setInterval: (cb) => void (tick = cb), clearInterval: () => undefined },
    };
    submitJob(queue, job("slow"));
    return { queue, deps };
  }

  it("keeps the lease of a job longer than the lease window", async () => {
    const { queue, deps } = slowJobSetup(true);
    expect((await processNextJob(deps)).kind).toBe("done");
    expect(queue.getLiveByIdempotencyKey("job-1")?.state).toBe("done");
  });

  it("reports a lost lease instead of throwing when nothing renewed it", async () => {
    const { deps } = slowJobSetup(false);
    const outcome = await processNextJob(deps);
    expect(outcome.kind).toBe("failed");
    expect(outcome.kind === "failed" && outcome.error).toContain("lease lost");
  });
});

describe("drainQueue", () => {
  it("processes every job, then returns when idle", async () => {
    const { queue, deps, messages } = setup();
    submitJob(queue, job("ok", "a"));
    submitJob(queue, job("failing", "b"));
    const outcomes = await drainQueue(deps, { exitWhenIdle: true, pollMs: 0, sleep: noSleep });
    expect(outcomes.map((o) => o.kind)).toEqual(["done", "failed"]);
    expect(messages).toContain("job a done (replayed 0, compensated [])");
  });

  it("polls while idle when not told to exit", async () => {
    const { queue, deps } = setup();
    let polls = 0;
    const sleep = async () => {
      polls++;
      if (polls === 1) submitJob(queue, job("ok"));
      if (polls === 2) throw new Error("stop");
    };
    await expect(drainQueue(deps, { exitWhenIdle: false, pollMs: 1, sleep })).rejects.toThrow("stop");
    expect(queue.getLiveByIdempotencyKey("job-1")?.state).toBe("done");
  });
});

describe("limited jobs", () => {
  const parkingHandler: JobHandler = () => [
    { stepId: "only", run: () => Promise.reject(new StepParked("only: usage limit", 5_000, "reset time reported")), compensate: () => undefined },
  ];

  it("defers the job without using an attempt and reports one limited outcome", async () => {
    let clock = 1_000;
    const queue = openJobQueue({ now: () => clock });
    const messages: string[] = [];
    const deps: ProcessDeps = {
      queue,
      journal: new InMemoryOmegaDurableTaskJournalStore(),
      handlers: { park: parkingHandler },
      workerId: "w",
      now: () => clock,
      log: (m) => void messages.push(m),
    };
    const { item } = submitJob(queue, job("park"));
    const outcomes = await drainQueue(deps, { exitWhenIdle: true, pollMs: 0, sleep: noSleep });
    expect(outcomes).toEqual([{ kind: "limited", jobId: "job-1", reason: "only: usage limit", until: 5_000, why: "reset time reported" }]);
    expect(queue.get(item.id)).toMatchObject({ state: "queued", attempts: 0, notBefore: 5_000, lastError: `${LIMITED_REASON_PREFIX}only: usage limit` });
    expect(messages.at(-1)).toBe("job job-1 limited (only: usage limit); waiting until 1970-01-01T00:00:05.000Z (reset time reported)");
    expect(limitedSince(queue.listEvents(), item.id)).toBe(1_000);

    clock = 5_000;
    expect((await processNextJob(deps)).kind).toBe("limited");
    expect(limitedSince(queue.listEvents(), item.id)).toBe(1_000);
  });

  it("reports a lost lease when the defer is refused", async () => {
    const { queue, deps } = setup({ park: parkingHandler });
    submitJob(queue, job("park"));
    const refusing = { ...deps, queue: Object.assign(Object.create(queue) as typeof queue, { defer: () => { throw new Error("stale lease"); } }) };
    expect(await processNextJob(refusing)).toMatchObject({ kind: "failed", error: "only: usage limit; lease lost: stale lease" });
  });

  it("limitedSince ignores other items and other reschedules", () => {
    const event = (itemId: string, type: string, at: number, error?: string) => ({ itemId, type, at, error }) as never;
    expect(limitedSince([event("x", "rescheduled", 1, "limited: a"), event("i", "rescheduled", 2, "budget"), event("i", "failed", 3, "limited: b")], "i")).toBeUndefined();
    expect(limitedSince([event("i", "rescheduled", 9, "limited: a"), event("i", "rescheduled", 4, "limited: b")], "i")).toBe(4);
  });

  it("limitWait caps the wait at the end of the max limit wait while it is ahead", () => {
    const parked = new StepParked("m", 10_000, "note");
    expect(limitWait(parked, 0, undefined, 3_000)).toEqual({ until: 3_000, why: "max limit wait ends then; runs on the fallback model" });
    expect(limitWait(parked, 0, undefined, 20_000)).toEqual({ until: 10_000, why: "note" });
    // past the max wait (already on the fallback): wait for the reset itself
    expect(limitWait(parked, 5_000, 0, 3_000)).toEqual({ until: 10_000, why: "note" });
    expect(limitWait(new StepParked("m", 1), 5, undefined, DEFAULT_MAX_LIMIT_WAIT_MS).until).toBe(5);
    expect(limitWait(parked, 0, undefined, 3_000, { hasRoom: () => false, used: () => 10, max: 10 })).toEqual({
      until: 10_000,
      why: "fallback budget used up (10/10), waiting for the Claude limit to reset",
    });
  });
});

describe("describeOutcome", () => {
  it("describes each outcome", () => {
    expect(describeOutcome({ kind: "idle" })).toBe("idle");
    expect(describeOutcome({ kind: "failed", jobId: "j", error: "e" })).toBe("job j failed: e");
    expect(describeOutcome({ kind: "done", jobId: "j", compensated: ["s"], replayed: 2 })).toBe(
      "job j done (replayed 2, compensated [s])",
    );
  });
});
