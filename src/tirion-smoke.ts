import { parseSmokeArgs, runSmoke } from "./tirion/smoke.js";

const { ok, report } = await runSmoke(parseSmokeArgs(process.argv.slice(2)));
console.log(report);
process.exitCode = ok ? 0 : 1;
