import { parseRunCheckArgs, runCheck } from "./verify/run-check.js";

const { ok, report } = runCheck(parseRunCheckArgs(process.argv.slice(2)));
console.log(report);
process.exitCode = ok ? 0 : 1;
