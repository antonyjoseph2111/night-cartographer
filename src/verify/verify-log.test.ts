import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  GENESIS_HASH,
  appendRunLog,
  buildRunManifest,
  canonicalJson,
  computeRunLogHash,
  fileSha256,
  lastRunLogHash,
  readPackageVersion,
  verifyRunLogChain,
} from "../gatekeeper/run-log.js";
import { runLogPath } from "../gatekeeper/sonar-fix.js";
import { tempDir } from "../test-helpers.js";
import { parseWorkerArgs } from "../worker/args.js";
import { durableRunsPath } from "../worker/durable.js";
import { runWorker } from "../worker/run.js";
import { parseVerifyLogArgs, verifyNightStores, type VerifyLogOptions } from "./verify-log.js";

/** `verifyNightStores` with the run store inside `dataDir`, so no test reads the checkout's own `.omega/`. */
const verify = (options: VerifyLogOptions) => verifyNightStores({ runStorePath: durableRunsPath(options.dataDir), ...options });

describe("hash-chained run-log", () => {
  it("chains every appended line from GENESIS_HASH and verifies a 6h+ log", () => {
    const file = join(tempDir(), "run-log.jsonl");
    appendRunLog(file, {
      kind: "worker-start",
      at: "2026-12-20T00:00:00.000Z",
      workerId: "w1",
      night: "2026-12-19",
      recoveredJobs: [],
      budgetUsed: 0,
      budgetMax: 80,
    });
    appendRunLog(file, {
      kind: "durable-run",
      at: "2026-12-20T03:00:00.000Z",
      runId: "r1",
      status: "queued",
    });
    appendRunLog(file, {
      kind: "worker-end",
      at: "2026-12-20T06:00:01.000Z",
      workerId: "w1",
      ok: true,
      budgetUsed: 1,
      budgetMax: 80,
    });

    const lines = readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines).toHaveLength(3);
    expect(lines[0]?.["prevHash"]).toBe(GENESIS_HASH);
    expect(lines[1]?.["prevHash"]).toBe(lines[0]?.["hash"]);
    expect(lines[2]?.["prevHash"]).toBe(lines[1]?.["hash"]);
    expect(canonicalJson({ b: 2, a: [1, undefined, { d: 4, c: 3 }], u: undefined })).toBe('{"a":[1,null,{"c":3,"d":4}],"b":2}');
    expect(computeRunLogHash({ kind: "x" }, GENESIS_HASH)).toMatch(/^[0-9a-f]{64}$/);

    const ok = verifyRunLogChain(file);
    expect(ok.ok).toBe(true);
    expect(ok.lines).toBe(3);
    expect(ok.durableRunIds).toEqual(["r1"]);
    expect(ok.durationMs).toBe(6 * 3_600_000 + 1000);
  });

  it("detects tampering, deleted lines, and logs shorter than 6 hours", () => {
    const file = join(tempDir(), "run-log.jsonl");
    appendRunLog(file, {
      kind: "worker-start",
      at: "2026-12-20T00:00:00.000Z",
      workerId: "w1",
      night: "2026-12-19",
      recoveredJobs: [],
      budgetUsed: 0,
      budgetMax: 80,
    });
    appendRunLog(file, {
      kind: "worker-end",
      at: "2026-12-20T02:00:00.000Z",
      workerId: "w1",
      ok: true,
      budgetUsed: 0,
      budgetMax: 80,
    });

    // Too short (< 6h)
    const shortRes = verifyRunLogChain(file);
    expect(shortRes.ok).toBe(false);
    expect(shortRes.problems.join("\n")).toContain("less than required 6.00h");

    // Passes with 1h requirement
    expect(verifyRunLogChain(file, { minDurationMs: 3_600_000 }).ok).toBe(true);

    // Tamper with line 1 payload
    const raw = readFileSync(file, "utf8").trim().split("\n");
    const tamperedFirst = raw[0]!.replace('"workerId":"w1"', '"workerId":"w2"');
    writeFileSync(file, `${tamperedFirst}\n${raw[1]}\n`);
    const tamperedRes = verifyRunLogChain(file, { minDurationMs: 0 });
    expect(tamperedRes.ok).toBe(false);
    expect(tamperedRes.problems.join("\n")).toContain("line 1: hash mismatch");
  });

  it("reports missing, empty, malformed, backward-time, and broken-chain run logs", () => {
    const dir = tempDir();
    expect(verifyRunLogChain(join(dir, "missing.jsonl")).ok).toBe(false);
    const empty = join(dir, "empty.jsonl");
    writeFileSync(empty, "\n");
    expect(lastRunLogHash(empty)).toBe(GENESIS_HASH);
    expect(verifyRunLogChain(empty).problems[0]).toContain("empty");

    const broken = join(dir, "broken.jsonl");
    writeFileSync(broken, "{not json\n[1,2]\n{\"kind\":\"step\",\"at\":\"bad\"}\n");
    expect(lastRunLogHash(broken)).toMatch(/^[0-9a-f]{64}$/);
    const brokenRes = verifyRunLogChain(broken, { minDurationMs: 0 });
    expect(brokenRes.ok).toBe(false);
    expect(brokenRes.problems).toContain("line 1: invalid JSON");
    expect(brokenRes.problems).toContain("line 2: expected JSON object");
    expect(brokenRes.problems).toContain("line 3: missing or invalid 'at' timestamp");
    expect(brokenRes.problems).toContain("line 3: missing or malformed prevHash");
    expect(brokenRes.problems).toContain("line 3: missing or malformed hash");

    const swapped = join(dir, "swapped.jsonl");
    appendRunLog(swapped, { kind: "worker-start", at: "2026-12-20T06:00:00.000Z", workerId: "w", night: "2026-12-19", recoveredJobs: [], budgetUsed: 0, budgetMax: 1 });
    appendRunLog(swapped, { kind: "worker-end", at: "2026-12-20T01:00:00.000Z", workerId: "w", ok: true, budgetUsed: 0, budgetMax: 1 });
    const backRes = verifyRunLogChain(swapped, { minDurationMs: 0 });
    expect(backRes.ok).toBe(false);
    expect(backRes.problems.join("\n")).toContain("timestamps move backward");

    // Break prevHash link on line 2 while keeping valid hash for that line
    const [l1, l2] = readFileSync(swapped, "utf8").trim().split("\n");
    const obj2 = JSON.parse(l2!) as Record<string, unknown>;
    const wrongPrev = "f".repeat(64);
    const rehashed2 = { ...obj2, prevHash: wrongPrev, hash: computeRunLogHash(obj2, wrongPrev) };
    writeFileSync(swapped, `${l1}\n${JSON.stringify(rehashed2)}\n`);
    const prevMismatch = verifyRunLogChain(swapped, { minDurationMs: 0 });
    expect(prevMismatch.ok).toBe(false);
    expect(prevMismatch.problems.join("\n")).toContain("line 2: prevHash mismatch");
  });
});

