import { runVerifyLogCli } from "./cli/dispatch.js";

process.exitCode = await runVerifyLogCli(process.argv.slice(2));
