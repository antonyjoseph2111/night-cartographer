import { parseWorkerArgs } from "./worker/args.js";
import { runWorker } from "./worker/run.js";

// Exit through process.exit on SIGINT/SIGTERM so exit hooks kill any running Tirion process group.
process.once("SIGINT", () => process.exit(130));
process.once("SIGTERM", () => process.exit(143));

await runWorker(parseWorkerArgs(process.argv.slice(2)));
