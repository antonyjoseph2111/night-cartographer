import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describeModel, type ModelChoice } from "../config/nightshift.js";
import { lastRunLogHash, readRunLog } from "../gatekeeper/run-log.js";
import { runLogPath } from "../gatekeeper/sonar-fix.js";
import { onboardingMarkdown } from "../map/facts.js";
import { pidFilePath } from "../tirion/process-group.js";
import { TIRION_DEFAULTS, buildTirionArgs, decideTirionOutcome } from "../tirion/result.js";
import type { TirionRunner } from "../tirion/runner.js";
import { nightFacts, type NightFacts } from "./facts.js";
import { toMorningReportJson, type MorningReportJson } from "./json.js";
import { renderReport, type MorningReport } from "./render.js";

export const reportPath = (dataDir: string, date: string): string => join(dataDir, "reports", `morning-${date}.md`);
export const reportJsonPath = (dataDir: string, date: string): string => join(dataDir, "reports", `morning-${date}.json`);
export const onboardingPath = (dataDir: string): string => join(dataDir, "reports", "onboarding.md");

/** Discord refuses messages longer than this. */
export const DISCORD_LIMIT = 2000;
/** Default HTTP timeout for Discord webhook posts. */
export const DEFAULT_DISCORD_TIMEOUT_MS = 15_000;

/** The main report cut to fit one Discord message, saying so when it had to cut. */
export function discordMessage(main: string, file: string): string {
  if (main.length <= DISCORD_LIMIT) return main;
  const note = `\n…(cut to fit Discord; the full report is in ${file})`;
  const room = DISCORD_LIMIT - note.length;
  const cut = main.lastIndexOf("\n", room);
  return `${main.slice(0, cut > 0 ? cut : room)}${note}`;
}

export type PostFetch = (
  url: string,
  init: {
    readonly method: string;
    readonly headers: Record<string, string>;
    readonly body: string;
    readonly signal?: AbortSignal;
  },
) => Promise<{ readonly ok: boolean; readonly status: number }>;

const realFetch: PostFetch = (url, init) => fetch(url, init);

/** Posts to a Discord webhook with an AbortSignal timeout. Errors name the status only: the URL is a secret and never shown. */
export async function postToDiscord(
  webhookUrl: string,
  content: string,
  fetchImpl: PostFetch = realFetch,
  timeoutMs: number = DEFAULT_DISCORD_TIMEOUT_MS,
): Promise<void> {
  let response: { ok: boolean; status: number };
  try {
    response = await fetchImpl(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content, allowed_mentions: { parse: [] } }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    if (error instanceof Error && error.name === "TimeoutError") {
      throw new Error(`discord post failed: timed out after ${timeoutMs} ms`);
    }
    throw new Error("discord post failed: the webhook could not be reached");
  }
  if (!response.ok) throw new Error(`discord post failed: the webhook answered ${response.status}`);
}

/** The facts the opener prompt may use: counts and outcomes only, no free text from the log. */
export function openerFacts(facts: NightFacts): Record<string, number | string> {
  const tried = facts.fixJobs.filter((j) => j.tried);
  const gateNeverAnswered = tried.filter((j) => j.result === "gate timeout" || j.result === "gate never answered").length;
  return {
    issues_tried: tried.length,
    fixed_with_green_gate: tried.filter((j) => j.result === "passed").length,
    rejected_by_gate: tried.filter((j) => j.result === "rejected by gate").length,
    repaired_after_gate_rejection: tried.filter((j) => j.result === "passed" && j.gates.some((g) => g.status === "ERROR")).length,
    failed: tried.filter((j) => j.error !== undefined || j.result === "tests failing" || j.result === "change rejected").length,
    ...(gateNeverAnswered > 0 ? { gate_never_answered: gateNeverAnswered } : {}),
    restarts: facts.restarts.length,
    ...(tried.some((j) => j.decision !== undefined) ? { left_for_a_human: tried.filter((j) => j.decision !== undefined).length } : {}),
    usage_limit_waits: facts.limits.length,
    ...(facts.claims.checked > 0
      ? {
          claims_checked: facts.claims.checked,
          claims_verified: facts.claims.verified,
          claims_unverified: facts.claims.unverified.length,
          contradictions: facts.claims.contradictions.length,
        }
      : {}),
    ending: facts.ending,
  };
}

