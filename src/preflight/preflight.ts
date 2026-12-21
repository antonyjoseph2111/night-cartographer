import { accessSync, constants, existsSync, mkdtempSync, rmSync, statSync, statfsSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseFlags } from "../cli/flags.js";
import { describeModel, loadNightshiftConfig, type NightshiftConfig, type RepoConfig } from "../config/nightshift.js";
import { ensureBaseCheckout, gitAuthEnv, runCommand, runTests, type CommandResult, type TestRun } from "../gatekeeper/git.js";
import { safeId } from "../gatekeeper/sonar-fix.js";
import { resolveGitBin } from "../git-bin.js";
import { GITHUB_API_URL, githubErrorDetail } from "../github/client.js";
import { checkTimeZone } from "../report/render.js";
import { createSonarClient, type SonarClient } from "../sonar/client.js";
import { loadSonarConfig } from "../sonar/config.js";
import { createSonarHttp, type SonarFetch } from "../sonar/http.js";
import { filterIssues } from "../sonar/issue-filter.js";
import { trimTrailingSlashes } from "../sonar/strings.js";
import { isExcludedIssuePath } from "../sonar/top-issues.js";
import { tirionEnv } from "../tirion/runner.js";

export const DEFAULT_MIN_FREE_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB
export const DEFAULT_PREFLIGHT_HTTP_TIMEOUT_MS = 15_000;
export const DEFAULT_PREFLIGHT_TEST_TIMEOUT_MS = 15 * 60_000;

export const REQUIRED_ENV_VARS = ["SONAR_TOKEN", "SONAR_ORGANIZATION", "GITHUB_TOKEN"] as const;

export interface PreflightArgs {
  readonly configPath: string;
  readonly dataDir: string;
  readonly minFreeBytes: number;
  readonly testTimeoutMs: number;
  readonly tirionBin: string;
}

export function parsePreflightArgs(argv: readonly string[]): PreflightArgs {
  const flags = parseFlags(argv, { values: ["config", "data", "min-free-gb", "test-timeout-ms", "tirion-bin"] });
  const rawFreeGb = flags.values.get("min-free-gb");
  let minFreeBytes = DEFAULT_MIN_FREE_BYTES;
  if (rawFreeGb !== undefined) {
    const gb = Number(rawFreeGb);
    if (!Number.isFinite(gb) || gb < 0) throw new Error(`--min-free-gb must be a non-negative number, got ${rawFreeGb}`);
    minFreeBytes = gb * 1024 * 1024 * 1024;
  }
  const rawTestTimeout = flags.values.get("test-timeout-ms");
  let testTimeoutMs = DEFAULT_PREFLIGHT_TEST_TIMEOUT_MS;
  if (rawTestTimeout !== undefined) {
    const ms = Number(rawTestTimeout);
    if (!Number.isInteger(ms) || ms <= 0) throw new Error(`--test-timeout-ms must be a positive integer, got ${rawTestTimeout}`);
    testTimeoutMs = ms;
  }
  return {
    configPath: flags.values.get("config") ?? "nightshift.yaml",
    dataDir: flags.values.get("data") ?? ".",
    minFreeBytes,
    testTimeoutMs,
    tirionBin: flags.values.get("tirion-bin") ?? "tirion",
  };
}

export interface PreflightCheck {
  readonly name: string;
  readonly ok: boolean;
  readonly detail: string;
}

export interface PreflightResult {
  readonly ok: boolean;
  readonly checks: readonly PreflightCheck[];
  readonly report: string;
}

export type PreflightHttpFetch = (
  url: string,
  init: { readonly method: string; readonly headers: Record<string, string>; readonly signal?: AbortSignal },
) => Promise<{
  readonly status: number;
  readonly ok: boolean;
  readonly headers?: { get(name: string): string | null };
  text(): Promise<string>;
}>;

