import { chmodSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { fixture } from "../../test/fixtures/sonar/fake-fetch.js";
import {
  DEFAULT_CLONE_TIMEOUT_MS,
  DEFAULT_GATE_TIMEOUT_MS,
  DEFAULT_INSTALL_TIMEOUT_MS,
  DEFAULT_MAX_IN_FLIGHT_PRS,
  DEFAULT_TEST_TIMEOUT_MS,
  type NightshiftConfig,
} from "../config/nightshift.js";
import { tempDir } from "../test-helpers.js";
import {
  DEFAULT_MIN_FREE_BYTES,
  checkDiskSpace,
  checkOmegaHomeWritable,
  checkRequiredEnv,
  checkTirionProvidersJson,
  parsePreflightArgs,
  runPreflight,
  type PreflightDeps,
  type PreflightHttpFetch,
} from "./preflight.js";

const SAMPLE_CONFIG: NightshiftConfig = {
  models: {
    agents: {
      fixer: { profile: "claude-plan", model: "claude-sonnet-5-5" },
      mapper: { profile: "claude-plan", model: "claude-haiku-5-5" },
    },
    fallback: { profile: "google", model: "gemini-3.8-flash" },
  },
  limits: { maxWaitMs: 2_700_000, defaultWaitMs: 900_000 },
  repos: [
    {
      name: "shop",
      owner: "acme",
      repo: "shop",
      fork: "acme/shop",
      base: "main",
      sonarProjectKey: "acme_shop",
      testCommand: "npm test",
      defaultBranch: "main",
      cloneUrl: "https://github.com/acme/shop.git",
      packages: [],
      cloneTimeoutMs: DEFAULT_CLONE_TIMEOUT_MS, installTimeoutMs: DEFAULT_INSTALL_TIMEOUT_MS,
      testTimeoutMs: DEFAULT_TEST_TIMEOUT_MS,
      gateTimeoutMs: DEFAULT_GATE_TIMEOUT_MS,
      maxInFlightPrs: DEFAULT_MAX_IN_FLIGHT_PRS,
    },
  ],
  sonarFix: { topIssues: 25, maxRepairRounds: 2 },
  budget: { maxTirionRunsPerNight: 80, maxFallbackRunsPerNight: 10 },
};

const PROVIDERS_JSON = JSON.stringify({
  schema: 1,
  command: "providers.list",
  data: [
    { name: "claude_code", provider_profile: "claude-plan", configured: true },
    { name: "google", provider_profile: "google", configured: true },
  ],
});

function passingDeps(omegaHome: string): PreflightDeps {
  return {
    env: {
      SONAR_TOKEN: "secret-sonar-token",
      SONAR_ORGANIZATION: "acme",
      GITHUB_TOKEN: "secret-gh-token",
      OMEGA_HOME: omegaHome,
    },
    checkGitBin: () => "/usr/bin/git",
    configExists: () => true,
    loadConfig: () => SAMPLE_CONFIG,
    freeBytesAt: () => 30 * 1024 * 1024 * 1024,
    sonarFetch: async (url) => {
      const path = new URL(url).pathname.replace(/^\/+/, "");
      if (path === "api/authentication/validate") return { status: 200, ok: true, text: async () => '{"valid":true}' };
      if (path === "api/issues/search") return { status: 200, ok: true, text: async () => '{"total":1,"issues":[{"key":"A","component":"acme_shop:src/a.ts"}]}' };
      if (path === "api/measures/component_tree" || path === "api/hotspots/search") return { status: 200, ok: true, text: async () => "{}" };
      return { status: 404, ok: false, text: async () => "" };
    },
    githubFetch: async (url) => {
      const path = new URL(url).pathname;
      if (path === "/repos/acme/shop") {
        return {
          status: 200,
          ok: true,
          headers: { get: (h) => (h === "x-oauth-scopes" ? "repo" : null) },
          text: async () => JSON.stringify({ archived: false, private: false, permissions: { push: true } }),
        };
      }
      if (path === "/repos/acme/shop/pulls") {
        return { status: 200, ok: true, text: async () => "[]" };
      }
      return { status: 404, ok: false, text: async () => '{"message":"Not Found"}' };
    },
    runCmd: async (bin, args) => {
      if (args[0] === "providers") return { code: 0, stdout: PROVIDERS_JSON, stderr: "" };
      if (args[0] === "ls-remote") return { code: 0, stdout: "abc refs/heads/main\n", stderr: "" };
      if (args[0] === "clone") {
        const dest = args.at(-1) ?? "";
        mkdirSync(dest, { recursive: true });
        return { code: 0, stdout: "", stderr: "" };
      }
      throw new Error(`unexpected cmd: ${bin} ${args.join(" ")}`);
    },
    runRepoTests: async () => ({ passed: true, exitCode: 0, outputTail: "ok", durationMs: 10 }),
  };
}

describe("parsePreflightArgs", () => {
  it("uses defaults and parses flags", () => {
    expect(DEFAULT_MIN_FREE_BYTES).toBe(25 * 1024 ** 3);
    expect(parsePreflightArgs([])).toEqual({
      configPath: "nightshift.yaml",
      dataDir: ".",
      minFreeBytes: DEFAULT_MIN_FREE_BYTES,
      testTimeoutMs: 15 * 60_000,
      tirionBin: "tirion",
    });
    expect(parsePreflightArgs(["--config", "c.yaml", "--data", "d", "--min-free-gb", "5", "--test-timeout-ms", "1000", "--tirion-bin", "/t"])).toEqual({
      configPath: "c.yaml",
      dataDir: "d",
      minFreeBytes: 5 * 1024 * 1024 * 1024,
      testTimeoutMs: 1000,
      tirionBin: "/t",
    });
    expect(() => parsePreflightArgs(["--min-free-gb", "-1"])).toThrow("--min-free-gb");
    expect(() => parsePreflightArgs(["--test-timeout-ms", "0"])).toThrow("--test-timeout-ms");
  });
});

describe("checkRequiredEnv", () => {
  it("checks required vars without ever printing values", () => {
    const ok = checkRequiredEnv(
      { SONAR_TOKEN: "tok123", SONAR_ORGANIZATION: "org", GITHUB_TOKEN: "ghp_secret", NIGHTSHIFT_TZ: "UTC" },
      () => "/usr/bin/git",
    );
    expect(ok.ok).toBe(true);
    expect(ok.detail).not.toContain("tok123");
    expect(ok.detail).not.toContain("ghp_secret");

    const bad = checkRequiredEnv({ SONAR_HOST_URL: "ftp://bad", GITHUB_API_URL: "not-a-url", NIGHTSHIFT_TZ: "Mars/Nope" }, () => {
      throw new Error("git missing");
    });
    expect(bad.ok).toBe(false);
    expect(bad.detail).toContain("SONAR_TOKEN, SONAR_ORGANIZATION, GITHUB_TOKEN");
    expect(bad.detail).toContain("SONAR_HOST_URL");
    expect(bad.detail).toContain("GITHUB_API_URL");
    expect(bad.detail).toContain("unknown time zone");
    expect(bad.detail).toContain("git missing");

    const validUrls = checkRequiredEnv(
      { SONAR_TOKEN: "t", SONAR_ORGANIZATION: "o", GITHUB_TOKEN: "g", SONAR_HOST_URL: "https://sonar.example", GITHUB_API_URL: "http://localhost:8080" },
      () => "/usr/bin/git",
    );
    expect(validUrls.ok).toBe(true);
  });
});

describe("checkTirionProvidersJson", () => {
  it("passes when every configured model profile is configured, fails otherwise", () => {
    expect(checkTirionProvidersJson(SAMPLE_CONFIG, PROVIDERS_JSON).ok).toBe(true);
    const missingGoogle = JSON.stringify({ data: [{ provider_profile: "claude-plan", configured: true }, { provider_profile: "google", configured: false }] });
    const res = checkTirionProvidersJson(SAMPLE_CONFIG, missingGoogle);
    expect(res.ok).toBe(false);
    expect(res.detail).toContain("fallback (google/gemini-3.8-flash)");
    expect(checkTirionProvidersJson(SAMPLE_CONFIG, "not json").ok).toBe(false);
    expect(checkTirionProvidersJson(SAMPLE_CONFIG, "{}").ok).toBe(false);
  });
});

describe("checkOmegaHomeWritable and checkDiskSpace", () => {
  it("verifies OMEGA_HOME writability without leaving probe files behind", () => {
    const dir = tempDir();
    const res = checkOmegaHomeWritable({ OMEGA_HOME: dir });
    expect(res.ok).toBe(true);
    expect(readdirSync(dir)).toEqual([]);

    const missingSub = join(dir, "nested", "omega");
    expect(checkOmegaHomeWritable({ OMEGA_HOME: missingSub }).ok).toBe(true);

    const fileInstead = join(dir, "file");
    writeFileSync(fileInstead, "x");
    expect(checkOmegaHomeWritable({ OMEGA_HOME: fileInstead }).ok).toBe(false);

    const readOnlyDir = join(dir, "ro");
    mkdirSync(readOnlyDir);
    chmodSync(readOnlyDir, 0o555);
    try {
      const probe = checkOmegaHomeWritable({ OMEGA_HOME: readOnlyDir });
      // root can bypass chmod 0555, non-root fails
      if (process.getuid?.() !== 0) expect(probe.ok).toBe(false);
    } finally {
      chmodSync(readOnlyDir, 0o755);
    }
  });

  it("checks free disk space against threshold and resolves existing parent paths", () => {
    expect(checkDiskSpace(".", 1024, () => 4096).ok).toBe(true);
    const low = checkDiskSpace(".", 10 * 1024 ** 3, () => 1024 ** 3);
    expect(low.ok).toBe(false);
    expect(low.detail).toContain("only 1.00 GiB free");
    expect(checkDiskSpace(".", 1024, () => {
      throw new Error("statfs failed");
    }).ok).toBe(false);
    expect(checkDiskSpace(join(tempDir(), "not-created-yet"), 1).ok).toBe(true);
  });
});

describe("runPreflight", () => {
  it("passes when every check succeeds and never leaks secrets", async () => {
    const omegaHome = tempDir();
    const result = await runPreflight(parsePreflightArgs([]), passingDeps(omegaHome));
    expect(result.ok).toBe(true);
    expect(result.checks.every((c) => c.ok)).toBe(true);
    expect(result.report).toContain("PREFLIGHT PASS");
    expect(result.report).toContain("fallback=google/gemini-3.8-flash");
    expect(result.report).toContain("max_fallback_runs=10");
    expect(result.report).not.toContain("secret-sonar-token");
    expect(result.report).not.toContain("secret-gh-token");
  });

  it("needs 25 GiB free by default, and --min-free-gb changes that", async () => {
    const base = { ...passingDeps(tempDir()), freeBytesAt: () => 20 * 1024 ** 3 };
    const low = await runPreflight(parsePreflightArgs([]), base);
    expect(low.ok).toBe(false);
    expect(low.checks.find((c) => c.name === "disk-space")).toMatchObject({ ok: false, detail: expect.stringContaining("need at least 25.00 GiB") });
    const relaxed = await runPreflight(parsePreflightArgs(["--min-free-gb", "2"]), base);
    expect(relaxed.checks.find((c) => c.name === "disk-space")?.ok).toBe(true);
  });

  it("fails on empty repos, bad Sonar, missing GitHub push/scope, failing repo tests, or missing config", async () => {
    const omegaHome = tempDir();
    const base = passingDeps(omegaHome);

    const missingCfg = await runPreflight(parsePreflightArgs([]), { ...base, configExists: () => false });
    expect(missingCfg.ok).toBe(false);
    expect(missingCfg.checks.find((c) => c.name === "config")?.ok).toBe(false);

    const emptyRepos = await runPreflight(parsePreflightArgs([]), { ...base, loadConfig: () => ({ ...SAMPLE_CONFIG, repos: [] }) });
    expect(emptyRepos.ok).toBe(false);
    expect(emptyRepos.checks.find((c) => c.name === "config")?.detail).toContain("no repos configured");

    const badSonar = await runPreflight(parsePreflightArgs([]), {
      ...base,
      sonarFetch: async () => ({ status: 403, ok: false, text: async () => '{"errors":[{"msg":"Forbidden"}]}' }),
    });
    expect(badSonar.ok).toBe(false);
    expect(badSonar.checks.find((c) => c.name === "sonar")?.detail).toContain("403");

    const noPushGithub: PreflightHttpFetch = async (url) => {
      if (url.endsWith("/repos/acme/shop")) {
        return {
          status: 200,
          ok: true,
          headers: { get: () => "read:user" },
          text: async () => JSON.stringify({ archived: false, private: true, permissions: { push: false } }),
        };
      }
      return { status: 200, ok: true, text: async () => "[]" };
    };
    const badGh = await runPreflight(parsePreflightArgs([]), { ...base, githubFetch: noPushGithub });
    expect(badGh.ok).toBe(false);
    expect(badGh.checks.find((c) => c.name === "github")?.detail).toContain("push permission");

    const badScopeGh: PreflightHttpFetch = async (url) => {
      if (url.endsWith("/repos/acme/shop")) {
        return {
          status: 200,
          ok: true,
          headers: { get: () => "read:user" },
          text: async () => JSON.stringify({ archived: false, private: true, permissions: { push: true } }),
        };
      }
      return { status: 200, ok: true, text: async () => "[]" };
    };
    const badScope = await runPreflight(parsePreflightArgs([]), { ...base, githubFetch: badScopeGh });
    expect(badScope.ok).toBe(false);
    expect(badScope.checks.find((c) => c.name === "github")?.detail).toContain("lack repo access");

    const failingTests = await runPreflight(parsePreflightArgs([]), {
      ...base,
      runRepoTests: async () => ({ passed: false, exitCode: 1, outputTail: "FAIL", durationMs: 5 }),
    });
    expect(failingTests.ok).toBe(false);
    expect(failingTests.checks.find((c) => c.name === "repo-tests")?.detail).toContain("exited 1");

    const badTirion = await runPreflight(parsePreflightArgs([]), {
      ...base,
      runCmd: async (bin, args) => {
        if (args[0] === "providers") return { code: 1, stdout: "", stderr: "tirion err" };
        if (args[0] === "ls-remote") return { code: 2, stdout: "", stderr: "secret-gh-token auth failed" };
        if (args[0] === "clone") return { code: 128, stdout: "", stderr: "clone failed" };
        return base.runCmd!(bin, args);
      },
    });
    expect(badTirion.ok).toBe(false);
    expect(badTirion.checks.find((c) => c.name === "tirion-profiles")?.detail).toContain("tirion err");
    expect(badTirion.checks.find((c) => c.name === "github")?.detail).toContain("git ls-remote failed");
    expect(badTirion.checks.find((c) => c.name === "github")?.detail).not.toContain("secret-gh-token");
    expect(badTirion.checks.find((c) => c.name === "repo-tests")?.detail).toContain("fresh clone of main failed");

    const invalidCfg = await runPreflight(parsePreflightArgs([]), {
      ...base,
      loadConfig: () => {
        throw new Error("bad yaml");
      },
    });
    expect(invalidCfg.ok).toBe(false);
    expect(invalidCfg.checks.find((c) => c.name === "config")?.detail).toContain("bad yaml");

    const invalidAuthSonar = await runPreflight(parsePreflightArgs([]), {
      ...base,
      sonarFetch: async () => ({ status: 200, ok: true, text: async () => '{"valid":false}' }),
    });
    expect(invalidAuthSonar.checks.find((c) => c.name === "sonar")?.detail).toContain("failed authentication validation");

    const archivedGh = await runPreflight(parsePreflightArgs([]), {
      ...base,
      githubFetch: async () => ({
        status: 200,
        ok: true,
        text: async () => JSON.stringify({ archived: true, permissions: { push: true } }),
      }),
    });
    expect(archivedGh.checks.find((c) => c.name === "github")?.detail).toContain("archived");

    const badPullsGh = await runPreflight(parsePreflightArgs([]), {
      ...base,
      githubFetch: async (url) => {
        if (url.endsWith("/pulls?state=open&per_page=1")) {
          return { status: 403, ok: false, text: async () => '{"message":"Forbidden"}' };
        }
        return {
          status: 200,
          ok: true,
          text: async () => JSON.stringify({ archived: false, permissions: { push: true } }),
        };
      },
    });
    expect(badPullsGh.checks.find((c) => c.name === "github")?.detail).toContain("GET pulls answered 403");

    const thrownErrors = await runPreflight(parsePreflightArgs([]), {
      ...base,
      checkGitBin: () => {
        throw new Error("no git");
      },
      runCmd: async () => {
        throw new Error("spawn ENOENT");
      },
      githubFetch: async () => {
        throw new Error("network down secret-gh-token");
      },
    });
    expect(thrownErrors.checks.find((c) => c.name === "tirion-profiles")?.detail).toContain("spawn ENOENT");
    expect(thrownErrors.checks.find((c) => c.name === "github")?.detail).toContain("git binary unavailable");
    expect(thrownErrors.checks.find((c) => c.name === "repo-tests")?.detail).toContain("git binary unavailable");

    const ghNetworkErr = await runPreflight(parsePreflightArgs([]), {
      ...base,
      githubFetch: async () => {
        throw new Error("network down secret-gh-token");
      },
      runRepoTests: async () => {
        throw new Error("test runner crashed secret-gh-token");
      },
    });
    expect(ghNetworkErr.checks.find((c) => c.name === "github")?.detail).toContain("network down ***");
    expect(ghNetworkErr.checks.find((c) => c.name === "github")?.detail).not.toContain("secret-gh-token");
    expect(ghNetworkErr.checks.find((c) => c.name === "repo-tests")?.detail).toContain("test runner crashed ***");
    expect(ghNetworkErr.checks.find((c) => c.name === "repo-tests")?.detail).not.toContain("secret-gh-token");
  });

  it("sweeps each repo for real and fails when a sweep errors or finds no eligible issue", async () => {
    const base = passingDeps(tempDir());
    const [shop] = SAMPLE_CONFIG.repos;
    const sonarCheck = async (over: Partial<PreflightDeps>) => (await runPreflight(parsePreflightArgs([]), { ...base, ...over })).checks.find((c) => c.name === "sonar");
    const withIssues = (issues: { include?: string[]; exclude?: string[] }) => ({ loadConfig: () => ({ ...SAMPLE_CONFIG, repos: [{ ...shop!, issues }] }) });
    const answering = (route: string, status: number, body: string): Partial<PreflightDeps> => ({
      sonarFetch: async (url, init) => (url.includes(route) ? { status, ok: status < 300, text: async () => body } : base.sonarFetch!(url, init)),
    });

    const paths: string[] = [];
    const ok = await sonarCheck({
      sonarFetch: async (url, init) => {
        paths.push(new URL(url).pathname);
        return base.sonarFetch!(url, init);
      },
    });
    expect(ok).toMatchObject({ ok: true, detail: "authenticated (acme); swept shop: 1 eligible issue(s) (1 open, 0 left out by the issues filter; metrics: none)" });
    expect(paths).toEqual(expect.arrayContaining(["/api/measures/component_tree", "/api/issues/search", "/api/hotspots/search"]));

    expect(await sonarCheck(withIssues({ include: ["src/**"] }))).toMatchObject({ ok: true });
    expect(await sonarCheck(withIssues({ exclude: ["src/**"] }))).toMatchObject({
      ok: false,
      detail: "shop: sweep found no eligible issues (1 open, 1 left out by the issues filter)",
    });
    // files a sweep always skips do not count as eligible either
    expect(await sonarCheck(answering("issues/search", 200, '{"total":1,"issues":[{"key":"A","component":"p:dist/a.js"}]}'))).toMatchObject({ ok: false });
    expect(await sonarCheck(answering("component_tree", 400, '{"errors":[{"msg":"bad parameter"}]}'))).toMatchObject({
      ok: false,
      detail: "shop: sweep failed: sonar api/measures/component_tree answered 400: bad parameter",
    });
    expect(await sonarCheck(answering("component_tree", 400, fixture("metrics-not-requestable.400")))).toMatchObject({ ok: true });
    expect(await sonarCheck(answering("issues/search", 500, "down"))).toMatchObject({ ok: false, detail: expect.stringContaining("sweep failed") });
  });

  it("verifies monorepo base checkout on master, install command, and one package's tests", async () => {
    const omegaHome = tempDir();
    const dataDir = tempDir();
    const baseCheckout = join(dataDir, "repos", "actual");
    const actualConfig: NightshiftConfig = {
      ...SAMPLE_CONFIG,
      repos: [
        {
          name: "actual",
          owner: "antonyjoseph2111",
          repo: "actual",
          fork: "antonyjoseph2111/actual",
          base: "master",
          sonarProjectKey: "antonyjoseph2111_actual",
          testCommand: "corepack yarn test",
          defaultBranch: "master",
          cloneUrl: "https://github.com/antonyjoseph2111/actual.git",
          installCommand: "corepack yarn install --immutable",
          preflightTestCommand: "corepack yarn workspace @actual-app/sync-server test",
          packages: [
            {
              prefix: "packages/sync-server",
              commands: ["corepack yarn workspace @actual-app/sync-server test"],
            },
          ],
          cloneTimeoutMs: DEFAULT_CLONE_TIMEOUT_MS, installTimeoutMs: DEFAULT_INSTALL_TIMEOUT_MS,
          testTimeoutMs: DEFAULT_TEST_TIMEOUT_MS,
          gateTimeoutMs: DEFAULT_GATE_TIMEOUT_MS,
          maxInFlightPrs: DEFAULT_MAX_IN_FLIGHT_PRS,
        },
      ],
    };
    const cmds: string[] = [];
    const tested: { dir: string; cmd: string }[] = [];
    const base = passingDeps(omegaHome);
    const deps: PreflightDeps = {
      ...base,
      loadConfig: () => actualConfig,
      pathExists: (p) => p === join(baseCheckout, ".git"),
      githubFetch: async (url) => {
        const path = new URL(url).pathname;
        if (path === "/repos/antonyjoseph2111/actual") {
          return {
            status: 200,
            ok: true,
            headers: { get: () => "repo" },
            text: async () => JSON.stringify({ archived: false, private: false, default_branch: "master", permissions: { push: true } }),
          };
        }
        return { status: 200, ok: true, text: async () => "[]" };
      },
      runCmd: async (bin, args, opts) => {
        cmds.push(`${bin} ${args.join(" ")}`);
        if (args[0] === "providers") return { code: 0, stdout: PROVIDERS_JSON, stderr: "" };
        if (args[0] === "ls-remote") return { code: 0, stdout: "abc refs/heads/master\n", stderr: "" };
        if (args.includes("rev-parse")) return { code: 0, stdout: "master\n", stderr: "" };
        if (bin === "/bin/sh" && args[1] === "corepack yarn install --immutable") {
          expect(opts?.cwd).toBe(baseCheckout);
          return { code: 0, stdout: "Done", stderr: "" };
        }
        throw new Error(`unexpected cmd: ${bin} ${args.join(" ")}`);
      },
      runRepoTests: async (dir, cmd) => {
        tested.push({ dir, cmd });
        return { passed: true, exitCode: 0, outputTail: "ok", durationMs: 10 };
      },
    };

    const ok = await runPreflight(parsePreflightArgs(["--data", dataDir]), deps);
    expect(ok.ok).toBe(true);
    expect(tested).toEqual([{ dir: baseCheckout, cmd: "corepack yarn workspace @actual-app/sync-server test" }]);

    // A missing base checkout is created (clone + install), and not installed a second time
    const installs = () => cmds.filter((c) => c.startsWith("/bin/sh")).length;
    const installsBefore = installs();
    const ensured: unknown[] = [];
    const missingBase = await runPreflight(parsePreflightArgs(["--data", dataDir]), {
      ...deps,
      pathExists: () => false,
      ensureCheckout: async (...args) => {
        ensured.push(args);
        return { installed: true };
      },
    });
    expect(missingBase.ok).toBe(true);
    expect(ensured).toEqual([
      [
        baseCheckout,
        "master",
        { remoteUrl: "https://github.com/antonyjoseph2111/actual.git", token: "secret-gh-token", cloneTimeoutMs: DEFAULT_CLONE_TIMEOUT_MS },
        { command: "corepack yarn install --immutable", timeoutMs: DEFAULT_INSTALL_TIMEOUT_MS },
      ],
    ]);
    expect(installs()).toBe(installsBefore);
    expect(missingBase.report).toContain("created base checkout for actual");
    expect(missingBase.report).not.toContain("secret-gh-token");

    // When creating it fails, the check fails without showing the token in any form
    const basic = Buffer.from("x-access-token:secret-gh-token").toString("base64");
    const cloneFails = await runPreflight(parsePreflightArgs(["--data", dataDir]), {
      ...deps,
      pathExists: () => false,
      ensureCheckout: () => Promise.reject(new Error(`git clone failed: secret-gh-token ${basic}`)),
    });
    expect(cloneFails.ok).toBe(false);
    expect(cloneFails.checks.find((c) => c.name === "repo-tests")?.detail).toBe("actual: git clone failed: *** ***");
    expect(cloneFails.report).not.toContain(basic);

    // Wrong branch (e.g. main instead of master) fails
    const wrongBranch = await runPreflight(parsePreflightArgs(["--data", dataDir]), {
      ...deps,
      runCmd: async (bin, args, opts) => {
        if (args.includes("rev-parse")) return { code: 0, stdout: "main\n", stderr: "" };
        return deps.runCmd!(bin, args, opts);
      },
    });
    expect(wrongBranch.ok).toBe(false);
    expect(wrongBranch.checks.find((c) => c.name === "repo-tests")?.detail).toContain('is on "main", expected master');

    // Failing install fails
    const badInstall = await runPreflight(parsePreflightArgs(["--data", dataDir]), {
      ...deps,
      runCmd: async (bin, args, opts) => {
        if (bin === "/bin/sh") return { code: 1, stdout: "", stderr: "yarn immutable error" };
        return deps.runCmd!(bin, args, opts);
      },
    });
    expect(badInstall.ok).toBe(false);
    expect(badInstall.checks.find((c) => c.name === "repo-tests")?.detail).toContain("install failed (exit 1)");

    // Failing package tests fail
    const badPkgTests = await runPreflight(parsePreflightArgs(["--data", dataDir]), {
      ...deps,
      runRepoTests: async () => ({ passed: false, exitCode: 1, outputTail: "FAIL", durationMs: 5 }),
    });
    expect(badPkgTests.ok).toBe(false);
    expect(badPkgTests.checks.find((c) => c.name === "repo-tests")?.detail).toContain("exited 1");

    // Missing configured docs/modules paths fail preflight
    const badMapPath = await runPreflight(parsePreflightArgs(["--data", dataDir]), {
      ...deps,
      loadConfig: () => ({
        ...actualConfig,
        repos: [{ ...actualConfig.repos[0]!, map: { files: ["AGENTS.md"], modules: ["src/missing.ts"], maxRunsPerNight: 20 } }],
      }),
      pathExists: (p) => p === join(baseCheckout, ".git") || p === join(baseCheckout, "AGENTS.md"),
    });
    expect(badMapPath.ok).toBe(false);
    expect(badMapPath.checks.find((c) => c.name === "repo-tests")?.detail).toContain("configured map path does not exist: src/missing.ts");
  });
});