describe("verifyNightStores", () => {
  it("verifies all stores from a real worker run and fails on tampering or short span", async () => {
    const dataDir = tempDir();
    mkdirSync(dataDir, { recursive: true });
    let t = Date.parse("2026-12-20T00:00:00.000Z");
    const args = parseWorkerArgs(["--data", dataDir, "--step-ms", "0", "--demo-job", "demo-1", "--exit-when-idle", "--config", join(dataDir, "none.yaml")]);
    await runWorker(args, () => undefined, {
      env: {},
      now: () => {
        const current = t;
        t += 2 * 3_600_000;
        return current;
      },
    });

    const ok = await verify({ dataDir });
    expect(ok.ok).toBe(true);
    expect(ok.checks.every((c) => c.ok)).toBe(true);
    expect(ok.report).toContain("PASS: verified 6 store(s)");

    // Fails when 6h not met if we require 100h
    const tooShort = await verify({ dataDir, minDurationMs: 100 * 3_600_000 });
    expect(tooShort.ok).toBe(false);
    expect(tooShort.report).toContain("FAIL [run-log]");

    // Fails when work-queue is tampered with a corrupt line
    appendFileSync(join(dataDir, "queue.jsonl"), "{corrupt\n");
    const badQueue = await verify({ dataDir });
    expect(badQueue.ok).toBe(false);
    expect(badQueue.report).toContain("FAIL [work-queue]");

    // Fails when run-log is modified
    const logContent = readFileSync(runLogPath(dataDir), "utf8").replace("demo-1", "demo-2");
    writeFileSync(runLogPath(dataDir), logContent);
    const badLog = await verify({ dataDir });
    expect(badLog.ok).toBe(false);
    expect(badLog.report).toContain("FAIL [run-log]");

    // Fails when budget ledger has corrupt line, saga journal is missing, or durable-runs is missing
    writeFileSync(join(dataDir, "budget", "tirion-runs-2026-12-19.jsonl"), "{bad\n");
    rmSync(join(dataDir, "journal.jsonl"));
    rmSync(join(dataDir, "durable-runs.json"));
    rmSync(join(dataDir, "omega-trace.jsonl"));
    writeFileSync(join(dataDir, "queue.jsonl"), "");
    const manyBad = await verify({ dataDir });
    expect(manyBad.ok).toBe(false);
    expect(manyBad.report).toContain("FAIL [omega-durable-runs]");
    expect(manyBad.report).toContain("FAIL [work-queue]");
    expect(manyBad.report).toContain("FAIL [saga-journal]");
    expect(manyBad.report).toContain("FAIL [omega-trace]");
    expect(manyBad.report).toContain("FAIL [budget-ledger]");

    // Also checks missing budget dir, replaced encrypted durable-runs store, and non-object JSONL lines
    rmSync(join(dataDir, "budget"), { recursive: true, force: true });
    writeFileSync(join(dataDir, "queue.jsonl"), "[1]\n");
    writeFileSync(join(dataDir, "journal.jsonl"), "\n");
    writeFileSync(join(dataDir, "omega-trace.jsonl"), "\n");
    writeFileSync(join(dataDir, "durable-runs.json"), "[]\n");
    const extraBad = await verify({ dataDir });
    expect(extraBad.ok).toBe(false);
    expect(extraBad.report).toContain("FAIL [omega-durable-runs]");
    expect(extraBad.report).toContain("line 1 is not a JSON object");
    expect(extraBad.report).toContain("saga journal is empty");
    expect(extraBad.report).toContain("omega trace log is empty");
    expect(extraBad.report).toContain("missing budget directory");

    // A fresh unencrypted empty store reports 0 durable runs
    const emptyDir = tempDir();
    writeFileSync(join(emptyDir, "durable-runs.json"), "[]\n");
    const emptyStoreRes = await verify({ dataDir: emptyDir });
    expect(emptyStoreRes.report).toContain("store contains 0 durable runs");
  }, 30_000);

  it("without --run-store, reads the data dir's store first, then .omega/runs.json under the working directory", async () => {
    const cwd = process.cwd();
    const dataDir = tempDir();
    // a temp working directory: this is the one test that leaves the run store to the default
    process.chdir(tempDir());
    try {
      const storeChecked = async () => (await verifyNightStores({ dataDir })).checks.find((c) => c.store === "omega-durable-runs")?.path;
      expect(await storeChecked()).toBe(durableRunsPath(dataDir));
      mkdirSync(".omega");
      writeFileSync(join(".omega", "runs.json"), "[]\n");
      expect(await storeChecked()).toBe(join(".omega", "runs.json"));
      writeFileSync(durableRunsPath(dataDir), "[]\n");
      expect(await storeChecked()).toBe(durableRunsPath(dataDir));
    } finally {
      process.chdir(cwd);
    }
  });

  it("parses CLI args", () => {
    expect(parseVerifyLogArgs(["--data", "/d"])).toEqual({ dataDir: "/d", minHours: 6 });
    expect(parseVerifyLogArgs(["--data", "/d", "--run-store", "/r.json", "--min-hours", "0.5"])).toEqual({
      dataDir: "/d",
      runStorePath: "/r.json",
      minHours: 0.5,
    });
    expect(() => parseVerifyLogArgs(["--data", "/d", "--min-hours", "-1"])).toThrow("--min-hours must be a non-negative number");
  });

  it("chains run-manifest events and hashes config/package metadata", () => {
    const dir = tempDir();
    const cfg = join(dir, "nightshift.yaml");
    writeFileSync(cfg, "repos: []\n");
    const pkg = join(dir, "package.json");
    writeFileSync(pkg, JSON.stringify({ name: "x", version: "1.5.0" }));
    const manifest = buildRunManifest({
      at: "2026-12-20T00:00:00.000Z",
      workerId: "w1",
      night: "2026-12-19",
      nodeVersion: process.version,
      configHash: fileSha256(cfg),
      omegaVersion: readPackageVersion(pkg),
      repos: [{ name: "r", fork: "o/r", base: "main" }],
      maxTirionRunsPerNight: 80,
      maxFallbackRunsPerNight: 10,
      maxRepairRounds: 2,
      topIssues: 25,
    });
    expect(manifest.configHash).toMatch(/^[0-9a-f]{64}$/);
    expect(manifest.omegaVersion).toBe("1.5.0");
    expect(fileSha256(join(dir, "missing.yaml"))).toBeNull();
    expect(readPackageVersion(join(dir, "missing.json"))).toBeNull();
    const badPkg = join(dir, "bad.json");
    writeFileSync(badPkg, "{not json");
    expect(readPackageVersion(badPkg)).toBeNull();

    const file = join(dir, "run-log.jsonl");
    appendRunLog(file, manifest);
    const verified = verifyRunLogChain(file, { minDurationMs: 0 });
    expect(verified.ok).toBe(true);
    expect(verified.lines).toBe(1);
  });
});
