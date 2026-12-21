import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { FileOmegaDurableTaskJournalStore, InMemoryOmegaDurableTaskJournalStore, runOmegaDurableTaskEpoch } from "@future-agi/omega-core";
import { tempDir, waitFor } from "../test-helpers.js";
import { StepParked, interruptedSteps, runSaga, toOmegaSteps, type SagaStep } from "./saga.js";

function recordingSteps(ids: readonly string[]) {
  const runs: string[] = [];
  const compensations: { stepId: string; idempotencyKey: string }[] = [];
  const steps: SagaStep[] = ids.map((stepId) => ({
    stepId,
    run: ({ idempotencyKey }) => {
      runs.push(stepId);
      return { stepId, idempotencyKey };
    },
    compensate: (context) => {
      compensations.push(context);
    },
  }));
  return { steps, runs, compensations };
}

const ids = ["a", "b", "c"];
const task = { taskId: "task-1", epochId: "epoch-1" };

describe("runSaga with a parked step", () => {
  it("rethrows the park, leaves the step started, then re-runs only that step, with nothing reported as undone", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const { steps, runs, compensations } = recordingSteps(ids);
    let parkNext = true;
    const parking: SagaStep = {
      ...(steps[1] as SagaStep),
      run: (context) => {
        if (parkNext) {
          parkNext = false;
          throw new StepParked("limited", 1234, "reset time reported");
        }
        return (steps[1] as SagaStep).run(context);
      },
    };
    const sagaSteps = [steps[0] as SagaStep, parking, steps[2] as SagaStep];

    const parked = await runSaga({ ...task, steps: sagaSteps, journal }).catch((e: unknown) => e);
    expect(parked).toBeInstanceOf(StepParked);
    expect(parked).toMatchObject({ message: "limited", resumeAt: 1234, resumeNote: "reset time reported" });
    expect(runs).toEqual(["a"]);

    const { receipt, compensated } = await runSaga({ ...task, steps: sagaSteps, journal });
    expect(receipt.status).toBe("succeeded");
    expect(receipt.counts.replayed).toBe(1);
    expect(compensated).toEqual([]);
    // the step is still cleaned up before it runs again, and told that it only waited
    expect(compensations).toEqual([expect.objectContaining({ stepId: "b", afterWait: true })]);
    expect(runs).toEqual(["a", "b", "c"]);
  });

  /** Runs the saga over a journal file, as a new process would; step `b` does what `b` says. */
  function process(journalFile: string, b: "parks" | "is cut off" | "finishes") {
    const { steps, compensations } = recordingSteps(ids);
    let reached = false;
    const middle: SagaStep = {
      ...(steps[1] as SagaStep),
      run: (context) => {
        reached = true;
        if (b === "parks") throw new StepParked("waiting", 1);
        return b === "is cut off" ? new Promise<never>(() => {}) : (steps[1] as SagaStep).run(context);
      },
    };
    const done = runSaga({ ...task, steps: [steps[0] as SagaStep, middle, steps[2] as SagaStep], journal: new FileOmegaDurableTaskJournalStore(journalFile) });
    return { done, compensations, reached: () => reached };
  }

  async function cutOff(journalFile: string): Promise<void> {
    const run = process(journalFile, "is cut off");
    void run.done;
    await waitFor(run.reached);
  }

  const journalFile = () => join(tempDir(), "journal.jsonl");
  const park = (file: string) => expect(process(file, "parks").done).rejects.toThrow("waiting");

  it("remembers a wait across restarts, however often the step waits", async () => {
    const file = journalFile();
    await park(file);
    await park(file);
    expect((await process(file, "finishes").done).compensated).toEqual([]);
  });

  it("still reports a step cut off while it ran again after a wait", async () => {
    const file = journalFile();
    await park(file);
    await cutOff(file);
    const run = process(file, "finishes");
    expect((await run.done).compensated).toEqual(["b"]);
    expect(run.compensations[0]?.afterWait).toBeUndefined();
  });

  it("still reports an interruption that was followed by a wait", async () => {
    const file = journalFile();
    await cutOff(file);
    await park(file);
    await park(file);
    expect((await process(file, "finishes").done).compensated).toEqual(["b"]);
  });

  it("StepParked has a default note", () => {
    expect(new StepParked("m", 1)).toMatchObject({ name: "StepParked", resumeNote: "step asked to wait" });
  });

  it("toOmegaSteps without onPark treats a park as an ordinary failure", async () => {
    const step: SagaStep = { stepId: "p", run: () => Promise.reject(new StepParked("x", 1)), compensate: () => undefined };
    const [omega] = toOmegaSteps([step]);
    await expect(omega?.handler?.({ stepId: "p", idempotencyKey: "k" } as never)).rejects.toThrow("x");
  });
});

