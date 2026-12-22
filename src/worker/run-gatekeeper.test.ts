import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileDurableRunStore } from "@future-agi/omega-core";
import { fakeGitHub, fakeSonar, makeFork, rawIssue } from "../../test/fixtures/gatekeeper/fakes.js";
import { runLogPath } from "../gatekeeper/sonar-fix.js";
import { FAKE_TIRION, tempDir } from "../test-helpers.js";
import { parseWorkerArgs } from "./args.js";
import { durableRunsPath } from "./durable.js";
import { runWorker } from "./run.js";

afterEach(() => void vi.unstubAllEnvs());

describe("runWorker with a sonar sweep", () => {
  it("sweeps, fixes and gates inside one durable run; a second start re-sweeps nothing", async () => {
    vi.stubEnv("FAKE_TIRION_MODE", "success");
    const dataDir = tempDir();
    const fork = makeFork();
    const configPath = join(dataDir, "nightshift.yaml");
    writeFileSync(
      configPath,
      [
        "repos:",
        `  - { name: shop, fork: acme/shop, sonarProjectKey: acme_shop, testCommand: "true", defaultBranch: main, cloneUrl: ${fork} }`,
        "sonar_fix: { max_repair_rounds: 1 }",
      ].join("\n"),
    );
    const github = fakeGitHub("acme/shop");
    const sonar = fakeSonar({
      projectKey: "acme_shop",
      issues: [rawIssue("AY-1", "acme_shop", "BUG", "MAJOR", 1)],
      gates: ["OK"],
      fork,
      branchOf: (n) => github.prs.find((p) => p.number === n)?.head,
    });
    const args = parseWorkerArgs(["--data", dataDir, "--config", configPath, "--sweep", "all", "--exit-when-idle", "--tirion-bin", FAKE_TIRION]);
    const boundaries = {
      env: { SONAR_TOKEN: "sq", SONAR_ORGANIZATION: "acme", GITHUB_TOKEN: "gh" },
      sonarFetch: sonar.fetch,
      githubFetch: github.fetch,
      gatekeeper: { gatePoll: { initialDelayMs: 1, timeoutMs: 2000 } },
    };
    const messages: string[] = [];
    const outcomes = await runWorker(args, (m) => void messages.push(m), boundaries);

    expect(outcomes.map((o) => o.kind)).toEqual(["done", "done"]);
    expect(github.prs).toEqual([expect.objectContaining({ number: 1, state: "open", head: "nightshift/sonar-AY-1" })]);
    expect(messages.some((m) => /^sonar sweep of shop for \d{4}-\d{2}-\d{2} submitted$/.test(m))).toBe(true);
    expect(github.calls.every((c) => c.auth === "Bearer gh")).toBe(true);
    const runs = await new FileDurableRunStore(durableRunsPath(dataDir)).list();
    expect(runs.map((r) => [r.agent.id, r.status, r.output?.content])).toEqual([["nightshift-worker", "succeeded", "done, done"]]);

    const again = await runWorker(parseWorkerArgs(["--data", dataDir, "--config", configPath, "--sweep", "shop", "--exit-when-idle"]), (m) => void messages.push(m), boundaries);
    expect(again).toEqual([]);
    expect(messages.some((m) => m.endsWith("already submitted (deduped)"))).toBe(true);
    expect(github.created()).toBe(1);
  }, 30_000);

  function setupShop() {
    vi.stubEnv("FAKE_TIRION_MODE", "success");
    const dataDir = tempDir();
    const fork = makeFork();
    const configPath = join(dataDir, "nightshift.yaml");
    writeFileSync(
      configPath,
      [
        "repos:",
        `  - { name: shop, fork: acme/shop, sonarProjectKey: acme_shop, testCommand: "true", defaultBranch: main, cloneUrl: ${fork} }`,
        "sonar_fix: { max_repair_rounds: 1 }",
      ].join("\n"),
    );
    const github = fakeGitHub("acme/shop");
    const sonar = fakeSonar({
      projectKey: "acme_shop",
      issues: [rawIssue("AY-1", "acme_shop", "BUG", "MAJOR", 1)],
      gates: ["OK"],
      fork,
      branchOf: (n) => github.prs.find((p) => p.number === n)?.head,
    });
    const args = parseWorkerArgs(["--data", dataDir, "--config", configPath, "--sweep", "all", "--exit-when-idle", "--tirion-bin", FAKE_TIRION]);
    const boundaries = {
      env: { SONAR_TOKEN: "sq", SONAR_ORGANIZATION: "acme", GITHUB_TOKEN: "gh" },
      sonarFetch: sonar.fetch,
      githubFetch: github.fetch,
      gatekeeper: { gatePoll: { initialDelayMs: 1, timeoutMs: 2000 } },
    };
    return { dataDir, args, boundaries, github };
  }

  it("holds a fix job on low disk, logs it, and keeps the worker running", async () => {
    const { dataDir, args, boundaries, github } = setupShop();
    const messages: string[] = [];
    const outcomes = await runWorker(args, (m) => void messages.push(m), { ...boundaries, gatekeeper: { ...boundaries.gatekeeper, freeBytesAt: () => 3 * 1024 ** 3 } });

    expect(outcomes.map((o) => o.kind)).toEqual(["done", "held"]);
    expect(outcomes[1]).toMatchObject({ kind: "held", jobId: "sonar-fix:shop:AY-1", reason: "low disk: 3.00 GiB free" });
    expect(messages.some((m) => m.startsWith("job sonar-fix:shop:AY-1 held (low disk: 3.00 GiB free)"))).toBe(true);
    expect(github.created()).toBe(0);
    expect(existsSync(join(dataDir, "worktrees"))).toBe(false);
    const lines = readFileSync(runLogPath(dataDir), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines).toContainEqual(expect.objectContaining({ kind: "job-outcome", jobId: "sonar-fix:shop:AY-1", outcome: "held", reason: "low disk: 3.00 GiB free" }));
    expect(lines.at(-1)).toMatchObject({ kind: "worker-end", ok: true });
  }, 30_000);

  it("removes the worktrees of jobs that finished in an earlier run when the worker starts", async () => {
    const { dataDir, args, boundaries } = setupShop();
    // the first run is the one that crashed before it could clean up: its removal does nothing
    await runWorker(args, () => undefined, { ...boundaries, gatekeeper: { ...boundaries.gatekeeper, removeWorktree: async () => undefined } });
    const leftover = join(dataDir, "worktrees", "sonar-fix_shop_AY-1");
    expect(existsSync(join(leftover, ".git"))).toBe(true);

    const messages: string[] = [];
    await runWorker(parseWorkerArgs(["--data", dataDir, "--config", join(dataDir, "nightshift.yaml"), "--exit-when-idle"]), (m) => void messages.push(m), boundaries);
    expect(existsSync(leftover)).toBe(false);
    expect(messages).toContain("removed 1 leftover worktree(s) of finished fix jobs");
    expect(existsSync(join(dataDir, "repos", "shop", ".git"))).toBe(true);
  }, 30_000);

  it("loads the skip file from beside nightshift.yaml and leaves a skipped issue's fork work alone", async () => {
    const { dataDir, args, boundaries, github } = setupShop();
    const configPath = join(dataDir, "nightshift.yaml");
    writeFileSync(configPath, readFileSync(configPath, "utf8").replace("max_repair_rounds: 1 }", "max_repair_rounds: 1, skip_issues_file: skip.txt }"));
    writeFileSync(join(dataDir, "skip.txt"), "# needs a human\nAY-1\n");

    const messages: string[] = [];
    const outcomes = await runWorker(args, (m) => void messages.push(m), boundaries);

    expect(outcomes.map((o) => o.kind)).toEqual(["done"]);
    expect(messages).toContain("skip AY-1: in skip file");
    expect(messages).toContain("sweep shop: 1 open issues, picked 0, enqueued 0 fix job(s) (0 already queued, 1 skipped)");
    expect(github.calls).toEqual([]);
  }, 30_000);

  it("refuses to sweep a repo nightshift.yaml does not list", async () => {
    const dataDir = tempDir();
    await expect(runWorker(parseWorkerArgs(["--data", dataDir, "--config", join(dataDir, "none.yaml"), "--sweep", "shop"]), () => undefined)).rejects.toThrow(
      'no repo named "shop"',
    );
  });
});
