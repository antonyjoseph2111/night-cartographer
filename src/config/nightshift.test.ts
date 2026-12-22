import { existsSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { filterIssues } from "../sonar/issue-filter.js";
import { tempDir } from "../test-helpers.js";
import {
  normalizePathPrefix,
  DEFAULT_CLONE_TIMEOUT_MS,
  DEFAULT_CONFIG,
  DEFAULT_GATE_TIMEOUT_MS,
  DEFAULT_INSTALL_TIMEOUT_MS,
  DEFAULT_MAX_IN_FLIGHT_PRS,
  DEFAULT_MAX_MAP_RUNS,
  DEFAULT_TEST_TIMEOUT_MS,
  describeModel,
  loadNightshiftConfig,
  modelFor,
  parseNightshiftConfig,
  parseNightshiftYaml,
  repoNamed,
  selectPackageTests,
  testPromptCommandForIssue,
} from "./nightshift.js";

const REPO_CONFIG = fileURLToPath(new URL("../../nightshift.yaml", import.meta.url));

describe("repos, sonar_fix and budget", () => {
  const repo = { name: "shop", fork: "acme/shop", sonarProjectKey: "acme_shop", testCommand: "npm test", defaultBranch: "main" };
  const defaults = {
    owner: "acme",
    repo: "shop",
    base: "main",
    packages: [],
    cloneTimeoutMs: DEFAULT_CLONE_TIMEOUT_MS,
    installTimeoutMs: DEFAULT_INSTALL_TIMEOUT_MS,
    testTimeoutMs: DEFAULT_TEST_TIMEOUT_MS,
    gateTimeoutMs: DEFAULT_GATE_TIMEOUT_MS,
    maxInFlightPrs: DEFAULT_MAX_IN_FLIGHT_PRS,
  };

  it("reads repos with a default clone URL, and the fix and budget settings", () => {
    const config = parseNightshiftConfig({ repos: [repo, { ...repo, name: "b", cloneUrl: " /tmp/fork.git " }], sonar_fix: { top_issues: 3, max_repair_rounds: 0 }, budget: { max_tirion_runs_per_night: 7, max_fallback_runs_per_night: 4 } });
    expect(config.repos).toEqual([
      { ...repo, ...defaults, cloneUrl: "https://github.com/acme/shop.git" },
      { ...repo, ...defaults, name: "b", cloneUrl: "/tmp/fork.git" },
    ]);
    expect(config.sonarFix).toEqual({ topIssues: 3, maxRepairRounds: 0 });
    expect(config.budget).toEqual({ maxTirionRunsPerNight: 7, maxFallbackRunsPerNight: 4 });
    expect(repoNamed(config, "b").name).toBe("b");
    expect(() => repoNamed(config, "zz")).toThrow('no repo named "zz" in nightshift.yaml repos');
  });

  it("names the bad repo field", () => {
    const bad = (repos: unknown) => () => parseNightshiftConfig({ repos });
    expect(bad({})).toThrow("repos must be a list");
    expect(bad(["x"])).toThrow("repos[0] must be a mapping");
    expect(bad([{ ...repo, testCommand: "" }])).toThrow("repos[0].testCommand must be a non-blank string");
    expect(bad([{ ...repo, fork: "acme" }])).toThrow('repos[0].fork must look like owner/repo, got "acme"');
    expect(bad([{ ...repo, fork: "a/b/c" }])).toThrow("must look like owner/repo");
    expect(bad([{ ...repo, cloneUrl: 3 }])).toThrow("repos[0].cloneUrl must be a non-blank string");
    expect(bad([{ ...repo, owner: "other" }])).toThrow('repos[0].owner "other" does not match fork "acme/shop"');
    expect(bad([{ ...repo, repo: "other" }])).toThrow('repos[0].repo "other" does not match fork "acme/shop"');
    expect(bad([{ ...repo, base: "master" }])).toThrow('repos[0].base "master" does not match defaultBranch "main"');
    expect(bad([{ ...repo, cloneUrl: "https://github.com/upstream/shop.git" }])).toThrow('targets "upstream/shop", expected fork "acme/shop"');
    expect(bad([{ ...repo, maxInFlightPrs: 0 }])).toThrow("repos[0].maxInFlightPrs must be an integer >= 1");
    expect(bad([{ ...repo, cloneTimeoutMinutes: 0 }])).toThrow("repos[0].cloneTimeoutMinutes must be a positive number of minutes");
    expect(bad([{ ...repo, gateTimeoutMinutes: -1 }])).toThrow("repos[0].gateTimeoutMinutes must be a positive number of minutes");
    expect(bad([{ ...repo, packages: { "": { commands: ["x"] } } }])).toThrow("package prefix must be non-blank");
    expect(bad([{ ...repo, packages: { "packages/a": { commands: [] } } }])).toThrow("commands must not be empty");
    expect(bad([repo, repo])).toThrow('repos: duplicate name "shop"');
  });

  it("reads the issues path filter and refuses one that would not do what it says", () => {
    const issues = { include: ["src/**/*.ts"], exclude: ["**/migrations/**"] };
    const parse = (value: unknown) => parseNightshiftConfig({ repos: [{ ...repo, issues: value }] }).repos[0]?.issues;
    expect(parse(issues)).toEqual(issues);
    expect(parse({ exclude: [" a "] })).toEqual({ exclude: ["a"] });
    expect(parse(null)).toBeUndefined();
    expect(() => parse(["src"])).toThrow("repos[0].issues must be a mapping with include and/or exclude");
    expect(() => parse({ excludes: ["a"] })).toThrow("repos[0].issues.excludes is not a setting; use include or exclude");
    expect(() => parse({ include: [] })).toThrow("repos[0].issues.include must be a non-empty list of path globs");
    expect(() => parse({ include: "src/**" })).toThrow("must be a non-empty list");
    expect(() => parse({ exclude: [""] })).toThrow("repos[0].issues.exclude entries must be non-blank strings");
    expect(() => parse({ include: ["a.{ts"] })).toThrow('repos[0].issues.include: glob "a.{ts" has an unclosed {');
  });

  it("parses explicit owner/repo/base, per-package commands, typechecks, and timeouts", () => {
    const config = parseNightshiftConfig({
      repos: [
        {
          name: "actual",
          owner: "antonyjoseph2111",
          repo: "actual",
          base: "master",
          sonarProjectKey: "antonyjoseph2111_actual",
          installCommand: "corepack yarn install --immutable",
          preflightTestCommand: "yarn workspace @actual-app/sync-server test",
          testCommand: "yarn test",
          installTimeoutMinutes: 12,
          cloneTimeoutMinutes: 40,
          testTimeoutMinutes: 20,
          gateTimeoutMinutes: 35,
          maxInFlightPrs: 6,
          packages: {
            "./packages/loot-core/": {
              commands: ["yarn workspace @actual-app/core test:node", "yarn workspace @actual-app/core test:web"],
              typecheck: "yarn workspace @actual-app/core typecheck",
              timeoutMinutes: 15,
            },
            "packages/sync-server": {
              commands: "yarn workspace @actual-app/sync-server test",
            },
          },
        },
      ],
    });
    const actual = repoNamed(config, "actual");
    expect(actual).toMatchObject({
      owner: "antonyjoseph2111",
      repo: "actual",
      fork: "antonyjoseph2111/actual",
      base: "master",
      defaultBranch: "master",
      cloneUrl: "https://github.com/antonyjoseph2111/actual.git",
      installCommand: "corepack yarn install --immutable",
      preflightTestCommand: "yarn workspace @actual-app/sync-server test",
      installTimeoutMs: 12 * 60_000,
      cloneTimeoutMs: 40 * 60_000,
      testTimeoutMs: 20 * 60_000,
      gateTimeoutMs: 35 * 60_000,
      maxInFlightPrs: 6,
    });
    expect(actual.packages).toEqual([
      {
        prefix: "packages/loot-core",
        commands: ["yarn workspace @actual-app/core test:node", "yarn workspace @actual-app/core test:web"],
        typecheck: "yarn workspace @actual-app/core typecheck",
        timeoutMs: 15 * 60_000,
      },
      {
        prefix: "packages/sync-server",
        commands: ["yarn workspace @actual-app/sync-server test"],
      },
    ]);
  });

  it("selectPackageTests maps touched paths to package commands + typechecks, or falls back to default", () => {
    const config = parseNightshiftConfig({
      repos: [
        {
          name: "actual",
          fork: "antonyjoseph2111/actual",
          sonarProjectKey: "antonyjoseph2111_actual",
          defaultBranch: "master",
          testCommand: "yarn test",
          testTimeoutMinutes: 20,
          packages: {
            "packages/loot-core": {
              commands: ["yarn core:node", "yarn core:web"],
              typecheck: "yarn core:tc",
              timeoutMinutes: 15,
            },
            "packages/sync-server": {
              commands: ["yarn server:test"],
            },
          },
        },
      ],
    });
    const actual = repoNamed(config, "actual");

    expect(selectPackageTests(actual, ["packages/loot-core/src/a.ts"]).commands).toEqual([
      { command: "yarn core:tc", timeoutMs: 15 * 60_000 },
      { command: "yarn core:node", timeoutMs: 15 * 60_000 },
      { command: "yarn core:web", timeoutMs: 15 * 60_000 },
    ]);
    expect(selectPackageTests(actual, ["packages/loot-core/src/a.ts", "packages/sync-server/src/b.ts"]).commands).toEqual([
      { command: "yarn core:tc", timeoutMs: 15 * 60_000 },
      { command: "yarn core:node", timeoutMs: 15 * 60_000 },
      { command: "yarn core:web", timeoutMs: 15 * 60_000 },
      { command: "yarn server:test", timeoutMs: 20 * 60_000 },
    ]);
    // Prefix boundary: packages/loot-core-extra must NOT match packages/loot-core
    expect(selectPackageTests(actual, ["packages/loot-core-extra/src/a.ts"]).commands).toEqual([
      { command: "yarn test", timeoutMs: 20 * 60_000 },
    ]);
    expect(selectPackageTests(actual, ["README.md"]).commands).toEqual([
      { command: "yarn test", timeoutMs: 20 * 60_000 },
    ]);
    expect(testPromptCommandForIssue(actual, "packages/loot-core/src/a.ts")).toBe("yarn core:tc && yarn core:node && yarn core:web");
    expect(testPromptCommandForIssue(actual, "README.md")).toBe("yarn test");
  });

  it("names a bad count or section", () => {
    expect(() => parseNightshiftConfig({ sonar_fix: { top_issues: 0 } })).toThrow("sonar_fix.top_issues must be an integer >= 1");
    expect(() => parseNightshiftConfig({ sonar_fix: { max_repair_rounds: 1.5 } })).toThrow("sonar_fix.max_repair_rounds must be an integer >= 0");
    expect(() => parseNightshiftConfig({ budget: { max_tirion_runs_per_night: -1 } })).toThrow("budget.max_tirion_runs_per_night must be an integer >= 0");
    expect(() => parseNightshiftConfig({ budget: { max_fallback_runs_per_night: -1 } })).toThrow("budget.max_fallback_runs_per_night must be an integer >= 0");
    expect(() => parseNightshiftConfig({ budget: [] })).toThrow("budget must be a mapping");
  });

  it("reads sonar_fix.skip_issues_file as a path relative to the directory of nightshift.yaml", () => {
    expect(DEFAULT_CONFIG.sonarFix.skipIssuesFile).toBeUndefined();
    expect(parseNightshiftConfig({ sonar_fix: { skip_issues_file: "./skip-issues.txt" } }).sonarFix.skipIssuesFile).toBe("skip-issues.txt");
    const dir = tempDir();
    const file = join(dir, "nightshift.yaml");
    writeFileSync(file, "sonar_fix:\n  skip_issues_file: lists/skip.txt\n");
    expect(loadNightshiftConfig(file).sonarFix.skipIssuesFile).toBe(join(dir, "lists", "skip.txt"));
    for (const bad of ["/etc/passwd", "../skip", "", 3]) {
      expect(() => parseNightshiftConfig({ sonar_fix: { skip_issues_file: bad } })).toThrow("sonar_fix.skip_issues_file must be a path inside the repo");
    }
  });

  it("parses per-repo docs.files, docs.modules and budget.max_map_runs_per_night (default 20)", () => {
    const cfg = parseNightshiftConfig({
      repos: [{ ...repo, docs: { files: ["./README.md"], modules: ["src/a.ts/"] } }],
    });
    expect(cfg.repos[0]?.map).toEqual({ files: ["README.md"], modules: ["src/a.ts"], maxRunsPerNight: DEFAULT_MAX_MAP_RUNS });
    expect(DEFAULT_MAX_MAP_RUNS).toBe(20);

    const custom = parseNightshiftConfig({
      repos: [{ ...repo, docs: { files: ["AGENTS.md"], modules: [] }, budget: { max_map_runs_per_night: 7 } }],
    });
    expect(custom.repos[0]?.map).toEqual({ files: ["AGENTS.md"], modules: [], maxRunsPerNight: 7 });

    expect(() => parseNightshiftConfig({ repos: [{ ...repo, docs: { nope: [] } }] })).toThrow("repos[0].docs takes only files, modules");
    expect(() => parseNightshiftConfig({ repos: [{ ...repo, docs: { files: ["../etc/passwd"] } }] })).toThrow("must be paths inside the repo");
    expect(() => parseNightshiftConfig({ repos: [{ ...repo, budget: { max_map_runs_per_night: -1 } }] })).toThrow("max_map_runs_per_night must be an integer >= 0");
  });
});

describe("parseNightshiftYaml", () => {
  it("reads models and limits", () => {
    const config = parseNightshiftYaml(`
models:
  fixer: { profile: claude-plan, model: opus }
  prover: { profile: openai, model: gpt }
  fallback: { profile: ollama, model: llama }
limits:
  max_wait_minutes: 30
  default_wait_minutes: 5
`);
    expect(config.models.agents["fixer"]).toEqual({ profile: "claude-plan", model: "opus" });
    expect(config.models.agents["prover"]).toEqual({ profile: "openai", model: "gpt" });
    expect(config.models.agents["mapper"]).toEqual({ profile: "claude-plan", model: "claude-haiku-5-5" });
    expect(config.models.fallback).toEqual({ profile: "ollama", model: "llama" });
    expect(config.limits).toEqual({ maxWaitMs: 30 * 60_000, defaultWaitMs: 5 * 60_000 });
  });

  it("keeps the defaults for an empty file or missing sections", () => {
    expect(parseNightshiftYaml("")).toEqual(DEFAULT_CONFIG);
    expect(parseNightshiftYaml("repos: []\nmodels:\nlimits:\n")).toEqual(DEFAULT_CONFIG);
    expect(parseNightshiftYaml("limits: { max_wait_minutes: 60 }").limits).toEqual({ maxWaitMs: 3_600_000, defaultWaitMs: 900_000 });
  });

  it("names the bad key and the file", () => {
    expect(() => parseNightshiftYaml("models: { fixer: sonnet }", "x.yaml")).toThrow("x.yaml: models.fixer must be a mapping with profile and model");
    expect(() => parseNightshiftYaml("models: { fixer: { model: m } }")).toThrow("models.fixer.profile must be a non-blank string");
    expect(() => parseNightshiftYaml("models: { fixer: { profile: p, model: ' ' } }")).toThrow("models.fixer.model must be a non-blank string");
    expect(() => parseNightshiftYaml("models: [a]")).toThrow("models must be a mapping of agent name to { profile, model }");
    expect(() => parseNightshiftYaml("limits: 3")).toThrow("limits must be a mapping");
    expect(() => parseNightshiftYaml("limits: { max_wait_minutes: 0 }")).toThrow("limits.max_wait_minutes must be a positive number of minutes");
    expect(() => parseNightshiftYaml("limits: { default_wait_minutes: soon }")).toThrow("limits.default_wait_minutes must be");
    expect(() => parseNightshiftYaml("- a")).toThrow("nightshift.yaml: nightshift.yaml must be a mapping");
    expect(() => parseNightshiftYaml("models: {")).toThrow(/^nightshift\.yaml: /);
  });

  it("reports a non-Error throw", () => {
    expect(() => parseNightshiftConfig({ models: { get fixer(): never { throw "boom"; } } })).toThrow("boom");
  });
});

describe("normalizePathPrefix", () => {
  it("strips a leading ./ and any trailing slashes", () => {
    expect(normalizePathPrefix(" ./packages/sync-server// ")).toBe("packages/sync-server");
    expect(normalizePathPrefix("a//b")).toBe("a//b");
    expect(normalizePathPrefix("///")).toBe("");
  });
});

describe("loadNightshiftConfig", () => {
  it("the repo's nightshift.yaml holds the documented models, limits, and actual monorepo config", () => {
    const cfg = loadNightshiftConfig(REPO_CONFIG);
    expect(cfg.models).toEqual({
      agents: {
        fixer: { profile: "openrouter", model: "z-ai/glm-5.3:free" },
        mapper: { profile: "openrouter", model: "nvidia/nemotron-3.5-lightning:free" },
        verifier: { profile: "openrouter", model: "z-ai/glm-5.3:free" },
        reporter: { profile: "openrouter", model: "nvidia/nemotron-3.5-lightning:free" },
      },
      fallback: { profile: "openrouter", model: "nvidia/nemotron-3-ultra-550b-a55b:free" },
    });
    expect(cfg.limits).toEqual(DEFAULT_CONFIG.limits);
    expect(cfg.sonarFix).toEqual({ ...DEFAULT_CONFIG.sonarFix, skipIssuesFile: join(dirname(REPO_CONFIG), "skip-issues.txt") });
    expect(DEFAULT_CONFIG.sonarFix.skipIssuesFile).toBeUndefined();
    expect(cfg.budget).toEqual(DEFAULT_CONFIG.budget);
    const actual = repoNamed(cfg, "actual");
    expect(actual).toMatchObject({
      owner: "antonyjoseph2111",
      repo: "actual",
      fork: "antonyjoseph2111/actual",
      base: "master",
      defaultBranch: "master",
      sonarProjectKey: "antonyjoseph2111_actual",
      gateTimeoutMs: 30 * 60_000,
      maxInFlightPrs: 4,
    });
    expect(actual.packages.map((p) => p.prefix)).toEqual([
      "packages/loot-core",
      "packages/desktop-client",
      "packages/sync-server",
    ]);
    expect(actual.map).toEqual({
      files: ["AGENTS.md", "packages/docs/docs/contributing/index.md", "packages/docs/docs/config/index.md"],
      modules: [
        "packages/loot-core/src/server/api.ts",
        "packages/loot-core/src/server/aql/compiler.ts",
        "packages/loot-core/src/server/budget/actions.ts",
        "packages/loot-core/src/server/schedules/app.ts",
        "packages/sync-server/src/load-config.ts",
        "packages/sync-server/src/app-sync.ts",
      ],
      maxRunsPerNight: 20,
    });
    const actualCheckout = fileURLToPath(new URL("../../data/repos/actual", import.meta.url));
    if (existsSync(join(actualCheckout, ".git"))) {
      for (const path of [...actual.map!.files, ...actual.map!.modules]) {
        expect([path, existsSync(join(actualCheckout, path))]).toEqual([path, true]);
      }
    }
  });

  it("the actual repo only takes script files of its three packages, never a migration", () => {
    const { issues } = repoNamed(loadNightshiftConfig(REPO_CONFIG), "actual");
    const allowed = (path: string) => filterIssues([{ key: "k", rule: "r", message: "", component: `p:${path}`, path, line: undefined, type: undefined, severity: undefined, impacts: [] }], issues).leftOut === 0;
    for (const path of [
      "packages/loot-core/src/a.ts",
      "packages/desktop-client/src/components/A.tsx",
      "packages/sync-server/src/app.js",
      "packages/desktop-client/a.jsx",
      "packages/loot-core/bin/x.mjs",
      "packages/sync-server/x.cjs",
    ]) expect([path, allowed(path)]).toEqual([path, true]);
    for (const path of [
      "packages/loot-core/migrations/1632571489012_remove_cache.js",
      "packages/sync-server/migrations/1694360000000-create-folders.js",
      "packages/sync-server/src/migrations/deep/x.ts",
      "packages/loot-core/src/a.sql",
      "packages/desktop-client/src/style.css",
      "packages/loot-core-extra/src/a.ts",
      "packages/api/index.ts",
      "Dockerfile",
    ]) expect([path, allowed(path)]).toEqual([path, false]);
  });

  it("reads a file, and falls back to the defaults when there is none", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "n.yaml"), "models: { fixer: { profile: p, model: m } }\n");
    expect(modelFor(loadNightshiftConfig(join(dir, "n.yaml")), "fixer")).toEqual({ profile: "p", model: "m" });
    expect(loadNightshiftConfig(join(dir, "missing.yaml"))).toEqual(DEFAULT_CONFIG);
  });
});

describe("modelFor", () => {
  it("returns the agent's model and refuses an unknown agent", () => {
    expect(describeModel(modelFor(DEFAULT_CONFIG, "fixer"))).toBe("claude-plan/claude-sonnet-5-5");
    expect(() => modelFor(DEFAULT_CONFIG, "poet")).toThrow('no model configured for agent "poet" (nightshift.yaml models.poet)');
  });
});
