import { describe, expect, it } from "vitest";
import { runCheck } from "../verify/run-check.js";
import { tempDir } from "../test-helpers.js";
import { parseWorkerArgs } from "./args.js";
import { runWorker } from "./run.js";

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
    expect(messages).toContain("demo job demo-1 already submitted (deduped)");
    expect(runCheck({ dataDir, logPath: args.logPath, jobId: "demo-1" }).ok).toBe(true);
  });

  it("check fails for a job that never ran", () => {
    const dataDir = tempDir();
    const { ok, report } = runCheck({ dataDir, logPath: `${dataDir}/effects.jsonl`, jobId: "nope" });
    expect(ok).toBe(false);
    expect(report).toContain("job nope is missing, expected done");
  });
});
