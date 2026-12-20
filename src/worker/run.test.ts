import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCheck } from "../verify/run-check.js";
import { limitedJobProblems } from "../verify/limited-job.js";
import { FAKE_TIRION, tempDir } from "../test-helpers.js";
import { parseWorkerArgs } from "./args.js";
import { runWorker } from "./run.js";

afterEach(() => void vi.unstubAllEnvs());

describe("runWorker", () => {
  it("runs the demo job once, and a resubmission is deduped", async () => {
    const dataDir = tempDir();
    const args = parseWorkerArgs(["--data", dataDir, "--step-ms", "0", "--demo-job", "demo-1", "--exit-when-idle"]);
    const messages: string[] = [];
    const log = (m: string) => void messages.push(m);

    const first = await runWorker(args, log);
    const second = await runWorker(args, log);

    expect(first).toEqual([{ kind: "done", jobId: "demo-1", compensated: [], replayed: 0 }]);
    expect(second).toEqual([]);
    expect(messages).toContain("queued at start: 1 job(s) queued (1 total in queue)");
    expect(messages).toContain("demo job demo-1 already submitted (deduped)");
    expect(runCheck({ dataDir, logPath: args.logPath, jobId: "demo-1" }).ok).toBe(true);
  });

  it("supports --run-store to write into an external Omega run store", async () => {
    const dataDir = tempDir();
    const omegaDir = tempDir();
    const runStore = join(omegaDir, "runs.json");
    const args = parseWorkerArgs(["--data", dataDir, "--run-store", runStore, "--step-ms", "0", "--demo-job", "demo-ext", "--exit-when-idle"]);
    const outcomes = await runWorker(args, () => undefined);
    expect(outcomes).toEqual([{ kind: "done", jobId: "demo-ext", compensated: [], replayed: 0 }]);
    const { FileDurableRunStore } = await import("@future-agi/omega-core");
    const runs = await new FileDurableRunStore(runStore).list();
    expect(runs).toHaveLength(1);
    expect(runs[0]?.status).toBe("succeeded");
  });

  it("submits a job file; a limited tirion job waits in the queue and the check passes", async () => {
    vi.stubEnv("FAKE_TIRION_MODE", "limited");
    const dataDir = tempDir();
    const jobFile = join(dataDir, "job.json");
    const job = { type: "tirion", repo: "demo", step_id: "lim-1", payload: { agent: "fixer", worktree: dataDir, prompt_file: jobFile } };
    writeFileSync(jobFile, JSON.stringify(job));
    const args = parseWorkerArgs([
      "--data", dataDir, "--step-ms", "0", "--demo-job", "demo-1", "--job", jobFile, "--exit-when-idle",
      "--tirion-bin", FAKE_TIRION, "--config", join(dataDir, "none.yaml"),
    ]);
    const messages: string[] = [];
    const outcomes = await runWorker(args, (m) => void messages.push(m));
    expect(outcomes.map((o) => o.kind)).toEqual(["done", "limited"]);
    expect(messages).toContain("job lim-1 (tirion) submitted");
    expect(runCheck({ dataDir, logPath: args.logPath, jobId: "demo-1", limitedJobId: "lim-1" }).ok).toBe(true);

    // an hour later the job is due again, so it no longer counts as waiting
    const { report } = runCheck({ dataDir, logPath: args.logPath, jobId: "demo-1", limitedJobId: "lim-1" }, Date.now() + 3_600_000);
    expect(report).toContain("limited job lim-1 has no not-before time ahead");
  });

  it("limitedJobProblems names each problem", () => {
    expect(limitedJobProblems("j", undefined, 0)).toEqual(["limited job j is missing"]);
    const failed = { state: "failed", attempts: 1, lastError: "boom" } as never;
    expect(limitedJobProblems("j", failed, 0)).toEqual([
      "limited job j is failed, expected queued",
      "limited job j used 1 attempt(s), expected 0",
      "limited job j has no not-before time ahead",
      "limited job j was not sent back on a limit",
    ]);
  });

  it("check fails for a job that never ran", () => {
    const dataDir = tempDir();
    const { ok, report } = runCheck({ dataDir, logPath: `${dataDir}/effects.jsonl`, jobId: "nope" });
    expect(ok).toBe(false);
    expect(report).toContain("job nope is missing, expected done");
  });
});
