import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { FileDurableRunStore } from "@future-agi/omega-core";
import { tempDir } from "../test-helpers.js";
import { WORKER_AGENT, durableRunsPath, recoverOrphanedRuns, runDurably } from "./durable.js";

describe("runDurably", () => {
  it("runs the work as one Omega durable run and records its summary", async () => {
    const dataDir = tempDir();
    const messages: string[] = [];
    const { result, runs } = await runDurably({
      dataDir,
      work: async () => [1, 2],
      summarize: (r) => `drained ${r.length}`,
      metadata: { night: "2026-12-19" },
      log: (m) => void messages.push(m),
    });
    expect(result).toEqual([1, 2]);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ status: "succeeded", agent: { id: WORKER_AGENT.id } });
    expect(runs[0]?.metadata).toMatchObject({ night: "2026-12-19" });
    expect(messages).toEqual([`durable run ${runs[0]?.id} queued`, `durable run ${runs[0]?.id} succeeded`]);
    expect(readFileSync(join(dataDir, "omega-trace.jsonl"), "utf8")).toContain("run.");
  });

  it("continues the run a killed worker left running instead of starting another", async () => {
    const dataDir = tempDir();
    const store = new FileDurableRunStore(durableRunsPath(dataDir));
    const orphan = await store.create({ agent: WORKER_AGENT, input: { input: "drain" }, status: "queued" });
    await store.claim(orphan.id, { status: "running", startedAt: new Date().toISOString() }, "queued");

    const messages: string[] = [];
    const { runs } = await runDurably({ dataDir, work: async () => "ok", summarize: String, log: (m) => void messages.push(m) });
    expect(messages[0]).toBe(`recovered stale durable run ${orphan.id}`);
    expect(runs.map((r) => [r.id, r.status])).toEqual([[orphan.id, "succeeded"]]);
    expect(await recoverOrphanedRuns(new FileDurableRunStore(durableRunsPath(dataDir)))).toEqual([]);
  });

  it("fails when the work fails", async () => {
    const dataDir = tempDir();
    await expect(
      runDurably({ dataDir, work: () => Promise.reject(new Error("queue broke")), summarize: String }),
    ).rejects.toThrow(/durable run .* failed: .*queue broke/);
  });

  it("writes runs and trace events to an external runStorePath when given, matching omega.agent.json", async () => {
    const dataDir = tempDir();
    const omegaDir = tempDir();
    const runStorePath = join(omegaDir, "runs.json");
    const agentSpec = JSON.parse(readFileSync(fileURLToPath(new URL("../../omega.agent.json", import.meta.url)), "utf8")) as { id: string };
    expect(agentSpec.id).toBe(WORKER_AGENT.id);

    const { runs } = await runDurably({ dataDir, runStorePath, work: async () => "ok", summarize: String });
    expect(runs).toHaveLength(1);
    expect(await new FileDurableRunStore(runStorePath).list()).toHaveLength(1);
    expect(readFileSync(join(omegaDir, "omega-trace.jsonl"), "utf8")).toContain("run.");
    expect(readFileSync(join(dataDir, "omega-trace.jsonl"), "utf8")).toContain("run.");
  });
});