export interface PreflightDeps {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly homeDir?: string;
  readonly sonarFetch?: SonarFetch;
  readonly githubFetch?: PreflightHttpFetch;
  readonly runCmd?: (bin: string, args: readonly string[], options?: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number }) => Promise<CommandResult>;
  readonly runRepoTests?: (worktree: string, command: string, timeoutMs: number) => Promise<TestRun>;
  readonly checkGitBin?: (env: Readonly<Record<string, string | undefined>>) => string;
  readonly freeBytesAt?: (path: string) => number;
  readonly loadConfig?: (path: string) => NightshiftConfig;
  readonly configExists?: (path: string) => boolean;
  readonly pathExists?: (path: string) => boolean;
  /** Clones and installs a missing base checkout. */
  readonly ensureCheckout?: typeof ensureBaseCheckout;
}

/** `text` without the token, in plain form or as the basic-auth value git is given. */
export function redactToken(text: string, token: string | undefined): string {
  if (!token) return text;
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  return text.replaceAll(token, "***").replaceAll(basic, "***");
}

const realGithubFetch: PreflightHttpFetch = (url, init) => fetch(url, init);

function realFreeBytesAt(targetPath: string): number {
  let probe = targetPath;
  while (!existsSync(probe)) {
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  const stats = statfsSync(probe);
  return Number(stats.bavail) * Number(stats.bsize);
}

/** Pure check of required environment variables (names only, never values). */
export function checkRequiredEnv(
  env: Readonly<Record<string, string | undefined>>,
  gitResolver: (env: Readonly<Record<string, string | undefined>>) => string = resolveGitBin,
): PreflightCheck {
  const missing = REQUIRED_ENV_VARS.filter((name) => !env[name]?.trim());
  const problems: string[] = [];
  if (missing.length > 0) problems.push(`missing required env var(s): ${missing.join(", ")}`);
  const tz = env["NIGHTSHIFT_TZ"]?.trim();
  if (tz) {
    try {
      checkTimeZone(tz);
    } catch (error) {
      problems.push(error instanceof Error ? error.message : String(error));
    }
  }
  for (const urlVar of ["SONAR_HOST_URL", "GITHUB_API_URL"] as const) {
    const raw = env[urlVar]?.trim();
    if (raw) {
      try {
        const parsed = new URL(raw);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
          problems.push(`${urlVar} must use http or https`);
        }
      } catch {
        problems.push(`${urlVar} is not a valid URL`);
      }
    }
  }
  try {
    gitResolver(env);
  } catch (error) {
    problems.push(error instanceof Error ? error.message : String(error));
  }
  if (problems.length > 0) return { name: "env", ok: false, detail: problems.join("; ") };
  return { name: "env", ok: true, detail: `${REQUIRED_ENV_VARS.join(", ")} set (values hidden); git executable found` };
}

/** Pure validation of `tirion providers list --json` output against configured models. */
export function checkTirionProvidersJson(config: NightshiftConfig, rawJson: string): PreflightCheck {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { name: "tirion-profiles", ok: false, detail: "tirion providers list --json returned invalid JSON" };
  }
  const data = (parsed as { data?: unknown })?.data;
  if (!Array.isArray(data)) {
    return { name: "tirion-profiles", ok: false, detail: "tirion providers list --json missing data array" };
  }
  const configured = new Set<string>();
  for (const entry of data) {
    if (typeof entry !== "object" || entry === null) continue;
    const rec = entry as Record<string, unknown>;
    if (rec["configured"] !== true) continue;
    if (typeof rec["provider_profile"] === "string" && rec["provider_profile"].trim() !== "") {
      configured.add(rec["provider_profile"].trim());
    }
    if (typeof rec["name"] === "string" && rec["name"].trim() !== "") {
      configured.add(rec["name"].trim());
    }
  }
  const requiredModels: [string, { profile: string; model: string }][] = [
    ...Object.entries(config.models.agents),
    ["fallback", config.models.fallback],
  ];
  const unconfigured = requiredModels
    .filter(([, choice]) => !configured.has(choice.profile))
    .map(([agent, choice]) => `${agent} (${choice.profile}/${choice.model})`);
  if (unconfigured.length > 0) {
    return {
      name: "tirion-profiles",
      ok: false,
      detail: `unconfigured Tirion provider profile(s): ${unconfigured.join(", ")}`,
    };
  }
  const summary = requiredModels.map(([agent, choice]) => `${agent}=${choice.profile}/${choice.model}`).join(", ");
  return { name: "tirion-profiles", ok: true, detail: `all ${requiredModels.length} model profile(s) configured (${summary})` };
}

