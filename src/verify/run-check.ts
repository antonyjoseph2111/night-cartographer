import { parseFlags, requireFlag } from "../cli/flags.js";
import { ECHO_STEP_IDS, parseEffectLines, readEffectLog } from "../jobs/echo-steps.js";
import { openJobQueue } from "../jobs/queue.js";
import { defaultEffectLogPath, queuePath } from "../paths.js";
import { checkRun, formatReport } from "./exactly-once.js";

export interface RunCheckArgs {
  readonly dataDir: string;
  readonly logPath: string;
  readonly jobId: string;
}

export function parseRunCheckArgs(argv: readonly string[]): RunCheckArgs {
  const flags = parseFlags(argv, { values: ["data", "log", "job"] });
  const dataDir = requireFlag(flags, "data");
  return { dataDir, logPath: flags.values.get("log") ?? defaultEffectLogPath(dataDir), jobId: requireFlag(flags, "job") };
}

/** Reads the effect log and the queue, and reports whether every echo step ran exactly once. */
export function runCheck(args: RunCheckArgs): { readonly ok: boolean; readonly report: string } {
  const queue = openJobQueue({ filePath: queuePath(args.dataDir) });
  try {
    const result = checkRun({
      effects: parseEffectLines(readEffectLog(args.logPath)),
      jobId: args.jobId,
      stepIds: ECHO_STEP_IDS,
      jobState: queue.getLiveByIdempotencyKey(args.jobId)?.state,
    });
    return { ok: result.ok, report: formatReport(result) };
  } finally {
    queue.close?.();
  }
}
