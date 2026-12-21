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
  /** When set, submit the job in this JSON file on startup (deduped if already queued). */
  readonly jobFile?: string;
  /** nightshift.yaml; a missing file means the defaults. */
  readonly configPath: string;
  /** The tirion binary tirion jobs run. */
  readonly tirionBin?: string;
  /** Submit tonight's sonar sweep for this repo (`all`: every repo in nightshift.yaml) on startup. */
  readonly sweep?: string;
  /** Write the morning report (and post it to Discord when configured) once the queue is drained. */
  readonly report?: boolean;
  /** Omega durable run store path (defaults to `<data>/durable-runs.json`). */
  readonly runStorePath?: string;
  /** Night run: keep working, sweeping and waiting for this many hours, then report and exit. */
  readonly runHours?: number;
}

const MAX_RUN_HOURS = 24;

function parseRunHours(raw: string): number {
  const hours = Number(raw);
  if (!Number.isFinite(hours) || hours <= 0 || hours > MAX_RUN_HOURS) {
    throw new Error(`--run-hours must be a number above 0 and at most ${MAX_RUN_HOURS}, got ${raw}`);
  }
  return hours;
}

export function parseWorkerArgs(argv: readonly string[]): WorkerArgs {
  const flags = parseFlags(argv, {
    values: ["data", "log", "step-ms", "poll-ms", "demo-job", "job", "config", "tirion-bin", "sweep", "run-store", "run-hours"],
    switches: ["exit-when-idle", "report"],
  });
  const dataDir = requireFlag(flags, "data");
  const demoJobId = flags.values.get("demo-job");
  const jobFile = flags.values.get("job");
  const tirionBin = flags.values.get("tirion-bin");
  const sweep = flags.values.get("sweep");
  const runStorePath = flags.values.get("run-store");
  const rawRunHours = flags.values.get("run-hours");
  const runHours = rawRunHours === undefined ? undefined : parseRunHours(rawRunHours);
  if (runHours !== undefined && flags.switches.has("exit-when-idle")) throw new Error("--run-hours and --exit-when-idle cannot be combined");
  return {
    dataDir,
    logPath: flags.values.get("log") ?? defaultEffectLogPath(dataDir),
    stepMs: nonNegativeInt(flags, "step-ms", 2000),
    pollMs: nonNegativeInt(flags, "poll-ms", 500),
    exitWhenIdle: flags.switches.has("exit-when-idle"),
    ...(demoJobId === undefined ? {} : { demoJobId }),
    ...(jobFile === undefined ? {} : { jobFile }),
    configPath: flags.values.get("config") ?? "nightshift.yaml",
    ...(tirionBin === undefined ? {} : { tirionBin }),
    ...(sweep === undefined ? {} : { sweep }),
    ...(flags.switches.has("report") ? { report: true } : {}),
    ...(runStorePath === undefined ? {} : { runStorePath }),
    ...(runHours === undefined ? {} : { runHours }),
  };
}