export function openerPrompt(facts: NightFacts): string {
  return [
    "Write ONE short, friendly opening line (at most 20 words) for a night-shift handover report.",
    "Use only these facts; do not add numbers, names or events that are not here. Do not use tools.",
    "Reply with the line only.",
    "",
    JSON.stringify(openerFacts(facts)),
  ].join("\n");
}

/** The model's reply as one plain line, or undefined when it is empty. */
export function cleanOpener(text: string | null): string | undefined {
  const line = (text ?? "").split("\n").map((l) => l.trim()).find((l) => l !== "");
  if (line === undefined) return undefined;
  const plain = line.replaceAll("`", "").replaceAll("*", "").replaceAll("_", "").replaceAll(">", "").trim();
  return plain === "" ? undefined : plain.slice(0, 160);
}

export interface OpenerOptions {
  readonly runner: TirionRunner;
  readonly model: ModelChoice;
  readonly stateDir: string;
  readonly bin?: string;
}

/** One opening line from the reporter model through Tirion, or undefined if that fails in any way. */
export async function aiOpener(facts: NightFacts, options: OpenerOptions): Promise<string | undefined> {
  try {
    const dir = mkdtempSync(join(tmpdir(), "nightshift-opener-"));
    const promptFile = join(dir, "prompt.md");
    writeFileSync(promptFile, `${openerPrompt(facts)}\n`);
    const run = await options.runner({
      bin: options.bin ?? TIRION_DEFAULTS.bin,
      args: buildTirionArgs({ promptFile, worktree: dir, timeoutSec: 120, providerProfile: options.model.profile, baseModel: options.model.model }),
      pidFile: pidFilePath(options.stateDir, "morning-report-opener"),
      task: `morning report opener (${describeModel(options.model)})`,
      timeoutMs: 180_000,
    });
    const decision = decideTirionOutcome(run);
    return decision.kind === "succeeded" ? cleanOpener(decision.result.finalText) : undefined;
  } catch {
    return undefined;
  }
}

export interface GenerateOptions {
  readonly dataDir: string;
  readonly timeZone: string;
  readonly now: number;
  /** Which night (the date it started on); default the latest in the log. */
  readonly night?: string;
  readonly opener?: (facts: NightFacts) => Promise<string | undefined>;
  readonly discordWebhookUrl?: string;
  readonly discordFetch?: PostFetch;
  readonly log?: (message: string) => void;
}

export interface GeneratedReport extends MorningReport {
  readonly facts: NightFacts;
  readonly json: MorningReportJson;
  readonly path: string;
  readonly jsonPath: string;
  readonly onboardingPath: string;
  readonly posted: boolean;
}

/** Reads the stored run log, writes the morning report (markdown + JSON), and posts its main part to Discord when configured. */
export async function generateReport(options: GenerateOptions): Promise<GeneratedReport> {
  const log = options.log ?? (() => undefined);
  const logFile = runLogPath(options.dataDir);
  const { lines, unreadable } = readRunLog(logFile);
  const runLogHash = lastRunLogHash(logFile);
  const facts = nightFacts(lines, { unreadable, ...(options.night === undefined ? {} : { night: options.night }) });
  const opener = options.opener === undefined ? undefined : await options.opener(facts);
  const report = renderReport(facts, {
    timeZone: options.timeZone,
    now: options.now,
    runLogHash,
    ...(opener === undefined ? {} : { opener }),
  });
  const json = toMorningReportJson(facts, {
    date: report.date,
    timeZone: options.timeZone,
    now: options.now,
    runLogHash,
    ...(opener === undefined ? {} : { opener }),
  });
  const path = reportPath(options.dataDir, report.date);
  const jsonPath = reportJsonPath(options.dataDir, report.date);
  const onboardPath = onboardingPath(options.dataDir);
  mkdirSync(join(options.dataDir, "reports"), { recursive: true });
  writeFileSync(path, report.markdown);
  writeFileSync(jsonPath, `${JSON.stringify(json, null, 2)}\n`);
  writeFileSync(onboardPath, onboardingMarkdown(facts.claims));
  log(`morning report written to ${path}, ${jsonPath}, and ${onboardPath}`);
  let posted = false;
  if (options.discordWebhookUrl) {
    try {
      await postToDiscord(options.discordWebhookUrl, discordMessage(report.main, path), options.discordFetch);
      posted = true;
      log("morning report posted to Discord");
    } catch (error) {
      log(error instanceof Error ? error.message : String(error));
    }
  }
  return { ...report, facts, json, path, jsonPath, onboardingPath: onboardPath, posted };
}
