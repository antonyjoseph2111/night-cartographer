import { describe, expect, it } from "vitest";
import { parseRunCheckArgs } from "../verify/run-check.js";
import { parseWorkerArgs } from "../worker/args.js";
import { nonNegativeInt, parseFlags, requireFlag } from "./flags.js";

describe("parseFlags", () => {
  const spec = { values: ["data"], switches: ["fast"] };

  it("reads values and switches", () => {
    const flags = parseFlags(["--data", "d", "--fast"], spec);
    expect(flags.values.get("data")).toBe("d");
    expect(flags.switches.has("fast")).toBe(true);
  });

  it("rejects stray arguments, unknown flags and missing values", () => {
    expect(() => parseFlags(["x"], spec)).toThrow("unexpected argument: x");
    expect(() => parseFlags(["--nope", "1"], spec)).toThrow("unknown flag: --nope");
    expect(() => parseFlags(["--data"], spec)).toThrow("--data needs a value");
    expect(() => parseFlags(["--data", "--fast"], spec)).toThrow("--data needs a value");
  });

  it("requireFlag and nonNegativeInt validate", () => {
    const flags = parseFlags(["--data", "-3"], spec);
    expect(() => requireFlag(parseFlags([], spec), "data")).toThrow("--data is required");
    expect(() => nonNegativeInt(flags, "data", 0)).toThrow("non-negative integer");
    expect(nonNegativeInt(parseFlags([], spec), "data", 7)).toBe(7);
  });
});

describe("parseWorkerArgs", () => {
  it("applies defaults", () => {
    expect(parseWorkerArgs(["--data", "d"])).toEqual({
      dataDir: "d",
      logPath: "d/effects.jsonl",
      stepMs: 2000,
      pollMs: 500,
      exitWhenIdle: false,
      configPath: "nightshift.yaml",
    });
  });

  it("reads every flag", () => {
    const argv = [
      "--data", "d", "--log", "l", "--step-ms", "0", "--poll-ms", "5", "--demo-job", "j", "--exit-when-idle",
      "--job", "job.json", "--config", "c.yaml", "--tirion-bin", "/bin/t", "--sweep", "all",
    ];
    expect(parseWorkerArgs(argv)).toEqual({
      dataDir: "d", logPath: "l", stepMs: 0, pollMs: 5, exitWhenIdle: true, demoJobId: "j",
      jobFile: "job.json", configPath: "c.yaml", tirionBin: "/bin/t", sweep: "all",
    });
  });
});

describe("--run-hours", () => {
  it("takes a number of hours up to a day", () => {
    expect(parseWorkerArgs(["--data", "d", "--run-hours", "7"]).runHours).toBe(7);
    expect(parseWorkerArgs(["--data", "d", "--run-hours", "0.5"]).runHours).toBe(0.5);
    for (const bad of ["0", "-1", "x", "25"]) expect(() => parseWorkerArgs(["--data", "d", "--run-hours", bad])).toThrow("--run-hours must be");
  });

  it("does not combine with --exit-when-idle", () => {
    expect(() => parseWorkerArgs(["--data", "d", "--run-hours", "7", "--exit-when-idle"])).toThrow("cannot be combined");
  });
});

describe("parseRunCheckArgs", () => {
  it("needs --data and --job", () => {
    expect(parseRunCheckArgs(["--data", "d", "--job", "j"])).toEqual({ dataDir: "d", logPath: "d/effects.jsonl", jobId: "j" });
    expect(parseRunCheckArgs(["--data", "d", "--job", "j", "--limited-job", "t"])).toMatchObject({ limitedJobId: "t" });
    expect(() => parseRunCheckArgs(["--data", "d"])).toThrow("--job is required");
  });
});
