import { describe, expect, it, vi } from "vitest";
import { InMemoryOmegaDurableTaskJournalStore, runOmegaDurableTaskEpoch } from "@future-agi/omega-core";
import { waitFor } from "../test-helpers.js";
import { interruptedSteps, runSaga, toOmegaSteps, type SagaStep } from "./saga.js";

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
