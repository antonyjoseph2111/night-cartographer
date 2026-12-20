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

/** One target repository: a fork we push branches to and open PRs on, and its SonarQube project. */
export interface RepoConfig {
  readonly name: string;
  /** `owner/repo` on GitHub. */
  readonly fork: string;
  readonly sonarProjectKey: string;
  /** Run with `/bin/sh -c` in the worktree; exit 0 means the tests pass. */
  readonly testCommand: string;
  readonly defaultBranch: string;
  /** Where to clone and push; default `https://github.com/<fork>.git`. */
  readonly cloneUrl: string;
}

export interface SonarFixConfig {
  /** How many issues one sweep turns into fix jobs. */
  readonly topIssues: number;
  /** Repair rounds after the first fix, when tests or the quality gate fail. */
  readonly maxRepairRounds: number;
}

export interface BudgetConfig {
  /** Tirion runs (fixes and repairs) allowed per night; past it no new fix job starts. */
  readonly maxTirionRunsPerNight: number;
}

export interface NightshiftConfig {
  readonly models: ModelsConfig;
  readonly limits: LimitsConfig;
  readonly repos: readonly RepoConfig[];
  readonly sonarFix: SonarFixConfig;
  readonly budget: BudgetConfig;
}

const MINUTE_MS = 60_000;

export const DEFAULT_CONFIG: NightshiftConfig = {
  models: {
    agents: {
      fixer: { profile: "claude-plan", model: "claude-sonnet-5-5" },
      mapper: { profile: "claude-plan", model: "claude-haiku-5-5" },
      verifier: { profile: "claude-plan", model: "claude-haiku-5-5" },
      reporter: { profile: "claude-plan", model: "claude-haiku-5-5" },
    },
    fallback: { profile: "google", model: "gemini-flash-latest" },
  },
  limits: { maxWaitMs: 120 * MINUTE_MS, defaultWaitMs: 15 * MINUTE_MS },
  repos: [],
  sonarFix: { topIssues: 25, maxRepairRounds: 2 },
  budget: { maxTirionRunsPerNight: 80 },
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

const FORK_SHAPE = (value: string): boolean => {
  const parts = value.split("/");
  return parts.length === 2 && parts.every((p) => p !== "" && p.trim() === p);
};

function parseRepo(value: unknown, index: number): RepoConfig {
  const where = `repos[${index}]`;
  if (!isRecord(value)) throw new Error(`${where} must be a mapping`);
  const field = (key: string): string => {
    const v = value[key];
    if (!nonBlank(v)) throw new Error(`${where}.${key} must be a non-blank string`);
    return v.trim();
  };
  const fork = field("fork");
  if (!FORK_SHAPE(fork)) throw new Error(`${where}.fork must look like owner/repo, got "${fork}"`);
  const cloneUrl = value["cloneUrl"];
  if (cloneUrl !== undefined && !nonBlank(cloneUrl)) throw new Error(`${where}.cloneUrl must be a non-blank string`);
  return {
    name: field("name"),
    fork,
    sonarProjectKey: field("sonarProjectKey"),
    testCommand: field("testCommand"),
    defaultBranch: field("defaultBranch"),
    cloneUrl: cloneUrl === undefined ? `https://github.com/${fork}.git` : cloneUrl.trim(),
  };
}

function parseRepos(value: unknown): RepoConfig[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error("repos must be a list");
  const repos = value.map((entry, index) => parseRepo(entry, index));
  const names = new Set<string>();
  for (const repo of repos) {
    if (names.has(repo.name)) throw new Error(`repos: duplicate name "${repo.name}"`);
    names.add(repo.name);
  }
  return repos;
}

function count(value: unknown, where: string, fallback: number, min: number): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min) throw new Error(`${where} must be an integer >= ${min}`);
  return value;
}

function section(doc: Record<string, unknown>, key: string): Record<string, unknown> {
  const value = doc[key];
  if (value === undefined || value === null) return {};
  if (!isRecord(value)) throw new Error(`${key} must be a mapping`);
  return value;
}

/** The config from a parsed nightshift.yaml document; sections it leaves out keep their defaults. */
export function parseNightshiftConfig(doc: unknown): NightshiftConfig {
  if (doc === undefined || doc === null) return DEFAULT_CONFIG;
  if (!isRecord(doc)) throw new Error("nightshift.yaml must be a mapping");
  const sonarFix = section(doc, "sonar_fix");
  const budget = section(doc, "budget");
  return {
    models: parseModels(doc["models"]),
    limits: parseLimits(doc["limits"]),
    repos: parseRepos(doc["repos"]),
    sonarFix: {
      topIssues: count(sonarFix["top_issues"], "sonar_fix.top_issues", DEFAULT_CONFIG.sonarFix.topIssues, 1),
      maxRepairRounds: count(sonarFix["max_repair_rounds"], "sonar_fix.max_repair_rounds", DEFAULT_CONFIG.sonarFix.maxRepairRounds, 0),
    },
    budget: {
      maxTirionRunsPerNight: count(
        budget["max_tirion_runs_per_night"],
        "budget.max_tirion_runs_per_night",
        DEFAULT_CONFIG.budget.maxTirionRunsPerNight,
        0,
      ),
    },
  };
}

/** The repo with this name. Throws for a name nightshift.yaml does not list. */
export function repoNamed(config: NightshiftConfig, name: string): RepoConfig {
  const repo = config.repos.find((r) => r.name === name);
  if (repo === undefined) throw new Error(`no repo named "${name}" in nightshift.yaml repos`);
  return repo;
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
