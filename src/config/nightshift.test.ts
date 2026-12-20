import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { tempDir } from "../test-helpers.js";
import { DEFAULT_CONFIG, describeModel, loadNightshiftConfig, modelFor, parseNightshiftConfig, parseNightshiftYaml, repoNamed } from "./nightshift.js";

const REPO_CONFIG = fileURLToPath(new URL("../../nightshift.yaml", import.meta.url));

describe("repos, sonar_fix and budget", () => {
  const repo = { name: "shop", fork: "acme/shop", sonarProjectKey: "acme_shop", testCommand: "npm test", defaultBranch: "main" };

  it("reads repos with a default clone URL, and the fix and budget settings", () => {
    const config = parseNightshiftConfig({ repos: [repo, { ...repo, name: "b", cloneUrl: " /tmp/fork.git " }], sonar_fix: { top_issues: 3, max_repair_rounds: 0 }, budget: { max_tirion_runs_per_night: 7 } });
    expect(config.repos).toEqual([{ ...repo, cloneUrl: "https://github.com/acme/shop.git" }, { ...repo, name: "b", cloneUrl: "/tmp/fork.git" }]);
    expect(config.sonarFix).toEqual({ topIssues: 3, maxRepairRounds: 0 });
    expect(config.budget).toEqual({ maxTirionRunsPerNight: 7 });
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
    expect(bad([repo, repo])).toThrow('repos: duplicate name "shop"');
  });

  it("names a bad count or section", () => {
    expect(() => parseNightshiftConfig({ sonar_fix: { top_issues: 0 } })).toThrow("sonar_fix.top_issues must be an integer >= 1");
    expect(() => parseNightshiftConfig({ sonar_fix: { max_repair_rounds: 1.5 } })).toThrow("sonar_fix.max_repair_rounds must be an integer >= 0");
    expect(() => parseNightshiftConfig({ budget: { max_tirion_runs_per_night: -1 } })).toThrow("budget.max_tirion_runs_per_night must be an integer >= 0");
    expect(() => parseNightshiftConfig({ budget: [] })).toThrow("budget must be a mapping");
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

describe("loadNightshiftConfig", () => {
  it("the repo's nightshift.yaml holds the documented models and limits", () => {
    expect(loadNightshiftConfig(REPO_CONFIG)).toEqual(DEFAULT_CONFIG);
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
