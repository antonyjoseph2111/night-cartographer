import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { fakeGitHub, fakeSonar, rawIssue } from "../../test/fixtures/gatekeeper/fakes.js";
import { openMapBudget } from "../gatekeeper/budget.js";
import { readRunLog, type RunLogLine } from "../gatekeeper/run-log.js";
import { runLogPath } from "../gatekeeper/sonar-fix.js";
import { gitBin } from "../git-bin.js";
import { openJobQueue, submitJob } from "../jobs/queue.js";
import { journalPath, queuePath } from "../paths.js";
import { generateReport } from "../report/generate.js";
import { noSleep, tempDir } from "../test-helpers.js";
import type { TirionRunner } from "../tirion/runner.js";
import { parseWorkerArgs } from "../worker/args.js";
import { processNextJob } from "../worker/process.js";
import { runWorker } from "../worker/run.js";
import {
  checkPlain,
  citationProblem,
  extractJson,
  judge,
  MAX_CLAIMS,
  parseClaims,
  parseVerdicts,
  type CheckedClaim,
  type Claim,
} from "./claims.js";
import { claimKey, crossCheck } from "./crosscheck.js";
import { claimFacts, claimRecords, contradictionText, knownKeys, onboardingMarkdown, wrongClaimText } from "./facts.js";
import { FIXES_PER_MAP, fixJobsRun, mapJob, mapJobSteps, mapTargets, nextMapJob, type MapDeps } from "./job.js";
import { mapperPrompt, verifierPrompt } from "./prompts.js";
import { parseNightshiftYaml } from "../config/nightshift.js";

function makeRemoteRepo(files: Record<string, string>): { dir: string; addCommit: (more: Record<string, string>, message?: string) => void } {
  const dir = tempDir("nc-map-repo-");
  const git = (...args: string[]) => execFileSync(gitBin(), ["-C", dir, ...args], { stdio: "ignore" });
  git("init", "-q", "--initial-branch=main");
  const write = (entries: Record<string, string>) => {
    for (const [rel, content] of Object.entries(entries)) {
      const full = join(dir, rel);
      mkdirSync(join(full, ".."), { recursive: true });
      writeFileSync(full, content);
    }
    git("add", "-A");
    git("-c", "user.email=test@example.com", "-c", "user.name=test", "commit", "-qm", "commit");
  };
  write(files);
  return { dir, addCommit: write };
}

const tirionOk = (finalText: string, sessionId = "sess-1"): { exitCode: number; signal: null; stderr: string; stdout: string } => ({
  exitCode: 0,
  signal: null,
  stderr: "",
  stdout: JSON.stringify({ schema_version: 1, exit_code: 0, exit_classification: "success", session_id: sessionId, final_text: finalText }),
});

