import { existsSync, readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";

/** A Tirion provider profile and model (`--build-provider-profile`, `--build-base-model`). */
export interface ModelChoice {
  readonly profile: string;
  readonly model: string;
}

export interface ModelsConfig {
  /** Model per agent name (fixer, mapper, verifier, reporter, ...). */
  readonly agents: Readonly<Record<string, ModelChoice>>;
  /** Used for a job that has waited on a usage limit longer than `limits.maxWaitMs`. */
  readonly fallback: ModelChoice;
}

export interface LimitsConfig {
  /** How long a job may stay limited before it runs on the fallback model. */
  readonly maxWaitMs: number;
  /** How long a limited job waits when Tirion reports no reset time. */
  readonly defaultWaitMs: number;
}

export interface NightshiftConfig {
  readonly models: ModelsConfig;
  readonly limits: LimitsConfig;
}

const MINUTE_MS = 60_000;

export const DEFAULT_CONFIG: NightshiftConfig = {
  models: {
    agents: {
      fixer: { profile: "claude-plan", model: "sonnet" },
      mapper: { profile: "claude-plan", model: "haiku" },
      verifier: { profile: "claude-plan", model: "haiku" },
      reporter: { profile: "claude-plan", model: "haiku" },
    },
    fallback: { profile: "google", model: "gemini-flash-latest" },
  },
  limits: { maxWaitMs: 120 * MINUTE_MS, defaultWaitMs: 15 * MINUTE_MS },
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const nonBlank = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";

function parseModelChoice(value: unknown, where: string): ModelChoice {
  if (!isRecord(value)) throw new Error(`${where} must be a mapping with profile and model`);
  const { profile, model } = value;
  if (!nonBlank(profile)) throw new Error(`${where}.profile must be a non-blank string`);
  if (!nonBlank(model)) throw new Error(`${where}.model must be a non-blank string`);
  return { profile: profile.trim(), model: model.trim() };
}

function parseModels(value: unknown): ModelsConfig {
  if (value === undefined || value === null) return DEFAULT_CONFIG.models;
  if (!isRecord(value)) throw new Error("models must be a mapping of agent name to { profile, model }");
  const agents: Record<string, ModelChoice> = { ...DEFAULT_CONFIG.models.agents };
  let fallback = DEFAULT_CONFIG.models.fallback;
  for (const [name, entry] of Object.entries(value)) {
    const choice = parseModelChoice(entry, `models.${name}`);
    if (name === "fallback") fallback = choice;
    else agents[name] = choice;
  }
  return { agents, fallback };
}

function minutes(value: unknown, where: string, fallback: number): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) throw new Error(`${where} must be a positive number of minutes`);
  return value * MINUTE_MS;
}

function parseLimits(value: unknown): LimitsConfig {
  if (value === undefined || value === null) return DEFAULT_CONFIG.limits;
  if (!isRecord(value)) throw new Error("limits must be a mapping");
  return {
    maxWaitMs: minutes(value["max_wait_minutes"], "limits.max_wait_minutes", DEFAULT_CONFIG.limits.maxWaitMs),
    defaultWaitMs: minutes(value["default_wait_minutes"], "limits.default_wait_minutes", DEFAULT_CONFIG.limits.defaultWaitMs),
  };
}

/** The config from a parsed nightshift.yaml document; sections it leaves out keep their defaults. */
export function parseNightshiftConfig(doc: unknown): NightshiftConfig {
  if (doc === undefined || doc === null) return DEFAULT_CONFIG;
  if (!isRecord(doc)) throw new Error("nightshift.yaml must be a mapping");
  return { models: parseModels(doc["models"]), limits: parseLimits(doc["limits"]) };
}

export function parseNightshiftYaml(text: string, source = "nightshift.yaml"): NightshiftConfig {
  try {
    return parseNightshiftConfig(parseYaml(text));
  } catch (error) {
    throw new Error(`${source}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Thin I/O boundary: reads nightshift.yaml at `path`; a missing file means every default. */
export function loadNightshiftConfig(path: string): NightshiftConfig {
  return existsSync(path) ? parseNightshiftYaml(readFileSync(path, "utf8"), path) : DEFAULT_CONFIG;
}

/** The model an agent runs on. Throws for an agent the config does not name. */
export function modelFor(config: NightshiftConfig, agent: string): ModelChoice {
  const choice = config.models.agents[agent];
  if (choice === undefined) throw new Error(`no model configured for agent "${agent}" (nightshift.yaml models.${agent})`);
  return choice;
}

export const describeModel = (choice: ModelChoice): string => `${choice.profile}/${choice.model}`;
