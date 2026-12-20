import { runPreflightCli } from "./cli/dispatch.js";

process.exitCode = await runPreflightCli(process.argv.slice(2));
