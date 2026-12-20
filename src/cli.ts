#!/usr/bin/env node
import { parseWorkerArgs } from "./worker/args.js";
import { runWorker } from "./worker/run.js";
import { parseReportArgs, runReport } from "./report/cli.js";
import { parsePreflightArgs, runPreflight } from "./preflight/preflight.js";
import { parseVerifyLogArgs, verifyNightStores } from "./verify/verify-log.js";
import { parseRunCheckArgs, runCheck } from "./verify/run-check.js";
import { parseSmokeArgs, runSmoke } from "./tirion/smoke.js";

const USAGE = [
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

const [command, ...rest] = process.argv.slice(2);

switch (command) {
  case "preflight": {
    const result = await runPreflight(parsePreflightArgs(rest));
    console.log(result.report);
    process.exitCode = result.ok ? 0 : 1;
    break;
  }
  case "worker": {
    process.once("SIGINT", () => process.exit(130));
    process.once("SIGTERM", () => process.exit(143));
    await runWorker(parseWorkerArgs(rest));
    break;
  }
  case "report": {
    const report = await runReport(parseReportArgs(rest), (m) => console.error(m));
    console.log(report.main);
    break;
  }
  case "verify-log": {
    const args = parseVerifyLogArgs(rest);
    const result = await verifyNightStores({
      dataDir: args.dataDir,
      ...(args.runStorePath === undefined ? {} : { runStorePath: args.runStorePath }),
      minDurationMs: args.minHours * 3_600_000,
    });
    console.log(result.report);
    process.exitCode = result.ok ? 0 : 1;
    break;
  }
  case "check-run": {
    const { ok, report } = runCheck(parseRunCheckArgs(rest));
    console.log(report);
    process.exitCode = ok ? 0 : 1;
    break;
  }
  case "tirion-smoke": {
    const { ok, report } = await runSmoke(parseSmokeArgs(rest));
    console.log(report);
    process.exitCode = ok ? 0 : 1;
    break;
  }
  case "--help":
  case "-h":
  case undefined: {
    console.log(USAGE);
    process.exitCode = command === undefined ? 1 : 0;
    break;
  }
  default: {
    console.error(`Unknown command: ${command}\n\n${USAGE}`);
    process.exitCode = 1;
  }
}
