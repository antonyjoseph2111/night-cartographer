import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { compileGlob, type IssuePathFilter } from "../sonar/issue-filter.js";
import { trimTrailingSlashes } from "../sonar/strings.js";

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

/** Per-package test and typecheck commands mapped by repository path prefix. */
export interface PackageTestConfig {
  readonly prefix: string;
  readonly commands: readonly string[];
  readonly typecheck?: string;
  readonly timeoutMs?: number;
}

/** One target repository: a fork we push branches to and open PRs on, and its SonarQube project. */
export interface RepoConfig {
  readonly name: string;
  /** GitHub owner (for example `antonyjoseph2111`). */
  readonly owner: string;
  /** GitHub repository name (for example `actual`). */
  readonly repo: string;
  /** `owner/repo` on GitHub. */
  readonly fork: string;
  /** Target PR base branch (for example `master`). */
  readonly base: string;
  readonly sonarProjectKey: string;
  /** Default test command run with `/bin/sh -c` when no package prefix matches. */
  readonly testCommand: string;
  readonly defaultBranch: string;
  /** Where to clone and push; default `https://github.com/<fork>.git`. */
  readonly cloneUrl: string;
  /** Optional dependency install command run in the base checkout and reused in worktrees. */
  readonly installCommand?: string;
  /** Path-prefix to package test/typecheck commands mapping. */
  readonly packages: readonly PackageTestConfig[];
  /** Optional test command used by `nightshift preflight` (defaults to first package command, else `testCommand`). */
  readonly preflightTestCommand?: string;
  /** Per-repo install timeout in ms. */
  readonly installTimeoutMs: number;
  /** Per-repo git clone timeout in ms. */
  readonly cloneTimeoutMs: number;
  /** Per-repo test timeout in ms. */
  readonly testTimeoutMs: number;
  /** Per-repo SonarQube PR gate timeout in ms. */
  readonly gateTimeoutMs: number;
  /** Maximum concurrent in-flight PRs waiting for their gate on this repo. */
  readonly maxInFlightPrs: number;
  /** Path globs deciding which SonarQube issues may get a fix job; absent means all. No fix may touch an excluded path. */
  readonly issues?: IssuePathFilter;
  /** Docs and modules to map and verify; absent means none. */
  readonly map?: MapConfig;
}

export interface MapConfig {
  /** `docs.files` */
  readonly files: readonly string[];
  /** `docs.modules`: files or directories. */
  readonly modules: readonly string[];
  /** `budget.max_map_runs_per_night`: Mapper and Verifier runs, counted apart from fixes. */
  readonly maxRunsPerNight: number;
}

export interface SonarFixConfig {
  /** How many issues one sweep turns into fix jobs. */
  readonly topIssues: number;
  /** Repair rounds after the first fix, when tests or the quality gate fail. */
  readonly maxRepairRounds: number;
  /** A file of issue keys no sweep picks; `loadNightshiftConfig` makes it absolute. */
  readonly skipIssuesFile?: string;
}

export interface BudgetConfig {
  /** Tirion runs (fixes and repairs) allowed per night; past it no new fix job starts. */
  readonly maxTirionRunsPerNight: number;
  /** Tirion runs on the fallback model allowed per night; past it limited jobs wait for reset. */
  readonly maxFallbackRunsPerNight: number;
}

export interface NightshiftConfig {
  readonly models: ModelsConfig;
  readonly limits: LimitsConfig;
  readonly repos: readonly RepoConfig[];
  readonly sonarFix: SonarFixConfig;
  readonly budget: BudgetConfig;
}

const MINUTE_MS = 60_000;

export const DEFAULT_INSTALL_TIMEOUT_MS = 10 * MINUTE_MS;
export const DEFAULT_CLONE_TIMEOUT_MS = 20 * MINUTE_MS;
export const DEFAULT_TEST_TIMEOUT_MS = 30 * MINUTE_MS;
export const DEFAULT_GATE_TIMEOUT_MS = 30 * MINUTE_MS;
export const DEFAULT_MAX_IN_FLIGHT_PRS = 4;
export const DEFAULT_MAX_MAP_RUNS = 20;