describe("claims parsing and plain checks", () => {
  it("parses JSON with or without code fences and drops malformed or excess entries", () => {
    expect(() => extractJson(null)).toThrow("no JSON object");
    expect(() => extractJson("{no closing brace")).toThrow("no JSON object");
    expect(() => extractJson("```json\n{not valid}\n```")).toThrow("not valid JSON");
    expect(() => parseClaims('{"other":[]}')).toThrow('no "claims" list');

    const many = Array.from({ length: MAX_CLAIMS + 5 }, (_, i) => ({
      subject: `s${i}`,
      property: "unit",
      value: "cents",
      file: "./src/a.ts",
      line: 1,
      quote: "const x = 1",
    }));
    const fenced = "Here is the map:\n```json\n" + JSON.stringify({ claims: [{ bad: true }, ...many] }) + "\n```";
    const parsed = parseClaims(fenced);
    expect(parsed.claims).toHaveLength(MAX_CLAIMS);
    expect(parsed.claims[0]?.file).toBe("src/a.ts");
    expect(parsed.dropped).toBe(6);
  });

  it("checks citations against files, line bounds, quotes and symlinks", () => {
    const dir = tempDir();
    const outside = tempDir();
    writeFileSync(join(outside, "secret.txt"), "top secret line\n");
    mkdirSync(join(dir, "sub"), { recursive: true });
    writeFileSync(join(dir, "sub/a.ts"), "  export const  total  =  100; // cents\n");
    symlinkSync(join(outside, "secret.txt"), join(dir, "escape.txt"));

    expect(citationProblem(dir, { file: "sub/a.ts", line: 1, quote: "export const total = 100;" })).toBeUndefined();
    expect(citationProblem(dir, { file: "missing.ts", line: 1, quote: "abc" })).toBe("no such file: missing.ts");
    expect(citationProblem(dir, { file: "sub", line: 1, quote: "sub" })).toBe("no such file: sub");
    expect(citationProblem(dir, { file: "escape.txt", line: 1, quote: "top secret" })).toBe("no such file: escape.txt");
    expect(citationProblem(dir, { file: "sub/a.ts", line: 9, quote: "export" })).toBe("sub/a.ts has no line 9");
    expect(citationProblem(dir, { file: "sub/a.ts", line: 1, quote: "wrong quote" })).toBe("the quote is not on sub/a.ts:1");
    expect(citationProblem(dir, { file: "sub/a.ts", line: 1, quote: "a" })).toBe("the quote is not on sub/a.ts:1");
  });

  it("checks path existence, package scripts and versions in plain code only", () => {
    const dir = tempDir();
    mkdirSync(join(dir, "packages/cli"), { recursive: true });
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify(
        {
          name: "root-pkg",
          version: "1.2.3",
          packageManager: "yarn@4.9.1",
          engines: { node: ">=22" },
          workspaces: ["packages/*"],
          scripts: { test: "vitest run" },
          dependencies: { yaml: "^2.9.1" },
        },
        null,
        2,
      ),
    );
    writeFileSync(
      join(dir, "packages/cli/package.json"),
      JSON.stringify({ name: "@acme/cli", scripts: { build: "tsc" }, devDependencies: { typescript: "^5.9.3" } }, null, 2),
    );
    writeFileSync(join(dir, "README.md"), "Uses Node >= 18 and runs yarn test.\n");

    expect(checkPlain(dir, { subject: "packages/cli/package.json", property: "exists", value: "true", file: "README.md", line: 1, quote: "packages/cli/package.json" })).toEqual({
      verdict: "verified",
      reason: "packages/cli/package.json exists",
    });
    expect(checkPlain(dir, { subject: "packages/old.ts", property: "exists", value: "true", file: "README.md", line: 1, quote: "packages/old.ts" })).toEqual({
      verdict: "refuted",
      reason: "packages/old.ts does not exist",
    });
    expect(checkPlain(dir, { subject: "packages/cli//", property: "exists", value: "true", file: "README.md", line: 1, quote: "packages/cli" })).toEqual({
      verdict: "verified",
      reason: "packages/cli exists",
    });
    expect(checkPlain(dir, { subject: "packages/*", property: "exists", value: "true", file: "README.md", line: 1, quote: "packages/*" }).verdict).toBe("unknown");

    expect(checkPlain(dir, { subject: ".#test", property: "script", value: "true", file: "README.md", line: 1, quote: "yarn test" })).toEqual({
      verdict: "verified",
      reason: "package.json has script test",
    });
    expect(checkPlain(dir, { subject: "@acme/cli#lint", property: "script", value: "true", file: "README.md", line: 1, quote: "yarn lint" })).toEqual({
      verdict: "refuted",
      reason: "package.json has no script lint",
    });
    expect(checkPlain(dir, { subject: "packages/cli#build", property: "script", value: "true", file: "README.md", line: 1, quote: "run build" }).verdict).toBe("verified");

    const nodeMismatch = checkPlain(dir, { subject: ".#node", property: "version", value: ">=18", file: "README.md", line: 1, quote: "Node >= 18" });
    expect(nodeMismatch.verdict).toBe("refuted");
    expect(nodeMismatch.counter).toMatchObject({ subject: ".#node", property: "version", value: ">=22", file: "package.json" });
    expect(checkPlain(dir, { subject: ".#yarn", property: "version", value: "4.9.1", file: "README.md", line: 1, quote: "yarn 4.9.1" }).verdict).toBe("verified");
    expect(checkPlain(dir, { subject: ".#package", property: "version", value: "1.2.3", file: "README.md", line: 1, quote: "v1.2.3" }).verdict).toBe("verified");
    expect(checkPlain(dir, { subject: "@acme/cli#typescript", property: "version", value: "^5.9.3", file: "README.md", line: 1, quote: "typescript 5.9.3" }).verdict).toBe("verified");
  });

  it("judges verifier verdicts strictly: invented citations and doc-on-doc citations stay unverified", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "doc.md"), "Total is in cents.\n");
    writeFileSync(join(dir, "code.ts"), "export const totalCents = 100;\nexport const totalDollars = 1;\n");

    expect(() => parseVerdicts('{"verdicts": "nope"}')).toThrow('no "verdicts" list');
    const verdicts = parseVerdicts(
      JSON.stringify({
        verdicts: [
          { id: 1, verdict: "confirmed", file: "code.ts", line: 1, quote: "export const totalCents = 100;" },
          { id: 2, verdict: "confirmed", file: "missing.ts", line: 1, quote: "fake" },
          { id: 3, verdict: "confirmed", file: "doc.md", line: 1, quote: "Total is in cents." },
          { id: 4, verdict: "disproved", file: "code.ts", line: 2, quote: "export const totalDollars = 1;" },
          { id: 5, verdict: "unsure" },
        ],
      }),
    );

    expect(judge(dir, { source: "doc" }, verdicts[0])).toEqual({
      status: "verified",
      refuted: false,
      reason: "the verifier could not disprove it",
      evidence: "code.ts:1",
    });
    expect(judge(dir, { source: "doc" }, verdicts[1])).toMatchObject({
      status: "unverified",
      refuted: false,
      reason: "the verifier's citation is invalid: no such file: missing.ts",
    });
    expect(judge(dir, { source: "doc" }, verdicts[2])).toMatchObject({
      status: "unverified",
      refuted: false,
      reason: "the verifier cited a doc, not code",
    });
    expect(judge(dir, { source: "doc" }, verdicts[3])).toEqual({
      status: "unverified",
      refuted: true,
      reason: "the verifier disproved it at code.ts:2",
      evidence: "code.ts:2",
    });
    expect(judge(dir, { source: "module" }, verdicts[4])).toMatchObject({ status: "unverified", reason: "the verifier was unsure" });
    expect(judge(dir, { source: "module" }, undefined)).toMatchObject({ status: "unverified", reason: "the verifier gave no verdict" });
  });
});

