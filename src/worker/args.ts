import { nonNegativeInt, parseFlags, requireFlag } from "../cli/flags.js";
import { defaultEffectLogPath } from "../paths.js";

export interface WorkerArgs {
  readonly dataDir: string;
  readonly logPath: string;
  readonly stepMs: number;
  readonly pollMs: number;
  readonly exitWhenIdle: boolean;
  /** When set, submit the echo-steps demo job with this step_id on startup (deduped if already queued). */
  readonly demoJobId?: string;
}

export function parseWorkerArgs(argv: readonly string[]): WorkerArgs {
  const flags = parseFlags(argv, {
    values: ["data", "log", "step-ms", "poll-ms", "demo-job"],
    switches: ["exit-when-idle"],
  });
  const dataDir = requireFlag(flags, "data");
  const demoJobId = flags.values.get("demo-job");
  return {
    dataDir,
    logPath: flags.values.get("log") ?? defaultEffectLogPath(dataDir),
    stepMs: nonNegativeInt(flags, "step-ms", 2000),
    pollMs: nonNegativeInt(flags, "poll-ms", 500),
    exitWhenIdle: flags.switches.has("exit-when-idle"),
    ...(demoJobId === undefined ? {} : { demoJobId }),
  };
}