describe("runSaga", () => {
  it("runs every step once and journals it", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const { steps, runs } = recordingSteps(ids);
    const { receipt, compensated } = await runSaga({ ...task, steps, journal });
    expect(receipt.status).toBe("succeeded");
    expect(runs).toEqual(ids);
    expect(compensated).toEqual([]);
    expect((await journal.list({ status: "succeeded" })).map((r) => r.stepId)).toEqual(ids);
  });

  it("replays succeeded steps instead of running them again", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    await runSaga({ ...task, steps: recordingSteps(ids).steps, journal });
    const again = recordingSteps(ids);
    const { receipt } = await runSaga({ ...task, steps: again.steps, journal });
    expect(again.runs).toEqual([]);
    expect(receipt.counts.replayed).toBe(3);
  });

  it("compensates a step left started by a dead driver, then runs it again", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const crashed = recordingSteps(ids).steps.map((step) =>
      step.stepId === "b" ? { ...step, run: () => new Promise<never>(() => {}) } : step,
    );
    void runOmegaDurableTaskEpoch({ ...task, steps: toOmegaSteps(crashed), journal });
    await waitFor(async () => (await journal.get(await keyOf(journal, "b")))?.status === "started");
    await new Promise((resolve) => setTimeout(resolve, 5));

    const resumed = recordingSteps(ids);
    const { receipt, compensated } = await runSaga({ ...task, steps: resumed.steps, journal });

    expect(compensated).toEqual(["b"]);
    expect(resumed.compensations).toEqual([{ stepId: "b", idempotencyKey: await keyOf(journal, "b") }]);
    expect(resumed.runs).toEqual(["b", "c"]);
    expect(receipt.status).toBe("succeeded");
    expect(receipt.steps.map((s) => [s.stepId, s.replayed])).toEqual([["a", true], ["b", false], ["c", false]]);
  });

  it("reports a failed step and stops", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const { steps, runs } = recordingSteps(ids);
    const failing = steps.map((s) => (s.stepId === "b" ? { ...s, run: () => Promise.reject(new Error("boom")) } : s));
    const { receipt } = await runSaga({ ...task, steps: failing, journal });
    expect(receipt.status).toBe("failed");
    expect(receipt.steps.find((s) => s.stepId === "b")?.error).toContain("boom");
    expect(runs).toEqual(["a"]);
  });

  it("refuses a journal naming a step the saga does not define", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const hanging = [{ stepId: "ghost", run: () => new Promise<never>(() => {}), compensate: vi.fn() }];
    void runOmegaDurableTaskEpoch({ ...task, steps: toOmegaSteps(hanging), journal });
    await waitFor(async () => (await journal.list({ stepId: "ghost" })).length > 0);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await expect(runSaga({ ...task, steps: recordingSteps(ids).steps, journal })).rejects.toThrow("step ghost");
  });
});

async function keyOf(journal: InMemoryOmegaDurableTaskJournalStore, stepId: string): Promise<string> {
  const [record] = await journal.list({ stepId });
  return record?.idempotencyKey ?? "missing";
}

describe("interruptedSteps", () => {
  it("lists only the unsafe started steps, with their keys", () => {
    const plan = {
      unsafeStartedStepIds: ["b"],
      steps: [
        { stepId: "a", idempotencyKey: "k-a" },
        { stepId: "b", idempotencyKey: "k-b" },
      ],
    } as unknown as Parameters<typeof interruptedSteps>[0];
    expect(interruptedSteps(plan)).toEqual([{ stepId: "b", idempotencyKey: "k-b" }]);
  });
});