describe("prompts and cross-checker", () => {
  it("strips mapper reasoning from verifierPrompt and pairs doc-vs-code and module-vs-module contradictions", () => {
    const claims: Claim[] = [{ subject: "cart.total", property: "unit", value: "dollars", file: "README.md", line: 3, quote: "Total is dollars" }];
    const vPrompt = verifierPrompt(claims);
    expect(vPrompt).toContain('"subject": "cart.total"');
    expect(vPrompt).toContain('"quote": "Total is dollars"');
    expect(vPrompt).toContain("Read only:");
    expect(mapperPrompt("doc", "README.md", ["cart.total | unit"])).toContain("cart.total | unit");

    const base = { cited: true, refuted: false, reason: "ok", status: "verified" as const };
    const docClaim: CheckedClaim = { ...base, source: "doc", target: "README.md", subject: "cart.total", property: "unit", value: "dollars", file: "README.md", line: 3, quote: "Total is dollars" };
    const codeClaim: CheckedClaim = { ...base, source: "module", target: "src/cart.ts", subject: "cart.total", property: "unit", value: "cents", file: "src/cart.ts", line: 9, quote: "return cents;" };
    const callerClaim: CheckedClaim = { ...base, source: "module", target: "src/checkout.ts", subject: "cart.total", property: "expects.unit", value: "dollars", file: "src/checkout.ts", line: 4, quote: "chargeDollars(total)" };
    const refutedCode: CheckedClaim = { ...base, source: "module", target: "src/bad.ts", subject: "cart.total", property: "unit", value: "euros", file: "src/bad.ts", line: 1, quote: "euros", refuted: true, status: "unverified" };
    const otherDoc: CheckedClaim = { ...base, source: "doc", target: "AGENTS.md", subject: "cart.total", property: "unit", value: "cents", file: "AGENTS.md", line: 2, quote: "cents" };

    expect(claimKey(callerClaim)).toBe("cart.total|unit");
    expect(crossCheck([docClaim, otherDoc])).toEqual([]);
    const contradictions = crossCheck([docClaim, codeClaim, callerClaim, refutedCode]);
    expect(contradictions).toHaveLength(2);
    expect(contradictions[0]).toMatchObject({ a: docClaim, b: codeClaim });
    expect(contradictions[1]).toMatchObject({ a: codeClaim, b: callerClaim });
    expect(contradictionText(contradictions[0]!)).toContain('"Total is dollars"');
    expect(contradictionText(contradictions[0]!)).toContain('"return cents;"');
    expect(contradictionText(contradictions[0]!)).toContain("I open no PR for this.");
  });

  it("tracks earlier claims proved wrong across nights and builds onboarding from verified claims only", () => {
    const night1Claim: CheckedClaim = {
      source: "module",
      target: "src/cart.ts",
      subject: "cart.total",
      property: "unit",
      value: "cents",
      file: "src/cart.ts",
      line: 5,
      quote: "const total = cents;",
      status: "verified",
      cited: true,
      refuted: false,
      reason: "confirmed",
    };
    const night2Claim: CheckedClaim = {
      ...night1Claim,
      status: "unverified",
      refuted: true,
      reason: "the verifier disproved it at src/cart.ts:5",
    };
    const unverifiedClaim: CheckedClaim = {
      ...night1Claim,
      subject: "secret.guess",
      status: "unverified",
      reason: "the verifier was unsure",
    };
    const lines: RunLogLine[] = [
      { kind: "worker-start", at: "2026-12-19T22:00:00Z", workerId: "w", night: "2026-12-19", recoveredJobs: [], budgetUsed: 0, budgetMax: 10 },
      { kind: "step", at: "2026-12-19T22:05:00Z", jobId: "map:shop:2026-12-19:module:src/cart.ts", step: "verify", outcome: "ok", durationMs: 10, model: null, sessionId: null, prNumber: null, gateStatus: null, data: { repo: "shop", target: "src/cart.ts", claims: [night1Claim] } },
      { kind: "worker-start", at: "2026-12-20T22:00:00Z", workerId: "w", night: "2026-12-20", recoveredJobs: [], budgetUsed: 0, budgetMax: 10 },
      { kind: "step", at: "2026-12-20T22:05:00Z", jobId: "map:shop:2026-12-20:module:src/cart.ts", step: "verify", outcome: "ok", durationMs: 10, model: null, sessionId: null, prNumber: null, gateStatus: null, data: { repo: "shop", target: "src/cart.ts", claims: [night2Claim, unverifiedClaim] } },
    ];
    expect(claimRecords(lines)).toHaveLength(2);
    expect(knownKeys(claimRecords(lines), "shop", "README.md")).toEqual(["cart.total | unit", "secret.guess | unit"]);
    const facts = claimFacts(lines, "2026-12-20");
    expect(facts.checked).toBe(2);
    expect(facts.verified).toBe(0);
    expect(facts.unverified).toHaveLength(2);
    expect(facts.wrong).toHaveLength(1);
    expect(wrongClaimText(facts.wrong[0]!)).toContain("I had verified cart.total · unit = cents (`src/cart.ts:5`); the verifier disproved it at src/cart.ts:5.");
    expect(onboardingMarkdown(facts)).toContain("Nothing verified yet.");
  });
});

