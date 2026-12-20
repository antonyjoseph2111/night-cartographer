import { parseReportArgs, runReport } from "./report/cli.js";

// Prints the main report; the full report (markdown and JSON) is in <data>/reports/morning-<date>.{md,json}.
const report = await runReport(parseReportArgs(process.argv.slice(2)), (m) => console.error(m));
console.log(report.main);