async function checkTirionProfiles(
  config: NightshiftConfig,
  tirionBin: string,
  env: Readonly<Record<string, string | undefined>>,
  runCmd: NonNullable<PreflightDeps["runCmd"]>,
): Promise<PreflightCheck> {
  try {
    const res = await runCmd(tirionBin, ["providers", "list", "--json"], {
      env: tirionEnv(env as NodeJS.ProcessEnv),
      timeoutMs: DEFAULT_PREFLIGHT_HTTP_TIMEOUT_MS,
    });
    if (res.code !== 0) {
      const detail = res.stderr.trim() || res.stdout.trim() || `exit ${res.code}`;
      return { name: "tirion-profiles", ok: false, detail: `tirion providers list failed: ${detail.slice(0, 200)}` };
    }
    return checkTirionProvidersJson(config, res.stdout);
  } catch (error) {
    return { name: "tirion-profiles", ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
}

/** One real, read-only sweep of a repo, as the night does it; says what it found or what is wrong. */
async function checkSweep(repo: RepoConfig, sonar: SonarClient): Promise<{ ok: boolean; detail: string }> {
  try {
    const { issues, measures } = await sonar.sweep(repo.sonarProjectKey);
    const { eligible, leftOut } = filterIssues(issues, repo.issues);
    const usable = eligible.filter((issue) => !isExcludedIssuePath(issue.path)).length;
    const found = `${issues.length} open, ${leftOut} left out by the issues filter`;
    if (usable === 0) return { ok: false, detail: `${repo.name}: sweep found no eligible issues (${found})` };
    return { ok: true, detail: `${repo.name}: ${usable} eligible issue(s) (${found}; metrics: ${measures.metricSet})` };
  } catch (error) {
    return { ok: false, detail: `${repo.name}: sweep failed: ${error instanceof Error ? error.message : String(error)}` };
  }
}

async function checkSonarAccess(
  config: NightshiftConfig,
  env: Readonly<Record<string, string | undefined>>,
  sonarFetch: SonarFetch | undefined,
): Promise<PreflightCheck> {
  if (config.repos.length === 0) {
    return { name: "sonar", ok: false, detail: "no repos configured in nightshift.yaml" };
  }
  let sonarCfg;
  try {
    sonarCfg = loadSonarConfig(env);
  } catch (error) {
    return { name: "sonar", ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
  const http = createSonarHttp(sonarCfg, sonarFetch, { timeoutMs: DEFAULT_PREFLIGHT_HTTP_TIMEOUT_MS });
  try {
    const auth = (await http.get("api/authentication/validate")) as { valid?: unknown };
    if (auth?.valid !== true) {
      return { name: "sonar", ok: false, detail: "SONAR_TOKEN failed authentication validation" };
    }
    // The sweeps get the night's own HTTP timeout, not the short preflight one.
    const sonar = createSonarClient({ http: createSonarHttp(sonarCfg, sonarFetch), organization: sonarCfg.organization });
    const sweeps: { ok: boolean; detail: string }[] = [];
    for (const repo of config.repos) sweeps.push(await checkSweep(repo, sonar));
    const failed = sweeps.filter((sweep) => !sweep.ok);
    if (failed.length > 0) return { name: "sonar", ok: false, detail: failed.map((sweep) => sweep.detail).join("; ") };
    return {
      name: "sonar",
      ok: true,
      detail: `authenticated (${sonarCfg.organization}); swept ${sweeps.map((sweep) => sweep.detail).join("; ")}`,
    };
  } catch (error) {
    return { name: "sonar", ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
}

function checkOAuthScopes(scopesHeader: string | null, isPrivate: boolean): string | undefined {
  if (scopesHeader === null || scopesHeader.trim() === "") return undefined;
  const scopes = new Set(scopesHeader.split(",").map((s) => s.trim()).filter(Boolean));
  if (scopes.has("repo")) return undefined;
  if (!isPrivate && scopes.has("public_repo")) return undefined;
  return `GITHUB_TOKEN scopes (${[...scopes].join(", ")}) lack repo access needed to push and open PRs`;
}

async function checkSingleFork(
  repo: RepoConfig,
  apiBase: string,
  token: string,
  gitBinPath: string,
  env: Readonly<Record<string, string | undefined>>,
  fetchImpl: PreflightHttpFetch,
  runCmd: NonNullable<PreflightDeps["runCmd"]>,
): Promise<string | undefined> {
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  const repoResp = await fetchImpl(`${apiBase}/repos/${repo.fork}`, {
    method: "GET",
    headers,
    signal: AbortSignal.timeout(DEFAULT_PREFLIGHT_HTTP_TIMEOUT_MS),
  });
  const repoBody = await repoResp.text();
  if (!repoResp.ok) {
    return `${repo.name} (${repo.fork}): GET repo answered ${repoResp.status}: ${githubErrorDetail(repoBody, token)}`;
  }
  const repoJson = JSON.parse(repoBody) as {
    archived?: unknown;
    private?: unknown;
    default_branch?: unknown;
    permissions?: { push?: unknown };
  };
  if (repoJson.archived === true) {
    return `${repo.name} (${repo.fork}): repository is archived`;
  }
  if (repoJson.permissions?.push !== true) {
    return `${repo.name} (${repo.fork}): GITHUB_TOKEN does not have push permission`;
  }
  if (typeof repoJson.default_branch === "string" && repoJson.default_branch !== repo.defaultBranch) {
    return `${repo.name} (${repo.fork}): GitHub default_branch is "${repoJson.default_branch}", expected "${repo.defaultBranch}"`;
  }
  const scopeError = checkOAuthScopes(repoResp.headers?.get("x-oauth-scopes") ?? null, repoJson.private === true);
  if (scopeError !== undefined) return `${repo.name} (${repo.fork}): ${scopeError}`;

  const pullsResp = await fetchImpl(`${apiBase}/repos/${repo.fork}/pulls?state=open&per_page=1`, {
    method: "GET",
    headers,
    signal: AbortSignal.timeout(DEFAULT_PREFLIGHT_HTTP_TIMEOUT_MS),
  });
  const pullsBody = await pullsResp.text();
  if (!pullsResp.ok) {
    return `${repo.name} (${repo.fork}): GET pulls answered ${pullsResp.status}: ${githubErrorDetail(pullsBody, token)}`;
  }

  const lsRemote = await runCmd(
    gitBinPath,
    ["ls-remote", "--exit-code", "--heads", repo.cloneUrl, `refs/heads/${repo.defaultBranch}`],
    {
      env: {
        ...tirionEnv(env as NodeJS.ProcessEnv),
        GIT_TERMINAL_PROMPT: "0",
        ...gitAuthEnv(repo.cloneUrl, token),
      },
      timeoutMs: 30_000,
    },
  );
  if (lsRemote.code !== 0) {
    const detail = lsRemote.stderr.split(token).join("***").trim().slice(0, 200);
    return `${repo.name} (${repo.fork}): git ls-remote failed for ${repo.defaultBranch} (exit ${lsRemote.code}): ${detail}`;
  }
  return undefined;
}

async function checkGithubAccess(
  config: NightshiftConfig,
  env: Readonly<Record<string, string | undefined>>,
  gitBinPath: string | undefined,
  fetchImpl: PreflightHttpFetch,
  runCmd: NonNullable<PreflightDeps["runCmd"]>,
): Promise<PreflightCheck> {
  if (config.repos.length === 0) {
    return { name: "github", ok: false, detail: "no repos configured in nightshift.yaml" };
  }
  const token = env["GITHUB_TOKEN"]?.trim();
  if (!token) return { name: "github", ok: false, detail: "GITHUB_TOKEN is not set" };
  if (!gitBinPath) return { name: "github", ok: false, detail: "git binary unavailable" };
  const apiBase = trimTrailingSlashes(env["GITHUB_API_URL"]?.trim() || GITHUB_API_URL);
  const problems: string[] = [];
  for (const repo of config.repos) {
    try {
      const problem = await checkSingleFork(repo, apiBase, token, gitBinPath, env, fetchImpl, runCmd);
      if (problem !== undefined) problems.push(problem);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      problems.push(`${repo.name} (${repo.fork}): ${message.split(token).join("***")}`);
    }
  }
  if (problems.length > 0) return { name: "github", ok: false, detail: problems.join("; ") };
  return {
    name: "github",
    ok: true,
    detail: `verified push, PR access, and ${config.repos.length} fork remote(s)`,
  };
}

async function checkRepoTests(
  config: NightshiftConfig,
  dataDir: string,
  env: Readonly<Record<string, string | undefined>>,
  gitBinPath: string | undefined,
  testTimeoutMs: number,
  runCmd: NonNullable<PreflightDeps["runCmd"]>,
  runRepoTests: NonNullable<PreflightDeps["runRepoTests"]>,
  pathExists: (path: string) => boolean,
  ensureCheckout: typeof ensureBaseCheckout,
): Promise<PreflightCheck> {
  if (config.repos.length === 0) {
    return { name: "repo-tests", ok: false, detail: "no repos configured in nightshift.yaml" };
  }
  if (!gitBinPath) return { name: "repo-tests", ok: false, detail: "git binary unavailable" };
  const token = env["GITHUB_TOKEN"]?.trim();
  const problems: string[] = [];
  const created: string[] = [];
  for (const repo of config.repos) {
    const baseCheckout = join(dataDir, "repos", safeId(repo.name));
    const useBaseCheckout =
      repo.installCommand !== undefined || (repo.packages?.length ?? 0) > 0 || pathExists(join(baseCheckout, ".git"));
    if (useBaseCheckout) {
      try {
        const missing = !pathExists(join(baseCheckout, ".git"));
        if (missing) {
          const install = repo.installCommand === undefined ? undefined : { command: repo.installCommand, timeoutMs: repo.installTimeoutMs };
          await ensureCheckout(baseCheckout, repo.defaultBranch, { remoteUrl: repo.cloneUrl, token, cloneTimeoutMs: repo.cloneTimeoutMs }, install);
          created.push(repo.name);
        }
        const branchRes = await runCmd(gitBinPath, ["-C", baseCheckout, "rev-parse", "--abbrev-ref", "HEAD"], {
          env: tirionEnv(env as NodeJS.ProcessEnv),
          timeoutMs: 15_000,
        });
        const branch = branchRes.stdout.trim();
        if (branchRes.code !== 0 || branch !== repo.defaultBranch) {
          problems.push(`${repo.name}: base checkout at ${baseCheckout} is on "${branch || "unknown"}", expected ${repo.defaultBranch}`);
          continue;
        }
        if (repo.installCommand !== undefined && !missing) {
          const installRes = await runCmd("/bin/sh", ["-c", repo.installCommand], {
            cwd: baseCheckout,
            env: tirionEnv(env as NodeJS.ProcessEnv),
            timeoutMs: repo.installTimeoutMs,
          });
          if (installRes.code !== 0) {
            const detail = (installRes.stderr || installRes.stdout).trim().slice(0, 200);
            problems.push(`${repo.name}: install failed (exit ${installRes.code})${detail ? `: ${detail}` : ""}`);
            continue;
          }
        }
        const cmd = repo.preflightTestCommand ?? repo.packages[0]?.commands[0] ?? repo.testCommand;
        const testRun = await runRepoTests(baseCheckout, cmd, Math.max(testTimeoutMs, repo.testTimeoutMs));
        if (!testRun.passed) {
          problems.push(`${repo.name}: ${cmd} exited ${testRun.exitCode}`);
        }
        if (repo.map !== undefined) {
          for (const mapPath of [...repo.map.files, ...repo.map.modules]) {
            if (!pathExists(join(baseCheckout, mapPath))) {
              problems.push(`${repo.name}: configured map path does not exist: ${mapPath}`);
            }
          }
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        problems.push(`${repo.name}: ${redactToken(message, token)}`);
      }
      continue;
    }

    const scratch = mkdtempSync(join(tmpdir(), "nightshift-preflight-"));
    const cloneDir = join(scratch, "repo");
    try {
      const cloned = await runCmd(
        gitBinPath,
        ["clone", "--quiet", "--branch", repo.defaultBranch, "--single-branch", "--no-tags", "--depth", "1", repo.cloneUrl, cloneDir],
        {
          env: {
            ...tirionEnv(env as NodeJS.ProcessEnv),
            GIT_TERMINAL_PROMPT: "0",
            ...gitAuthEnv(repo.cloneUrl, token),
          },
          timeoutMs: repo.cloneTimeoutMs,
        },
      );
      if (cloned.code !== 0) {
        const stderr = token ? cloned.stderr.split(token).join("***") : cloned.stderr;
        problems.push(`${repo.name}: fresh clone of ${repo.defaultBranch} failed (exit ${cloned.code}): ${stderr.trim().slice(0, 200)}`);
        continue;
      }
      const testRun = await runRepoTests(cloneDir, repo.testCommand, testTimeoutMs);
      if (!testRun.passed) {
        problems.push(`${repo.name}: testCommand exited ${testRun.exitCode}`);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      problems.push(`${repo.name}: ${token ? message.split(token).join("***") : message}`);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }
  if (problems.length > 0) return { name: "repo-tests", ok: false, detail: problems.join("; ") };
  return {
    name: "repo-tests",
    ok: true,
    detail: `${config.repos.length} repo(s) passed preflight checkout, install, and tests${created.length === 0 ? "" : `; created base checkout for ${created.join(", ")}`}`,
  };
}

/** Checks that `OMEGA_HOME` (or `~/.omega`) is writable without leaving persistent files behind. */
export function checkOmegaHomeWritable(env: Readonly<Record<string, string | undefined>>, homeDir: string = homedir()): PreflightCheck {
  const omegaHome = env["OMEGA_HOME"]?.trim() || join(homeDir, ".omega");
  try {
    if (existsSync(omegaHome)) {
      if (!statSync(omegaHome).isDirectory()) {
        return { name: "omega-home", ok: false, detail: `${omegaHome} exists and is not a directory` };
      }
      const probe = join(omegaHome, `.nightshift-preflight-${process.pid}-${Date.now()}`);
      try {
        writeFileSync(probe, "");
      } finally {
        rmSync(probe, { force: true });
      }
      return { name: "omega-home", ok: true, detail: `${omegaHome} is writable` };
    }
    let ancestor = dirname(omegaHome);
    while (!existsSync(ancestor)) {
      const next = dirname(ancestor);
      if (next === ancestor) break;
      ancestor = next;
    }
    if (!existsSync(ancestor) || !statSync(ancestor).isDirectory()) {
      return { name: "omega-home", ok: false, detail: `no existing parent directory for ${omegaHome}` };
    }
    accessSync(ancestor, constants.W_OK | constants.X_OK);
    return { name: "omega-home", ok: true, detail: `${omegaHome} can be created (parent ${ancestor} is writable)` };
  } catch (error) {
    return {
      name: "omega-home",
      ok: false,
      detail: `${omegaHome} is not writable: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

export function checkDiskSpace(targetPath: string, minFreeBytes: number, getFreeBytes: (path: string) => number = realFreeBytesAt): PreflightCheck {
  try {
    const free = getFreeBytes(targetPath);
    const gib = (bytes: number) => (bytes / (1024 * 1024 * 1024)).toFixed(2);
    if (free < minFreeBytes) {
      return { name: "disk-space", ok: false, detail: `only ${gib(free)} GiB free at ${targetPath}, need at least ${gib(minFreeBytes)} GiB` };
    }
    return { name: "disk-space", ok: true, detail: `${gib(free)} GiB free at ${targetPath} (minimum ${gib(minFreeBytes)} GiB)` };
  } catch (error) {
    return { name: "disk-space", ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
}

export function formatPreflightReport(checks: readonly PreflightCheck[]): string {
  const lines = checks.map((c) => `${c.ok ? "PASS" : "FAIL"} [${c.name}]: ${c.detail}`);
  const failed = checks.filter((c) => !c.ok);
  lines.push(
    failed.length === 0
      ? `PREFLIGHT PASS (${checks.length}/${checks.length} checks passed)`
      : `PREFLIGHT FAIL (${failed.length}/${checks.length} check(s) failed: ${failed.map((f) => f.name).join(", ")})`,
  );
  return lines.join("\n");
}

/**
 * Runs all preflight checks without modifying GitHub, SonarQube, or Omega stores. The only thing it
 * creates is a missing base checkout under the data dir.
 */
export async function runPreflight(args: PreflightArgs, deps: PreflightDeps = {}): Promise<PreflightResult> {
  const env = deps.env ?? process.env;
  const runCmd = deps.runCmd ?? runCommand;
  const runRepoTests = deps.runRepoTests ?? runTests;
  const githubFetch = deps.githubFetch ?? realGithubFetch;
  const gitResolver = deps.checkGitBin ?? resolveGitBin;
  const configExists = deps.configExists ?? existsSync;
  const loadConfig = deps.loadConfig ?? loadNightshiftConfig;

  let gitBinPath: string | undefined;
  try {
    gitBinPath = gitResolver(env);
  } catch {
    gitBinPath = undefined;
  }

  const envCheck = checkRequiredEnv(env, gitResolver);

  let configCheck: PreflightCheck;
  let config: NightshiftConfig | undefined;
  if (!configExists(args.configPath)) {
    configCheck = { name: "config", ok: false, detail: `missing config file: ${args.configPath}` };
  } else {
    try {
      config = loadConfig(args.configPath);
      if (config.repos.length === 0) {
        configCheck = { name: "config", ok: false, detail: `${args.configPath}: no repos configured` };
      } else {
        configCheck = {
          name: "config",
          ok: true,
          detail:
            `${args.configPath}: ${config.repos.length} repo(s), top_issues=${config.sonarFix.topIssues}, ` +
            `max_tirion_runs=${config.budget.maxTirionRunsPerNight}, fallback=${describeModel(config.models.fallback)}, ` +
            `max_fallback_runs=${config.budget.maxFallbackRunsPerNight}`,
        };
      }
    } catch (error) {
      configCheck = { name: "config", ok: false, detail: error instanceof Error ? error.message : String(error) };
    }
  }

  const effectiveConfig = config;
  const tirionCheck =
    effectiveConfig === undefined
      ? { name: "tirion-profiles", ok: false, detail: "skipped because config failed to load" }
      : await checkTirionProfiles(effectiveConfig, args.tirionBin, env, runCmd);

  const sonarCheck =
    effectiveConfig === undefined
      ? { name: "sonar", ok: false, detail: "skipped because config failed to load" }
      : await checkSonarAccess(effectiveConfig, env, deps.sonarFetch);

  const githubCheck =
    effectiveConfig === undefined
      ? { name: "github", ok: false, detail: "skipped because config failed to load" }
      : await checkGithubAccess(effectiveConfig, env, gitBinPath, githubFetch, runCmd);

  const testsCheck =
    effectiveConfig === undefined
      ? { name: "repo-tests", ok: false, detail: "skipped because config failed to load" }
      : await checkRepoTests(
          effectiveConfig,
          args.dataDir,
          env,
          gitBinPath,
          args.testTimeoutMs,
          runCmd,
          runRepoTests,
          deps.pathExists ?? existsSync,
          deps.ensureCheckout ?? ensureBaseCheckout,
        );

  const omegaCheck = checkOmegaHomeWritable(env, deps.homeDir);
  const diskCheck = checkDiskSpace(args.dataDir, args.minFreeBytes, deps.freeBytesAt);

  const checks = [envCheck, configCheck, tirionCheck, sonarCheck, githubCheck, testsCheck, omegaCheck, diskCheck];
  const ok = checks.every((c) => c.ok);
  return { ok, checks, report: formatPreflightReport(checks) };
}
