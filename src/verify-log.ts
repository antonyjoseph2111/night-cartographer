import { parseVerifyLogArgs, verifyNightStores } from "./verify/verify-log.js";

const args = parseVerifyLogArgs(process.argv.slice(2));
const result = await verifyNightStores({
  dataDir: args.dataDir,
  ...(args.runStorePath === undefined ? {} : { runStorePath: args.runStorePath }),
  minDurationMs: args.minHours * 3_600_000,
});
console.log(result.report);
process.exitCode = result.ok ? 0 : 1;
