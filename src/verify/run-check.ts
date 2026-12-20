import { parseFlags, requireFlag } from "../cli/flags.js";
import { ECHO_STEP_IDS, parseEffectLines, readEffectLog } from "../jobs/echo-steps.js";
import { openJobQueue } from "../jobs/queue.js";
import { defaultEffectLogPath, queuePath } from "../paths.js";
import { checkRun, formatReport } from "./exactly-once.js";
import { limitedJobProblems } from "./limited-job.js";

export interface RunCheckArgs {
  readonly dataDir: string;
  readonly logPath: string;
  readonly jobId: string;
  /** A job that must still be waiting on a usage limit (queued, no attempt used, not-before ahead). */
  readonly limitedJobId?: string;
}

export function parseRunCheckArgs(argv: readonly string[]): RunCheckArgs {
  const flags = parseFlags(argv, { values: ["data", "log", "job", "limited-job"] });
  const dataDir = requireFlag(flags, "data");
  const limitedJobId = flags.values.get("limited-job");
  return {
    dataDir,
    logPath: flags.values.get("log") ?? defaultEffectLogPath(dataDir),
    jobId: requireFlag(flags, "job"),
    ...(limitedJobId === undefined ? {} : { limitedJobId }),
  };
}

/**
 * Reads the effect log and the queue, and reports whether every echo step ran exactly once (and,
 * with `limitedJobId`, whether that job is still waiting on its usage limit).
 */
export function runCheck(args: RunCheckArgs, now: number = Date.now()): { readonly ok: boolean; readonly report: string } {
  const queue = openJobQueue({ filePath: queuePath(args.dataDir) });
  try {
    const echo = checkRun({
      effects: parseEffectLines(readEffectLog(args.logPath)),
      jobId: args.jobId,
      stepIds: ECHO_STEP_IDS,
      jobState: queue.getLiveByIdempotencyKey(args.jobId)?.state,
    });
    const limited =
      args.limitedJobId === undefined ? [] : limitedJobProblems(args.limitedJobId, queue.list().findLast((item) => item.idempotencyKey === args.limitedJobId), now);
    const result = { ...echo, ok: echo.ok && limited.length === 0, problems: [...echo.problems, ...limited] };
    return { ok: result.ok, report: formatReport(result) };
  } finally {
    queue.close?.();
  }
}