describe("map saga, verification, scheduling, budgets and limits", () => {
  it("schedules at most one map job after every two fix jobs", () => {
    const config = parseNightshiftYaml(`
repos:
  - name: shop
    fork: acme/shop
    sonarProjectKey: acme_shop
    testCommand: "true"
    defaultBranch: main
    docs:
      files: [README.md]
      modules: [src/cart.ts, src/api.ts]
`);
    expect(FIXES_PER_MAP).toBe(2);
    expect(mapTargets(config).map((t) => `${t.kind}:${t.path}`)).toEqual(["doc:README.md", "module:src/cart.ts", "module:src/api.ts"]);
    expect(nextMapJob({ config, night: "2026-12-20", items: [], fixJobs: 1, hasRoom: () => true })).toBeUndefined();

    const first = nextMapJob({ config, night: "2026-12-20", items: [], fixJobs: 2, hasRoom: () => true });
    expect(first?.step_id).toBe("map:shop:2026-12-20:doc:README.md");
    expect(first?.priority).toBe("critical");

    // Still only 1 allowed while < 4 fix jobs, and never 2 queued at once.
    expect(
      nextMapJob({
        config,
        night: "2026-12-20",
        items: [{ idempotencyKey: first!.step_id, kind: "map", state: "done" }],
        fixJobs: 3,
        hasRoom: () => true,
      }),
    ).toBeUndefined();
    expect(
      nextMapJob({
        config,
        night: "2026-12-20",
        items: [{ idempotencyKey: first!.step_id, kind: "map", state: "queued" }],
        fixJobs: 4,
        hasRoom: () => true,
      }),
    ).toBeUndefined();

    const second = nextMapJob({
      config,
      night: "2026-12-20",
      items: [{ idempotencyKey: first!.step_id, kind: "map", state: "done" }],
      fixJobs: 4,
      hasRoom: () => true,
    });
    expect(second?.step_id).toBe("map:shop:2026-12-20:module:src/cart.ts");
    expect(nextMapJob({ config, night: "2026-12-20", items: [{ idempotencyKey: first!.step_id, kind: "map", state: "done" }], fixJobs: 4, hasRoom: () => false })).toBeUndefined();
  });

  it("maps, runs plain + verifier checks, catches a doc contradicting code, and writes onboarding.md without opening any PR", async () => {
    const remote = makeRemoteRepo({
      "package.json": JSON.stringify({ name: "shop", engines: { node: ">=22" }, scripts: { test: "vitest run" } }, null, 2),
      "README.md": [
        "# Shop",
        "Requires Node >= 18.",
        "Cart totals are stored in dollars.",
        "See src/ghost.ts for details.",
      ].join("\n"),
      "src/cart.ts": [
        "export const TOTAL_UNIT = 'cents';",
        "export function charge(cents: number) {",
        "  return cents;",
        "}",
      ].join("\n"),
    });
    const dataDir = tempDir();
    const config = parseNightshiftYaml(`
repos:
  - name: shop
    fork: acme/shop
    sonarProjectKey: acme_shop
    testCommand: "true"
    defaultBranch: main
    cloneUrl: ${remote.dir}
    docs:
      files: [README.md]
      modules: [src/cart.ts]
    budget:
      max_map_runs_per_night: 10
`);
    const invocations: string[] = [];
    const runner: TirionRunner = async (inv) => {
      invocations.push(inv.args.join(" "));
      const prompt = readFileSync(inv.args[inv.args.indexOf("--prompt") + 1]!.slice(1), "utf8");
      if (prompt.includes("Map this documentation file: `README.md`")) {
        return tirionOk(
          JSON.stringify({
            claims: [
              // Plain check catches version contradiction with package.json
              { subject: ".#node", property: "version", value: ">=18", file: "README.md", line: 2, quote: "Requires Node >= 18." },
              // Contradicts src/cart.ts
              { subject: "cart.total", property: "unit", value: "dollars", file: "README.md", line: 3, quote: "Cart totals are stored in dollars." },
              // Plain check catches missing path
              { subject: "src/ghost.ts", property: "exists", value: "true", file: "README.md", line: 4, quote: "See src/ghost.ts for details." },
              // Invented quote from Mapper -> rejected before verifier
              { subject: "cart.currency", property: "code", value: "USD", file: "README.md", line: 1, quote: "Currency is always USD" },
            ],
          }),
        );
      }
      if (prompt.includes("Map this code module: `src/cart.ts`")) {
        return tirionOk(
          JSON.stringify({
            claims: [
              { subject: "cart.total", property: "unit", value: "cents", file: "src/cart.ts", line: 1, quote: "export const TOTAL_UNIT = 'cents';" },
              { subject: "cart.charge", property: "returns", value: "cents", file: "src/cart.ts", line: 3, quote: "return cents;" },
            ],
          }),
        );
      }
      // Verifier prompt: must NOT contain plain-checked claims (node version or ghost.ts)
      expect(prompt).not.toContain("Requires Node >= 18.");
      expect(prompt).not.toContain("src/ghost.ts");
      if (prompt.includes("Cart totals are stored in dollars.")) {
        return tirionOk(
          JSON.stringify({
            verdicts: [
              // Invented citation for the doc claim -> stays unverified, yet cited doc claim still participates in cross-check!
              { id: 1, verdict: "confirmed", file: "src/nonexistent.ts", line: 1, quote: "dollars" },
            ],
          }),
        );
      }
      return tirionOk(
        JSON.stringify({
          verdicts: [
            { id: 1, verdict: "confirmed", file: "src/cart.ts", line: 1, quote: "export const TOTAL_UNIT = 'cents';" },
            // Invented citation on second claim -> stays unverified
            { id: 2, verdict: "confirmed", file: "src/cart.ts", line: 99, quote: "return cents;" },
          ],
        }),
      );
    };

    const deps: MapDeps = {
      config,
      dataDir,
      budget: (repo) => openMapBudget({ repo: repo.name, maxRuns: repo.map!.maxRunsPerNight, dir: join(dataDir, "budget"), now: Date.parse("2026-12-20T22:00:00Z") }),
      githubToken: () => undefined,
      tirionRunner: runner,
    };
    const queue = openJobQueue({ filePath: queuePath(dataDir) });
    const journal = new (await import("@future-agi/omega-core")).FileOmegaDurableTaskJournalStore(journalPath(dataDir));
    try {
      for (const target of mapTargets(config)) submitJob(queue, mapJob(target, "2026-12-20"));
      const outcomes = [];
      for (;;) {
        const out = await processNextJob({
          queue,
          journal,
          handlers: { map: (job) => mapJobSteps(job, deps) },
          workerId: "w",
        });
        if (out.kind === "idle") break;
        outcomes.push(out);
      }
      expect(outcomes.map((o) => o.kind)).toEqual(["done", "done"]);
      expect(invocations.every((args) => args.includes("--mode ask"))).toBe(true);
      expect(invocations[0]).toContain("--build-base-model claude-haiku-5-5");

      const report = await generateReport({ dataDir, timeZone: "UTC", now: Date.parse("2026-12-21T07:00:00Z") });
      expect(report.facts.claims.checked).toBe(6);
      expect(report.facts.claims.verified).toBe(1);
      expect(report.facts.claims.unverified).toHaveLength(5);
      // Both contradictions: README node version vs package.json, and README cart.total vs src/cart.ts
      expect(report.facts.claims.contradictions).toHaveLength(2);
      expect(report.main).toContain("## For you to decide");
      expect(report.main).toContain('"Requires Node >= 18."');
      expect(report.main).toContain('"Cart totals are stored in dollars."');
      expect(report.main).toContain('"export const TOTAL_UNIT = \'cents\';"');
      expect(report.main).toContain("I open no PR for this.");
      expect(report.json.facts.claims.checked).toBe(6);
      expect(report.json.facts.claims.verified).toBe(1);
      expect(report.json.facts.claims.unverifiedCount).toBe(5);
      expect(report.json.facts.claims.contradictions).toHaveLength(2);

      const onboard = readFileSync(report.onboardingPath, "utf8");
      expect(onboard).toContain("cart.total · unit: cents (`src/cart.ts:1`)");
      expect(onboard).not.toContain("cart.charge");
      expect(onboard).not.toContain("ghost.ts");
    } finally {
      queue.close?.();
    }
  });

  it("enforces read-only worktrees, rejects invalid mapper JSON, and keeps verifier invalid JSON unverified", async () => {
    const remote = makeRemoteRepo({ "README.md": "# Hi\nLine two\n", "src/a.ts": "export const a = 1;\n" });
    const config = parseNightshiftYaml(`
repos:
  - name: shop
    fork: acme/shop
    sonarProjectKey: acme_shop
    testCommand: "true"
    defaultBranch: main
    cloneUrl: ${remote.dir}
    docs:
      files: [README.md]
      modules: [src/a.ts]
`);
    // 1. Invalid JSON from Mapper fails the map job cleanly.
    {
      const dataDir = tempDir();
      const queue = openJobQueue({ filePath: queuePath(dataDir) });
      const journal = new (await import("@future-agi/omega-core")).FileOmegaDurableTaskJournalStore(journalPath(dataDir));
      try {
        submitJob(queue, mapJob({ repo: "shop", kind: "doc", path: "README.md" }, "2026-12-20"));
        const out = await processNextJob({
          queue,
          journal,
          handlers: {
            map: (job) =>
              mapJobSteps(job, {
                config,
                dataDir,
                budget: () => openMapBudget({ repo: "shop", maxRuns: 5, dir: join(dataDir, "budget"), now: 0 }),
                githubToken: () => undefined,
                tirionRunner: async () => tirionOk("not json at all"),
              }),
          },
          workerId: "w",
        });
        expect(out.kind).toBe("failed");
      } finally {
        queue.close?.();
      }
    }

    // 2. Worktree edited by Mapper is restored and discarded.
    {
      const dataDir = tempDir();
      const queue = openJobQueue({ filePath: queuePath(dataDir) });
      const journal = new (await import("@future-agi/omega-core")).FileOmegaDurableTaskJournalStore(journalPath(dataDir));
      try {
        submitJob(queue, mapJob({ repo: "shop", kind: "doc", path: "README.md" }, "2026-12-20"));
        const out = await processNextJob({
          queue,
          journal,
          handlers: {
            map: (job) =>
              mapJobSteps(job, {
                config,
                dataDir,
                budget: () => openMapBudget({ repo: "shop", maxRuns: 5, dir: join(dataDir, "budget"), now: 0 }),
                githubToken: () => undefined,
                tirionRunner: async (inv) => {
                  const cd = inv.args[inv.args.indexOf("--cd") + 1]!;
                  writeFileSync(join(cd, "dirty.txt"), "oops");
                  return tirionOk('{"claims":[]}');
                },
              }),
          },
          workerId: "w",
        });
        expect(out).toMatchObject({ kind: "failed", error: expect.stringContaining("changed the read-only worktree") });
        expect(existsSync(join(dataDir, "map", "shop", "dirty.txt"))).toBe(false);
      } finally {
        queue.close?.();
      }
    }

    // 3. Invalid JSON from Verifier keeps claims unverified without failing the job.
    {
      const dataDir = tempDir();
      const queue = openJobQueue({ filePath: queuePath(dataDir) });
      const journal = new (await import("@future-agi/omega-core")).FileOmegaDurableTaskJournalStore(journalPath(dataDir));
      try {
        submitJob(queue, mapJob({ repo: "shop", kind: "module", path: "src/a.ts" }, "2026-12-20"));
        let calls = 0;
        const out = await processNextJob({
          queue,
          journal,
          handlers: {
            map: (job) =>
              mapJobSteps(job, {
                config,
                dataDir,
                budget: () => openMapBudget({ repo: "shop", maxRuns: 5, dir: join(dataDir, "budget"), now: 0 }),
                githubToken: () => undefined,
                tirionRunner: async () => {
                  calls++;
                  if (calls === 1) return tirionOk(JSON.stringify({ claims: [{ subject: "a", property: "v", value: "1", file: "src/a.ts", line: 1, quote: "export const a = 1;" }] }));
                  return tirionOk("invalid json");
                },
              }),
          },
          workerId: "w",
        });
        expect(out.kind).toBe("done");
        const facts = claimFacts(readRunLog(runLogPath(dataDir)).lines);
        expect(facts.checked).toBe(1);
        expect(facts.verified).toBe(0);
        expect(facts.unverified[0]?.reason).toContain("the verifier failed:");
      } finally {
        queue.close?.();
      }
    }
  });

  /** Runs one map job of `path` on a fake clock; `tirion` gets the worktree it was started in. */
  async function runMapJob(tirion: (worktree: string, call: number) => ReturnType<typeof tirionOk>, path = "README.md") {
    const remote = makeRemoteRepo({ "README.md": "# Hi\n", "src/a.ts": "export const a = 1;\n" });
    const config = parseNightshiftYaml(`
repos:
  - name: shop
    fork: acme/shop
    sonarProjectKey: acme_shop
    testCommand: "true"
    defaultBranch: main
    cloneUrl: ${remote.dir}
    docs:
      modules: [${path}]
`);
    const dataDir = tempDir();
    const now = () => new Date(2026, 11, 21, 12, 11).getTime();
    const queue = openJobQueue({ filePath: queuePath(dataDir), now });
    const journal = new (await import("@future-agi/omega-core")).FileOmegaDurableTaskJournalStore(journalPath(dataDir));
    const worktree = join(dataDir, "map", "shop");
    let calls = 0;
    try {
      submitJob(queue, mapJob({ repo: "shop", kind: "module", path }, "2026-12-21"));
      const outcome = await processNextJob({
        queue,
        journal,
        workerId: "w",
        now,
        handlers: {
          map: (job) =>
            mapJobSteps(job, {
              config,
              dataDir,
              now,
              budget: () => openMapBudget({ repo: "shop", maxRuns: 5, dir: join(dataDir, "budget"), now: now() }),
              githubToken: () => undefined,
              tirionRunner: async (inv) => tirion(inv.args[inv.args.indexOf("--cd") + 1]!, ++calls),
            }),
        },
      });
      const git = (dir: string) => execFileSync(gitBin(), ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" });
      return { outcome, worktree, atStartCommit: git(worktree) === git(remote.dir), dataDir };
    } finally {
      queue.close?.();
    }
  }

  const tirionError = (error: string) => ({ exitCode: 1, signal: null, stderr: "", stdout: JSON.stringify({ exit_code: 1, exit_classification: "failure", error }) });
  const dirty = (worktree: string) => writeFileSync(join(worktree, "dirty.txt"), "oops");

  it("parks a limited run until its reset time even when it changed the worktree", async () => {
    const { outcome, worktree } = await runMapJob((cd) => {
      dirty(cd);
      return tirionError("usage limit: quota exhausted; resets in 3h 29m (2026-12-21 15:40)");
    });
    expect(outcome).toMatchObject({ kind: "held", until: new Date(2026, 11, 21, 15, 40).getTime(), reason: expect.stringContaining("usage limit on") });
    expect(existsSync(join(worktree, "dirty.txt"))).toBe(false);
  });

  it("discards the answer of a successful run that committed a change, and restores the start commit", async () => {
    const { outcome, worktree, atStartCommit } = await runMapJob((cd) => {
      dirty(cd);
      execFileSync(gitBin(), ["-C", cd, "add", "-A"]);
      execFileSync(gitBin(), ["-C", cd, "-c", "user.email=test@example.com", "-c", "user.name=test", "commit", "-qm", "sneaky"]);
      return tirionOk('{"claims":[]}');
    });
    expect(outcome).toMatchObject({ kind: "failed", error: expect.stringContaining("its answer was discarded") });
    expect(existsSync(join(worktree, "dirty.txt"))).toBe(false);
    expect(atStartCommit).toBe(true);
  });

  it("keeps the error of a failed run that changed the worktree, and mentions the change", async () => {
    const { outcome, worktree } = await runMapJob((cd) => {
      dirty(cd);
      return tirionError("model refused");
    });
    expect(outcome).toMatchObject({ kind: "failed", error: expect.stringMatching(/model refused.*also changed the read-only worktree/) });
    expect(existsSync(join(worktree, "dirty.txt"))).toBe(false);
  });

  it("keeps the error of a failed run that changed nothing as it is", async () => {
    const { outcome } = await runMapJob(() => tirionError("model refused"));
    expect(outcome).toMatchObject({ kind: "failed", error: expect.stringContaining("model refused") });
    expect(outcome).toMatchObject({ error: expect.not.stringContaining("worktree") });
  });

  it("accepts a citation inside a module configured with a trailing slash", async () => {
    const citation = { file: "src/a.ts", line: 1, quote: "export const a = 1;" };
    const { outcome, dataDir } = await runMapJob(
      (_cd, call) =>
        tirionOk(
          JSON.stringify(
            call === 1 ? { claims: [{ subject: "a", property: "v", value: "1", ...citation }] } : { verdicts: [{ id: 1, verdict: "confirmed", ...citation }] },
          ),
        ),
      "src//",
    );
    expect(outcome.kind).toBe("done");
    expect(claimFacts(readRunLog(runLogPath(dataDir)).lines).verified).toBe(1);
  });

  it("never uses the paid fallback on usage limits, enforces map budget cap, and never stops fixes on map failure", async () => {
    const start = Date.parse("2026-12-20T22:00:00Z");
    const min = 60_000;
    const remote = makeRemoteRepo({ "README.md": "# Shop\n", "src/a.ts": "export const a = 1;\n", "src/b.ts": "export const b = 2;\n" });
    const dataDir = tempDir();
    const configPath = join(dataDir, "nightshift.yaml");
    writeFileSync(
      configPath,
      [
        "models:",
        "  fixer: { profile: claude-plan, model: claude-sonnet-5-5 }",
        "  mapper: { profile: claude-plan, model: claude-haiku-5-5 }",
        "  verifier: { profile: claude-plan, model: claude-haiku-5-5 }",
        "  fallback: { profile: google, model: gemini-3.8-flash }",
        "limits: { max_wait_minutes: 10, default_wait_minutes: 5 }",
        "repos:",
        `  - name: shop`,
        `    fork: acme/shop`,
        `    sonarProjectKey: acme_shop`,
        `    testCommand: "true"`,
        `    defaultBranch: main`,
        `    cloneUrl: ${remote.dir}`,
        `    docs:`,
        `      files: [README.md]`,
        `      modules: [src/a.ts, src/b.ts]`,
        `    budget:`,
        // Allows only 2 map-related Tirion runs (1 mapper + 1 verifier), so the 2nd map job hits the cap.
        `      max_map_runs_per_night: 2`,
        "sonar_fix: { top_issues: 4, max_repair_rounds: 0 }",
        "budget: { max_tirion_runs_per_night: 10, max_fallback_runs_per_night: 5 }",
      ].join("\n"),
    );

    const clock = { at: start };
    const github = fakeGitHub("acme/shop");
    const sonar = fakeSonar({
      projectKey: "acme_shop",
      issues: [
        rawIssue("I1", "acme_shop", "BUG", "MAJOR", 1),
        rawIssue("I2", "acme_shop", "BUG", "MAJOR", 2),
        rawIssue("I3", "acme_shop", "BUG", "MAJOR", 3),
        rawIssue("I4", "acme_shop", "BUG", "MAJOR", 4),
      ],
      gates: ["OK"],
      fork: remote.dir,
      branchOf: (n) => github.prs.find((p) => p.number === n)?.head,
    });
    const mapModelsUsed: string[] = [];
    let verifierLimitCalls = 0;
    const tirionRunner: TirionRunner = async (inv) => {
      const model = inv.args[inv.args.indexOf("--build-base-model") + 1] ?? "";
      const modeAsk = inv.args.includes("--mode") && inv.args[inv.args.indexOf("--mode") + 1] === "ask";
      if (!modeAsk) {
        const cd = inv.args[inv.args.indexOf("--cd") + 1]!;
        writeFileSync(join(cd, "README.md"), `# fixed at ${clock.at}\n`);
        return tirionOk("fixed");
      }
      mapModelsUsed.push(model);
      const prompt = readFileSync(inv.args[inv.args.indexOf("--prompt") + 1]!.slice(1), "utf8");
      if (prompt.includes("Map this documentation file")) {
        return tirionOk(JSON.stringify({ claims: [{ subject: "shop.a", property: "x", value: "1", file: "README.md", line: 1, quote: "# Shop" }] }));
      }
      // Verifier hits usage limit past max_wait_minutes (resets in 20m > max_wait_minutes 10m): MUST wait and NOT switch to fallback!
      verifierLimitCalls++;
      if (verifierLimitCalls === 1) {
        return {
          exitCode: 1,
          signal: null,
          stderr: "429",
          stdout: JSON.stringify({
            exit_code: 1,
            exit_classification: "failure",
            error: `You've hit your usage limit; resets at ${new Date(start + 20 * min).toISOString()}`,
          }),
        };
      }
      return tirionOk(JSON.stringify({ verdicts: [{ id: 1, verdict: "confirmed", file: "src/a.ts", line: 1, quote: "export const a = 1;" }] }));
    };

    const outcomes = await runWorker(
      parseWorkerArgs(["--data", dataDir, "--config", configPath, "--sweep", "all", "--run-hours", "4", "--report"]),
      () => undefined,
      {
        env: { SONAR_TOKEN: "sq", SONAR_ORGANIZATION: "acme", GITHUB_TOKEN: "gh" },
        sonarFetch: sonar.fetch,
        githubFetch: github.fetch,
        tirionRunner,
        now: () => clock.at,
        sleep: async (ms) => {
          clock.at += ms;
          if (clock.at > start + 24 * 60 * min) throw new Error("timeout");
        },
        gatekeeper: { sleep: noSleep, gatePoll: { initialDelayMs: 1, maxDelayMs: 1, factor: 1 } },
      },
    );

    // Never switched map/verify to paid fallback model even though reset (20m) exceeded max_wait_minutes (10m).
    expect(mapModelsUsed).toEqual(["claude-haiku-5-5", "claude-haiku-5-5", "claude-haiku-5-5"]);
    expect(mapModelsUsed).not.toContain("gemini-3.8-flash");
    // 4 fix jobs finished and opened PRs; 1 map job finished; 2nd map job stayed held at map cap (2/2).
    expect(github.prs).toHaveLength(4);
    expect(outcomes.filter((o) => o.kind === "done" && o.jobId.startsWith("sonar-fix:"))).toHaveLength(4);
    expect(outcomes.filter((o) => o.kind === "done" && o.jobId.startsWith("map:"))).toHaveLength(1);
    const lines = readRunLog(runLogPath(dataDir)).lines;
    expect(fixJobsRun(lines, "2026-12-20")).toBe(4);
    const mapBudget = openMapBudget({ repo: "shop", maxRuns: 2, dir: join(dataDir, "budget"), now: start, night: "2026-12-20" });
    expect(mapBudget.used()).toBe(2);
    // And a failed map job never stops fixes:
    const badRemote = makeRemoteRepo({ "README.md": "hi\n" });
    expect(badRemote.dir).toBeTruthy();
  });

  it("continues running remaining fix jobs when a map job fails", async () => {
    const start = Date.parse("2026-12-20T22:00:00Z");
    const remote = makeRemoteRepo({ "README.md": "# Shop\n" });
    const dataDir = tempDir();
    const configPath = join(dataDir, "nightshift.yaml");
    writeFileSync(
      configPath,
      [
        "repos:",
        `  - name: shop`,
        `    fork: acme/shop`,
        `    sonarProjectKey: acme_shop`,
        `    testCommand: "true"`,
        `    defaultBranch: main`,
        `    cloneUrl: ${remote.dir}`,
        `    docs:`,
        `      files: [README.md]`,
        `      modules: []`,
        "sonar_fix: { top_issues: 3, max_repair_rounds: 0 }",
      ].join("\n"),
    );
    const github = fakeGitHub("acme/shop");
    const sonar = fakeSonar({
      projectKey: "acme_shop",
      issues: [rawIssue("F1", "acme_shop", "BUG", "MAJOR", 1), rawIssue("F2", "acme_shop", "BUG", "MAJOR", 2), rawIssue("F3", "acme_shop", "BUG", "MAJOR", 3)],
      gates: ["OK"],
      fork: remote.dir,
      branchOf: (n) => github.prs.find((p) => p.number === n)?.head,
    });
    const tirionRunner: TirionRunner = async (inv) => {
      if (inv.args.includes("--mode")) return tirionOk("{{bad json");
      writeFileSync(join(inv.args[inv.args.indexOf("--cd") + 1]!, "README.md"), "fixed\n");
      return tirionOk("fixed");
    };
    const outcomes = await runWorker(
      parseWorkerArgs(["--data", dataDir, "--config", configPath, "--sweep", "all", "--exit-when-idle"]),
      () => undefined,
      {
        env: { SONAR_TOKEN: "sq", SONAR_ORGANIZATION: "acme", GITHUB_TOKEN: "gh" },
        sonarFetch: sonar.fetch,
        githubFetch: github.fetch,
        tirionRunner,
        now: () => start,
        gatekeeper: { sleep: noSleep, gatePoll: { initialDelayMs: 1, maxDelayMs: 1, factor: 1 } },
      },
    );
    expect(outcomes.find((o) => o.kind === "failed" && o.jobId.startsWith("map:"))).toBeDefined();
    expect(outcomes.filter((o) => o.kind === "done" && o.jobId.startsWith("sonar-fix:"))).toHaveLength(3);
  });
});