export const DEFAULT_CONFIG: NightshiftConfig = {
  models: {
    agents: {
      fixer: { profile: "claude-plan", model: "claude-sonnet-5-5" },
      mapper: { profile: "claude-plan", model: "claude-haiku-5-5" },
      verifier: { profile: "claude-plan", model: "claude-sonnet-5-5" },
      reporter: { profile: "claude-plan", model: "claude-haiku-5-5" },
    },
    fallback: { profile: "google", model: "gemini-3.8-flash" },
  },
  limits: { maxWaitMs: 45 * MINUTE_MS, defaultWaitMs: 15 * MINUTE_MS },
  repos: [],
  sonarFix: { topIssues: 25, maxRepairRounds: 2 },
  budget: { maxTirionRunsPerNight: 80, maxFallbackRunsPerNight: 10 },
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

const pickValue = (obj: Record<string, unknown>, ...keys: readonly string[]): unknown => {
  for (const key of keys) {
    if (obj[key] !== undefined) return obj[key];
  }
  return undefined;
};

/** Strips leading `./` and trailing `/` for consistent prefix matching. */
export function normalizePathPrefix(prefix: string): string {
  return trimTrailingSlashes(prefix.trim().replace(/^\.\//, ""));
}

function githubUrlRepo(url: string): string | undefined {
  const https = /^https?:\/\/github\.com\/([^/]+\/[^/#?]+?)(?:\.git)?\/?$/i.exec(url);
  if (https?.[1] !== undefined) return https[1];
  const ssh = /^git@github\.com:([^/]+\/[^/]+?)(?:\.git)?$/i.exec(url);
  return ssh?.[1];
}

function parsePackages(value: unknown, where: string): PackageTestConfig[] {
  if (value === undefined || value === null) return [];
  if (!isRecord(value)) throw new Error(`${where} must be a mapping of path prefix to test config`);
  const packages: PackageTestConfig[] = [];
  for (const [rawPrefix, rawEntry] of Object.entries(value)) {
    const prefix = normalizePathPrefix(rawPrefix);
    if (prefix === "") throw new Error(`${where}: package prefix must be non-blank`);
    const entryWhere = `${where}.${rawPrefix}`;
    if (!isRecord(rawEntry)) throw new Error(`${entryWhere} must be a mapping with commands`);
    const rawCommands = rawEntry["commands"];
    const commands: string[] = [];
    if (typeof rawCommands === "string") {
      if (!nonBlank(rawCommands)) throw new Error(`${entryWhere}.commands must be a non-blank string or list`);
      commands.push(rawCommands.trim());
    } else if (Array.isArray(rawCommands)) {
      if (rawCommands.length === 0) throw new Error(`${entryWhere}.commands must not be empty`);
      for (const cmd of rawCommands) {
        if (!nonBlank(cmd)) throw new Error(`${entryWhere}.commands entries must be non-blank strings`);
        commands.push(cmd.trim());
      }
    } else {
      throw new Error(`${entryWhere}.commands must be a non-blank string or list`);
    }
    const rawTypecheck = rawEntry["typecheck"];
    if (rawTypecheck !== undefined && !nonBlank(rawTypecheck)) {
      throw new Error(`${entryWhere}.typecheck must be a non-blank string`);
    }
    const rawTimeout = pickValue(rawEntry, "timeoutMinutes", "timeout_minutes");
    const timeoutMs = rawTimeout === undefined ? undefined : minutes(rawTimeout, `${entryWhere}.timeoutMinutes`, 0);
    packages.push({
      prefix,
      commands,
      ...(rawTypecheck === undefined ? {} : { typecheck: rawTypecheck.trim() }),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    });
  }
  return packages;
}

function parseGlobs(value: unknown, where: string): string[] {
  if (!Array.isArray(value) || value.length === 0) throw new Error(`${where} must be a non-empty list of path globs`);
  return value.map((entry: unknown) => {
    if (!nonBlank(entry)) throw new Error(`${where} entries must be non-blank strings`);
    const glob = entry.trim();
    try {
      compileGlob(glob);
    } catch (error) {
      throw new Error(`${where}: ${error instanceof Error ? error.message : String(error)}`);
    }
    return glob;
  });
}

/** Unknown keys are refused: a misspelt `exclude` would silently let its files through. */
function parseIssueFilter(value: unknown, where: string): IssuePathFilter | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) throw new Error(`${where} must be a mapping with include and/or exclude`);
  const unknown = Object.keys(value).find((key) => key !== "include" && key !== "exclude");
  if (unknown !== undefined) throw new Error(`${where}.${unknown} is not a setting; use include or exclude`);
  return {
    ...(value["include"] === undefined ? {} : { include: parseGlobs(value["include"], `${where}.include`) }),
    ...(value["exclude"] === undefined ? {} : { exclude: parseGlobs(value["exclude"], `${where}.exclude`) }),
  };
}

/** Repo-relative paths that cannot leave the checkout. */
function parsePaths(value: unknown, where: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error(`${where} must be a list of paths`);
  return value.map((entry: unknown) => {
    const path = nonBlank(entry) ? normalizePathPrefix(entry) : "";
    if (path === "" || path.startsWith("/") || path.split("/").includes("..")) throw new Error(`${where} entries must be paths inside the repo`);
    return path;
  });
}

function parseRepoFile(value: unknown, where: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  const path = nonBlank(value) ? normalizePathPrefix(value) : "";
  if (path === "" || path.startsWith("/") || path.split("/").includes("..")) throw new Error(`${where} must be a path inside the repo`);
  return path;
}

function parseMap(docs: unknown, budget: unknown, where: string): MapConfig | undefined {
  const mapping = (value: unknown, key: string, allowed: readonly string[]): Record<string, unknown> => {
    if (value === undefined || value === null) return {};
    if (!isRecord(value) || Object.keys(value).some((k) => !allowed.includes(k))) throw new Error(`${where}.${key} takes only ${allowed.join(", ")}`);
    return value;
  };
  const listed = mapping(docs, "docs", ["files", "modules"]);
  const caps = mapping(budget, "budget", ["max_map_runs_per_night"]);
  const maxRunsPerNight = count(caps["max_map_runs_per_night"], `${where}.budget.max_map_runs_per_night`, DEFAULT_MAX_MAP_RUNS, 0);
  const files = parsePaths(listed["files"], `${where}.docs.files`);
  const modules = parsePaths(listed["modules"], `${where}.docs.modules`);
  return files.length + modules.length === 0 ? undefined : { files, modules, maxRunsPerNight };
}

function parseRepo(value: unknown, index: number): RepoConfig {
  const where = `repos[${index}]`;
  if (!isRecord(value)) throw new Error(`${where} must be a mapping`);
  const field = (key: string): string => {
    const v = value[key];
    if (!nonBlank(v)) throw new Error(`${where}.${key} must be a non-blank string`);
    return v.trim();
  };
  const optionalString = (key: string, ...aliases: readonly string[]): string | undefined => {
    const v = pickValue(value, key, ...aliases);
    if (v === undefined || v === null) return undefined;
    if (!nonBlank(v)) throw new Error(`${where}.${key} must be a non-blank string`);
    return v.trim();
  };
  const rawOwner = optionalString("owner");
  const rawRepo = optionalString("repo");
  const rawFork = optionalString("fork");
  if (rawOwner !== undefined && rawOwner.includes("/")) throw new Error(`${where}.owner must not contain /`);
  if (rawRepo !== undefined && rawRepo.includes("/")) throw new Error(`${where}.repo must not contain /`);
  let fork: string;
  if (rawFork !== undefined) {
    if (!FORK_SHAPE(rawFork)) throw new Error(`${where}.fork must look like owner/repo, got "${rawFork}"`);
    fork = rawFork;
  } else if (rawOwner !== undefined && rawRepo !== undefined) {
    fork = `${rawOwner}/${rawRepo}`;
  } else {
    throw new Error(`${where}.fork must be a non-blank string`);
  }
  const [forkOwner = "", forkRepo = ""] = fork.split("/");
  if (rawOwner !== undefined && rawOwner !== forkOwner) {
    throw new Error(`${where}.owner "${rawOwner}" does not match fork "${fork}"`);
  }
  if (rawRepo !== undefined && rawRepo !== forkRepo) {
    throw new Error(`${where}.repo "${rawRepo}" does not match fork "${fork}"`);
  }
  const owner = rawOwner ?? forkOwner;
  const repo = rawRepo ?? forkRepo;

  const rawDefaultBranch = optionalString("defaultBranch", "default_branch");
  const rawBase = optionalString("base");
  const defaultBranch = rawDefaultBranch ?? rawBase;
  if (defaultBranch === undefined) throw new Error(`${where}.defaultBranch must be a non-blank string`);
  const base = rawBase ?? defaultBranch;
  if (base !== defaultBranch) {
    throw new Error(`${where}.base "${base}" does not match defaultBranch "${defaultBranch}"`);
  }

  const rawCloneUrl = value["cloneUrl"];
  if (rawCloneUrl !== undefined && !nonBlank(rawCloneUrl)) throw new Error(`${where}.cloneUrl must be a non-blank string`);
  const cloneUrl = rawCloneUrl === undefined ? `https://github.com/${fork}.git` : rawCloneUrl.trim();
  const ghRepo = githubUrlRepo(cloneUrl);
  if (ghRepo !== undefined && ghRepo.toLowerCase() !== fork.toLowerCase()) {
    throw new Error(`${where}.cloneUrl "${cloneUrl}" targets "${ghRepo}", expected fork "${fork}"`);
  }

  const installCommand = optionalString("installCommand", "install_command");
  const preflightTestCommand = optionalString("preflightTestCommand", "preflight_test_command");
  const packages = parsePackages(value["packages"], `${where}.packages`);
  const issues = parseIssueFilter(value["issues"], `${where}.issues`);
  const map = parseMap(value["docs"], value["budget"], where);

  return {
    name: field("name"),
    owner,
    repo,
    fork,
    base,
    sonarProjectKey: field("sonarProjectKey"),
    testCommand: field("testCommand"),
    defaultBranch,
    cloneUrl,
    ...(installCommand === undefined ? {} : { installCommand }),
    packages,
    ...(preflightTestCommand === undefined ? {} : { preflightTestCommand }),
    installTimeoutMs: minutes(pickValue(value, "installTimeoutMinutes", "install_timeout_minutes"), `${where}.installTimeoutMinutes`, DEFAULT_INSTALL_TIMEOUT_MS),
    cloneTimeoutMs: minutes(pickValue(value, "cloneTimeoutMinutes", "clone_timeout_minutes"), `${where}.cloneTimeoutMinutes`, DEFAULT_CLONE_TIMEOUT_MS),
    testTimeoutMs: minutes(pickValue(value, "testTimeoutMinutes", "test_timeout_minutes"), `${where}.testTimeoutMinutes`, DEFAULT_TEST_TIMEOUT_MS),
    gateTimeoutMs: minutes(pickValue(value, "gateTimeoutMinutes", "gate_timeout_minutes"), `${where}.gateTimeoutMinutes`, DEFAULT_GATE_TIMEOUT_MS),
    maxInFlightPrs: count(pickValue(value, "maxInFlightPrs", "max_in_flight_prs"), `${where}.maxInFlightPrs`, DEFAULT_MAX_IN_FLIGHT_PRS, 1),
    ...(issues === undefined ? {} : { issues }),
    ...(map === undefined ? {} : { map }),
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
  const skipIssuesFile = parseRepoFile(sonarFix["skip_issues_file"], "sonar_fix.skip_issues_file");
  return {
    models: parseModels(doc["models"]),
    limits: parseLimits(doc["limits"]),
    repos: parseRepos(doc["repos"]),
    sonarFix: {
      topIssues: count(sonarFix["top_issues"], "sonar_fix.top_issues", DEFAULT_CONFIG.sonarFix.topIssues, 1),
      maxRepairRounds: count(sonarFix["max_repair_rounds"], "sonar_fix.max_repair_rounds", DEFAULT_CONFIG.sonarFix.maxRepairRounds, 0),
      ...(skipIssuesFile === undefined ? {} : { skipIssuesFile }),
    },
    budget: {
      maxTirionRunsPerNight: count(
        budget["max_tirion_runs_per_night"],
        "budget.max_tirion_runs_per_night",
        DEFAULT_CONFIG.budget.maxTirionRunsPerNight,
        0,
      ),
      maxFallbackRunsPerNight: count(
        budget["max_fallback_runs_per_night"],
        "budget.max_fallback_runs_per_night",
        DEFAULT_CONFIG.budget.maxFallbackRunsPerNight,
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

/**
 * Thin I/O boundary: reads nightshift.yaml at `path`; a missing file means every default. Paths in it are
 * relative to its directory (the repo root).
 */
export function loadNightshiftConfig(path: string): NightshiftConfig {
  if (!existsSync(path)) return DEFAULT_CONFIG;
  const config = parseNightshiftYaml(readFileSync(path, "utf8"), path);
  const { skipIssuesFile } = config.sonarFix;
  if (skipIssuesFile === undefined) return config;
  return { ...config, sonarFix: { ...config.sonarFix, skipIssuesFile: resolve(dirname(path), skipIssuesFile) } };
}

/** The model an agent runs on. Throws for an agent the config does not name. */
export function modelFor(config: NightshiftConfig, agent: string): ModelChoice {
  const choice = config.models.agents[agent];
  if (choice === undefined) throw new Error(`no model configured for agent "${agent}" (nightshift.yaml models.${agent})`);
  return choice;
}

export const describeModel = (choice: ModelChoice): string => `${choice.profile}/${choice.model}`;

export interface SelectedCommand {
  readonly command: string;
  readonly timeoutMs: number;
}

export interface SelectedPackageTests {
  readonly matchedPackages: readonly PackageTestConfig[];
  readonly commands: readonly SelectedCommand[];
}

export function pathMatchesPrefix(filePath: string, prefix: string): boolean {
  const normalizedFile = filePath.trim().replace(/^\.\//, "");
  const normalizedPrefix = normalizePathPrefix(prefix);
  if (normalizedPrefix === "") return false;
  return normalizedFile === normalizedPrefix || normalizedFile.startsWith(`${normalizedPrefix}/`);
}

/**
 * Picks the test and typecheck commands to run for a diff. Matches every configured package prefix
 * touched by `changedFiles` (falling back to `repo.testCommand` when none match).
 */
export function selectPackageTests(repo: RepoConfig, changedFiles: readonly string[]): SelectedPackageTests {
  const matchedPackages = repo.packages.filter((pkg) => changedFiles.some((file) => pathMatchesPrefix(file, pkg.prefix)));
  if (matchedPackages.length === 0) {
    return { matchedPackages: [], commands: [{ command: repo.testCommand, timeoutMs: repo.testTimeoutMs }] };
  }
  const commands: SelectedCommand[] = [];
  const seen = new Set<string>();
  const add = (command: string, timeoutMs: number) => {
    if (seen.has(command)) return;
    seen.add(command);
    commands.push({ command, timeoutMs });
  };
  for (const pkg of matchedPackages) {
    const timeoutMs = pkg.timeoutMs ?? repo.testTimeoutMs;
    if (pkg.typecheck !== undefined) add(pkg.typecheck, timeoutMs);
    for (const cmd of pkg.commands) add(cmd, timeoutMs);
  }
  return { matchedPackages, commands };
}

/** Command description passed into the fixer prompt for an issue path. */
export function testPromptCommandForIssue(repo: RepoConfig, issuePath: string | undefined): string {
  if (issuePath === undefined) return repo.testCommand;
  const selected = selectPackageTests(repo, [issuePath]);
  return selected.commands.map((c) => c.command).join(" && ");
}
