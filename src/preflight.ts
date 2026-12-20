import { parsePreflightArgs, runPreflight } from "./preflight/preflight.js";

const result = await runPreflight(parsePreflightArgs(process.argv.slice(2)));
console.log(result.report);
process.exitCode = result.ok ? 0 : 1;
