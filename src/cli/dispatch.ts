import { parsePreflightArgs, runPreflight, type PreflightArgs, type PreflightResult } from "../preflight/preflight.js";
import { parseReportArgs, runReport, type ReportArgs } from "../report/cli.js";
import type { GeneratedReport } from "../report/generate.js";
import { parseSmokeArgs, runSmoke, type SmokeArgs } from "../tirion/smoke.js";
import { parseRunCheckArgs, runCheck, type RunCheckArgs } from "../verify/run-check.js";
import { parseVerifyLogArgs, verifyNightStores, type VerifyLogOptions, type VerifyLogResult } from "../verify/verify-log.js";
import { parseWorkerArgs, type WorkerArgs } from "../worker/args.js";
import { runWorker } from "../worker/run.js";

export const CLI_USAGE = [
  "Usage: nightshift <command> [options]",
  "",
  "Commands:",
  "  preflight    Verify env vars, Tirion profiles, SonarQube, GitHub, repo tests, OMEGA_HOME, and disk space",
  "  worker       Run the durable queue worker",
  "  report       Generate the morning report (markdown + JSON)",
  "  verify-log   Verify hash-chained run log (>= 6h) and all Omega/nightshift stores",
  "  check-run    Check a demo/limited job run",
  "  tirion-smoke Run one journaled Tirion smoke step",
].join("\n");

export interface CliDeps {
  readonly stdout?: (text: string) => void;
  readonly stderr?: (text: string) => void;
  readonly installSignalHandlers?: () => void;
  readonly runPreflight?: (args: PreflightArgs) => Promise<PreflightResult>;
  readonly runWorker?: (args: WorkerArgs) => Promise<unknown>;
  readonly runReport?: (args: ReportArgs, log: (m: string) => void) => Promise<Pick<GeneratedReport, "main">>;
  readonly verifyNightStores?: (options: VerifyLogOptions) => Promise<VerifyLogResult>;
  readonly runCheck?: (args: RunCheckArgs) => { readonly ok: boolean; readonly report: string };
  readonly runSmoke?: (args: SmokeArgs) => Promise<{ readonly ok: boolean; readonly report: string }>;
}

function defaultInstallSignalHandlers(): void {
  process.once("SIGINT", () => process.exit(130));
  process.once("SIGTERM", () => process.exit(143));
}

export async function runPreflightCli(
  argv: readonly string[],
  deps: Pick<CliDeps, "stdout" | "runPreflight"> = {},
): Promise<number> {
  const out = deps.stdout ?? console.log;
  const exec = deps.runPreflight ?? runPreflight;
  const result = await exec(parsePreflightArgs(argv));
  out(result.report);
  return result.ok ? 0 : 1;
}

export async function runVerifyLogCli(
  argv: readonly string[],
  deps: Pick<CliDeps, "stdout" | "verifyNightStores"> = {},
): Promise<number> {
  const out = deps.stdout ?? console.log;
  const exec = deps.verifyNightStores ?? verifyNightStores;
  const args = parseVerifyLogArgs(argv);
  const result = await exec({
    dataDir: args.dataDir,
    ...(args.runStorePath === undefined ? {} : { runStorePath: args.runStorePath }),
    minDurationMs: args.minHours * 3_600_000,
  });
  out(result.report);
  return result.ok ? 0 : 1;
}

/** Dispatches a `nightshift <command> ...` CLI invocation and returns its exit code. */
export async function dispatchCli(argv: readonly string[], deps: CliDeps = {}): Promise<number> {
  const out = deps.stdout ?? console.log;
  const err = deps.stderr ?? console.error;
  const [command, ...rest] = argv;

  switch (command) {
    case "preflight":
      return runPreflightCli(rest, deps);
    case "worker": {
      (deps.installSignalHandlers ?? defaultInstallSignalHandlers)();
      await (deps.runWorker ?? runWorker)(parseWorkerArgs(rest));
      return 0;
    }
    case "report": {
      const report = await (deps.runReport ?? runReport)(parseReportArgs(rest), err);
      out(report.main);
      return 0;
    }
    case "verify-log":
      return runVerifyLogCli(rest, deps);
    case "check-run": {
      const { ok, report } = (deps.runCheck ?? runCheck)(parseRunCheckArgs(rest));
      out(report);
      return ok ? 0 : 1;
    }
    case "tirion-smoke": {
      const { ok, report } = await (deps.runSmoke ?? runSmoke)(parseSmokeArgs(rest));
      out(report);
      return ok ? 0 : 1;
    }
    case "--help":
    case "-h":
    case undefined:
      out(CLI_USAGE);
      return command === undefined ? 1 : 0;
    default:
      err(`Unknown command: ${command}\n\n${CLI_USAGE}`);
      return 1;
  }
}
