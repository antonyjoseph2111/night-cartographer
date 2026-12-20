import { join } from "node:path";
import { loadNightshiftConfig, modelFor } from "../config/nightshift.js";
import { parseFlags, requireFlag } from "../cli/flags.js";
import { defaultTirionRunner, type TirionRunner } from "../tirion/runner.js";
import { aiOpener, generateReport, type GeneratedReport, type PostFetch } from "./generate.js";
import { checkTimeZone } from "./render.js";

export interface ReportArgs {
  readonly dataDir: string;
  readonly night?: string;
  readonly timeZone: string;
  readonly configPath: string;
  /** Ask the reporter model for one labelled opening line. Off by default: the report never needs it. */
  readonly aiOpener: boolean;
  readonly tirionBin?: string;
}

export function parseReportArgs(argv: readonly string[], env: Readonly<Record<string, string | undefined>> = process.env): ReportArgs {
  const flags = parseFlags(argv, { values: ["data", "night", "tz", "config", "tirion-bin"], switches: ["ai-opener"] });
  const night = flags.values.get("night");
  if (night !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(night)) throw new Error(`--night must be YYYY-MM-DD, got ${night}`);
  const tirionBin = flags.values.get("tirion-bin");
  return {
    dataDir: requireFlag(flags, "data"),
    ...(night === undefined ? {} : { night }),
    timeZone: checkTimeZone(flags.values.get("tz") ?? env["NIGHTSHIFT_TZ"] ?? "UTC"),
    configPath: flags.values.get("config") ?? "nightshift.yaml",
    aiOpener: flags.switches.has("ai-opener"),
    ...(tirionBin === undefined ? {} : { tirionBin }),
  };
}

export interface ReportBoundaries {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly now?: () => number;
  readonly discordFetch?: PostFetch;
  readonly tirionRunner?: TirionRunner;
}

/** `report`: regenerates the morning report from the stored run log. */
export async function runReport(args: ReportArgs, log: (message: string) => void = console.log, boundaries: ReportBoundaries = {}): Promise<GeneratedReport> {
  const env = boundaries.env ?? process.env;
  const config = loadNightshiftConfig(args.configPath);
  const webhook = env["DISCORD_WEBHOOK_URL"]?.trim();
  return generateReport({
    dataDir: args.dataDir,
    timeZone: args.timeZone,
    now: (boundaries.now ?? Date.now)(),
    log,
    ...(args.night === undefined ? {} : { night: args.night }),
    ...(webhook ? { discordWebhookUrl: webhook } : {}),
    ...(boundaries.discordFetch === undefined ? {} : { discordFetch: boundaries.discordFetch }),
    ...(args.aiOpener
      ? {
          opener: (facts) =>
            aiOpener(facts, {
              runner: boundaries.tirionRunner ?? defaultTirionRunner(),
              model: modelFor(config, "reporter"),
              stateDir: join(args.dataDir, "tirion"),
              ...(args.tirionBin === undefined ? {} : { bin: args.tirionBin }),
            }),
        }
      : {}),
  });
}
