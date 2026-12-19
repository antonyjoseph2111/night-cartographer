import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { noSleep, tempDir } from "../test-helpers.js";
import {
  ECHO_STEP_IDS,
  demoJob,
  echoSteps,
  formatEffectLine,
  parseEffectLines,
  readEffectLog,
  sleep,
  withoutEffectsOf,
} from "./echo-steps.js";

const a = { jobId: "j", stepId: "step-1", idempotencyKey: "k1" };
const b = { jobId: "j", stepId: "step-2", idempotencyKey: "k2" };

describe("effect lines", () => {
  it("round-trip through format and parse, skipping blank lines", () => {
    expect(parseEffectLines(`${formatEffectLine(a)}\n${formatEffectLine(b)}`)).toEqual([a, b]);
    expect(parseEffectLines("")).toEqual([]);
  });

  it("withoutEffectsOf drops only the given key", () => {
    const content = formatEffectLine(a) + formatEffectLine(b) + formatEffectLine(a);
    expect(withoutEffectsOf(content, "k1")).toBe(formatEffectLine(b));
  });
});

describe("demoJob", () => {
  it("is an echo-steps job keyed by its id", () => {
    expect(demoJob("demo-1")).toEqual({ type: "echo-steps", repo: "demo", payload: { steps: 5 }, step_id: "demo-1" });
  });
});

describe("echoSteps", () => {
  it("defines five steps that each wait, then write one line", async () => {
    const logPath = join(tempDir(), "effects.jsonl");
    const waits: number[] = [];
    const messages: string[] = [];
    const steps = echoSteps(demoJob("j"), {
      logPath,
      stepMs: 2000,
      sleep: async (ms) => void waits.push(ms),
      log: (m) => void messages.push(m),
    });
    expect(steps.map((s) => s.stepId)).toEqual(ECHO_STEP_IDS);
    for (const step of steps) await step.run({ stepId: step.stepId, idempotencyKey: `key-${step.stepId}` });
    expect(waits).toEqual([2000, 2000, 2000, 2000, 2000]);
    expect(parseEffectLines(readEffectLog(logPath)).map((e) => e.stepId)).toEqual(ECHO_STEP_IDS);
    expect(messages).toContain("j step-3 done");
  });

  it("compensate removes a partial effect of the interrupted attempt only", async () => {
    const logPath = join(tempDir(), "effects.jsonl");
    writeFileSync(logPath, formatEffectLine(a) + formatEffectLine(b));
    const [, step2] = echoSteps(demoJob("j"), { logPath, stepMs: 0, sleep: noSleep });
    await step2?.compensate({ stepId: "step-2", idempotencyKey: "k2" });
    expect(parseEffectLines(readEffectLog(logPath))).toEqual([a]);
  });

  it("compensate is a no-op when nothing was written", async () => {
    const logPath = join(tempDir(), "missing.jsonl");
    const [step1] = echoSteps(demoJob("j"), { logPath, stepMs: 0 });
    await step1?.compensate({ stepId: "step-1", idempotencyKey: "k1" });
    expect(readEffectLog(logPath)).toBe("");
  });

  it("uses the real sleep by default", async () => {
    const started = Date.now();
    await sleep(20);
    expect(Date.now() - started).toBeGreaterThanOrEqual(15);
  });
});
