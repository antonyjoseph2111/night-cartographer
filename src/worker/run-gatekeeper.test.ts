import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileDurableRunStore } from "@future-agi/omega-core";
import { fakeGitHub, fakeSonar, makeFork, rawIssue } from "../../test/fixtures/gatekeeper/fakes.js";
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

  it("refuses to sweep a repo nightshift.yaml does not list", async () => {
    const dataDir = tempDir();
    await expect(runWorker(parseWorkerArgs(["--data", dataDir, "--config", join(dataDir, "none.yaml"), "--sweep", "shop"]), () => undefined)).rejects.toThrow(
      'no repo named "shop"',
    );
  });
});
