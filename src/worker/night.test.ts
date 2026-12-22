import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { fakeGitHub, fakeSonar, makeFork, rawIssue } from "../../test/fixtures/gatekeeper/fakes.js";
import { ensureBaseCheckout, ensureClone } from "../gatekeeper/git.js";
import { readRunLog, type RunLogLine } from "../gatekeeper/run-log.js";
import { nextSweepJob, runLogPath } from "../gatekeeper/sonar-fix.js";
import { openJobQueue } from "../jobs/queue.js";
import { queuePath } from "../paths.js";
import type { SonarFetch } from "../sonar/http.js";
import { tempDir, waitFor } from "../test-helpers.js";
import type { TirionRunner } from "../tirion/runner.js";
import { verifyNightStores } from "../verify/verify-log.js";
import { parseWorkerArgs } from "./args.js";
import { durableRunsPath } from "./durable.js";
import { GATE_SETTLE_MS, WAIT_HEARTBEAT_MS, closeNight, nightPath, openNight } from "./night.js";
import { runWorker } from "./run.js";

const START = Date.parse("2025-01-10T22:00:00.000Z");
const MIN = 60_000;
const HOUR = 60 * MIN;
const NIGHT = "2025-01-10";
const iso = (ms: number): string => new Date(ms).toISOString();
const smell = (key: string, line: number) => rawIssue(key, "acme_shop", "CODE_SMELL", "MINOR", line);

type Of<K extends RunLogLine["kind"]> = Extract<RunLogLine, { kind: K }>;

interface Scenario {
  readonly issues: Record<string, unknown>[];
  readonly topIssues?: number;
  readonly maxRuns?: number;
  /** Tirion answers with a usage limit that resets at this time, until then. */
  readonly limitedUntil?: number;
  readonly gates?: readonly ("OK" | "ERROR")[];
}

/** A night run on a fake clock that only moves when the worker sleeps (or `clock.at` is set). */
function setup(scenario: Scenario) {
  const dataDir = tempDir();
  const fork = makeFork();
  const configPath = join(dataDir, "nightshift.yaml");
  writeFileSync(
    configPath,
    [
      "repos:",
      `  - { name: shop, fork: acme/shop, sonarProjectKey: acme_shop, testCommand: "true", defaultBranch: main, cloneUrl: ${fork}, gateTimeoutMinutes: 120 }`,
      `sonar_fix: { top_issues: ${scenario.topIssues ?? 5}, max_repair_rounds: 1 }`,
      `budget: { max_tirion_runs_per_night: ${scenario.maxRuns ?? 20} }`,
    ].join("\n"),
  );
  const clock = { at: START };
  const github = fakeGitHub("acme/shop");
  const sonar = fakeSonar({ projectKey: "acme_shop", issues: scenario.issues, gates: scenario.gates ?? ["OK"], fork, branchOf: (n) => github.prs.find((p) => p.number === n)?.head });
  const gate = { pending: false, down: false };
  const sonarFetch: SonarFetch = async (url, init) => {
    if (gate.down) return { status: 400, ok: false, text: async () => '{"errors":[{"msg":"down"}]}' };
    if (gate.pending && url.includes("project_pull_requests/list")) return { status: 200, ok: true, text: async () => '{"pullRequests":[]}' };
    if (gate.pending && url.includes("project_status")) return { status: 404, ok: false, text: async () => '{"errors":[{"msg":"not ready"}]}' };
    return sonar.fetch(url, init);
  };
  const tirion = { runs: [] as number[], limitedUntil: scenario.limitedUntil ?? 0 };
  const tirionRunner: TirionRunner = async (inv) => {
    tirion.runs.push(clock.at);
    if (clock.at < tirion.limitedUntil) {
      const error = `You've hit your usage limit; resets at ${iso(tirion.limitedUntil)}`;
      return { exitCode: 1, signal: null, stderr: "429", stdout: JSON.stringify({ schema_version: 1, exit_code: 1, exit_classification: "failure", session_id: "s", error }) };
    }
    writeFileSync(join(inv.args[inv.args.indexOf("--cd") + 1] ?? "", "README.md"), `fixed ${tirion.runs.length}\n`);
    return { exitCode: 0, signal: null, stderr: "", stdout: JSON.stringify({ schema_version: 1, exit_code: 0, exit_classification: "success", session_id: "s", final_text: "ok" }) };
  };
  const messages: string[] = [];
  const now = () => clock.at;
  /** `hangAt`: from that time on the worker's sleep never returns, like a process that was killed. */
  const run = (hours: number, hangAt = Infinity, onHang: () => void = () => undefined) =>
    runWorker(parseWorkerArgs(["--data", dataDir, "--config", configPath, "--sweep", "all", "--run-hours", String(hours), "--report"]), (m) => void messages.push(m), {
      env: { SONAR_TOKEN: "sq", SONAR_ORGANIZATION: "acme", GITHUB_TOKEN: "gh" },
      sonarFetch,
      githubFetch: github.fetch,
      tirionRunner,
      now,
      sleep: async (ms) => {
        if (clock.at >= hangAt) {
          onHang();
          return new Promise<never>(() => undefined);
        }
        clock.at += ms;
        if (clock.at > START + 48 * HOUR) throw new Error("the night never ended");
      },
      gatekeeper: { sleep: async () => undefined, gatePoll: { initialDelayMs: 5 * MIN, maxDelayMs: 5 * MIN, factor: 1 } },
    });
  const lines = <K extends RunLogLine["kind"]>(kind: K): Of<K>[] => readRunLog(runLogPath(dataDir)).lines.filter((l): l is Of<K> => l.kind === kind);
  const jobs = (prefix: string) => {
    const queue = openJobQueue({ filePath: queuePath(dataDir), now });
    try {
      return queue.list().filter((item) => item.idempotencyKey.startsWith(prefix)).map((item) => [item.idempotencyKey, item.state]);
    } finally {
      queue.close?.();
    }
  };
  const report = () => readFileSync(join(dataDir, "reports", "morning-2025-01-11.md"), "utf8");
  return { dataDir, clock, github, gate, tirion, messages, run, lines, jobs, report };
}

describe("a night run", () => {
  it("sleeps until limited jobs may run again instead of exiting, and passes verify-log", async () => {
    const reset = START + 30 * MIN;
    const s = setup({ issues: [smell("A", 1), smell("B", 2)], limitedUntil: reset });
    await s.run(7);

    expect(s.jobs("sonar-fix:")).toEqual([["sonar-fix:shop:A", "done"], ["sonar-fix:shop:B", "done"]]);
    expect(s.tirion.runs).toEqual([START, START, reset, reset]);
    expect(s.github.created()).toBe(2);
    // it stayed up for the whole window and signed off at the deadline
    expect(s.lines("night-end")).toEqual([expect.objectContaining({ at: iso(START + 7 * HOUR), notFinished: [] })]);

    // the first heartbeat names what it waits for; then one every 10 minutes while waiting
    const beats = s.lines("night-wait");
    expect(beats[0]).toMatchObject({ at: iso(START), until: iso(reset), waitingFor: expect.stringContaining("limited: ") });
    const gaps = beats.slice(1).map((b, i) => Date.parse(b.at) - Date.parse(beats[i]?.at ?? ""));
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(WAIT_HEARTBEAT_MS);
    expect(Math.max(...gaps)).toBeLessThanOrEqual(WAIT_HEARTBEAT_MS + 5 * MIN);

    const verified = await verifyNightStores({ dataDir: s.dataDir, runStorePath: durableRunsPath(s.dataDir) });
    expect(verified.report).toContain("PASS: verified 6 store(s)");
  }, 60_000);

  it("sweeps again when the queue runs dry, passing over attempted issues before taking the top N", async () => {
    const issues = [smell("A", 1), smell("B", 2), smell("C", 3)];
    const s = setup({ issues, topIssues: 1 });
    const night = s.run(1);
    await night;

    // one new issue per sweep, each sweep under its own id; the sweeps after C found nothing
    expect(s.jobs("sonar-fix:")).toEqual([["sonar-fix:shop:A", "done"], ["sonar-fix:shop:B", "done"], ["sonar-fix:shop:C", "done"]]);
    const sweeps = s.jobs("sonar-sweep:").map(([id]) => id);
    expect(sweeps.slice(0, 3)).toEqual([`sonar-sweep:shop:${NIGHT}`, `sonar-sweep:shop:${NIGHT}:2`, `sonar-sweep:shop:${NIGHT}:3`]);
    expect(new Set(sweeps).size).toBe(sweeps.length);

    const at = s.lines("step").filter((l) => l.step === "sweep").map((l) => Date.parse(l.at));
    expect(at.slice(3).map((t, i) => t - (at[i + 2] ?? 0)).slice(1)).toEqual([15 * MIN, 15 * MIN, 15 * MIN]);
    const notes = s.lines("night-note").map((l) => l.message);
    expect(notes).toEqual([expect.stringContaining("no new issues left; sweeping again every 15 min")]);
    // sweeps that found nothing new stay out of the report's timeline
    expect(s.report().match(/checked SonarQube for shop/g)?.length).toBeLessThanOrEqual(6);
  }, 60_000);

  it("picks up an issue that appears later, and says so when a sweep fails", async () => {
    const issues: Record<string, unknown>[] = [];
    const s = setup({ issues });
    s.gate.down = true;
    let hung = false;
    void s.run(2, START + 20 * MIN, () => void (hung = true));
    await waitFor(() => hung, 20_000);
    expect(s.lines("night-note").map((l) => l.message)).toEqual([expect.stringContaining("the last sweep failed")]);

    s.gate.down = false;
    issues.push(smell("LATE", 1));
    await s.run(2);
    expect(s.jobs("sonar-fix:")).toEqual([["sonar-fix:shop:LATE", "done"]]);
  }, 60_000);

  it("failing sweeps never end the night, and a restart sweeps again under a new id", async () => {
    const s = setup({ issues: [smell("A", 1)] });
    s.gate.down = true;
    let hung = false;
    void s.run(2, START + 5 * MIN, () => void (hung = true));
    await waitFor(() => hung, 20_000);
    expect(s.jobs("sonar-sweep:")).toEqual([[`sonar-sweep:shop:${NIGHT}`, "failed"]]);

    // the restart finds SonarQube still down: it keeps retrying every 15 minutes up to the deadline
    await s.run(2);
    const sweeps = s.jobs("sonar-sweep:");
    expect(sweeps.length).toBeGreaterThanOrEqual(8);
    expect(sweeps.every(([, state]) => state === "failed")).toBe(true);
    expect(new Set(sweeps.map(([id]) => id)).size).toBe(sweeps.length);
    expect(s.lines("night-end").map((l) => l.at)).toEqual([iso(START + 2 * HOUR)]);
    expect(s.lines("worker-end")).toEqual([expect.objectContaining({ ok: true })]);
  }, 60_000);

  it("a restart after a failed first sweep sweeps at once when SonarQube is back", async () => {
    const s = setup({ issues: [smell("A", 1)] });
    s.gate.down = true;
    let hung = false;
    void s.run(2, START + 5 * MIN, () => void (hung = true));
    await waitFor(() => hung, 20_000);
    s.gate.down = false;
    const restartedAt = s.clock.at;
    await s.run(2);
    expect(s.tirion.runs).toEqual([restartedAt]);
    expect(s.jobs("sonar-sweep:")[1]).toEqual([`sonar-sweep:shop:${NIGHT}:2`, "done"]);
  }, 60_000);

  it("a restart keeps the first deadline, night and budget, even past 12:00 UTC", async () => {
    const s = setup({ issues: [smell("A", 1)] });
    s.clock.at = START + 13 * HOUR; // 11:00 UTC: the window crosses into the next night's key
    const start = s.clock.at;
    let hung = false;
    void s.run(3, start + 2 * HOUR, () => void (hung = true));
    await waitFor(() => hung, 20_000);

    await s.run(7); // asks for more hours; the persisted deadline wins
    expect(s.lines("worker-start").map((l) => [l.night, l.deadline])).toEqual([
      [NIGHT, iso(start + 3 * HOUR)],
      [NIGHT, iso(start + 3 * HOUR)],
    ]);
    expect(s.lines("worker-start")[1]?.budgetUsed).toBe(1);
    expect(s.lines("night-end").map((l) => l.at)).toEqual([iso(start + 3 * HOUR)]);
    expect(s.messages.some((m) => m.startsWith("recovered stale durable run"))).toBe(true);
    expect(s.tirion.runs).toHaveLength(1);
  }, 60_000);

  it("stays up without new fixes or sweeps once the Tirion budget is used up", async () => {
    const s = setup({ issues: [smell("A", 1), smell("B", 2), smell("C", 3)], topIssues: 2, maxRuns: 1 });
    await s.run(3);

    expect(s.tirion.runs).toHaveLength(1);
    expect(s.jobs("sonar-sweep:")).toHaveLength(1);
    expect(s.lines("night-note").map((l) => l.message)).toEqual([expect.stringContaining("tirion budget used up (1/1); staying up until")]);
    const end = s.lines("night-end")[0];
    expect(end?.at).toBe(iso(START + 3 * HOUR));
    expect(end?.notFinished).toEqual([{ jobId: "sonar-fix:shop:B", reason: expect.stringContaining("spend budget reached"), until: "2025-01-11T12:00:00.000Z" }]);
    expect(s.report()).toContain("1 fix job not finished when the night ended (not failed)");
    expect(s.report()).toContain("not finished (held: spend budget reached");
    expect(s.report()).not.toContain("failed outright");
  }, 60_000);

  it("after the deadline settles pending gates for at most 45 minutes and leaves limited jobs unfinished", async () => {
    const issues = [smell("GATE", 1)];
    const s = setup({ issues });
    s.gate.pending = true;
    let hung = false;
    void s.run(1, START + 20 * MIN, () => void (hung = true));
    await waitFor(() => hung, 20_000);
    // a second issue hits a limit that outlasts the night
    writeQueuedFix(s.dataDir, "LIM", s.clock.at);
    s.tirion.limitedUntil = START + 20 * HOUR;
    await s.run(1);

    const deadline = START + HOUR;
    const end = s.lines("night-end")[0];
    expect(end?.at).toBe(iso(deadline + GATE_SETTLE_MS));
    expect(end?.notFinished.map((j) => [j.jobId, j.reason.split(":")[0]])).toEqual([
      ["sonar-fix:shop:GATE", "gate-wait"],
      ["sonar-fix:shop:LIM", "limited"],
    ]);
    expect(s.tirion.runs.every((t) => t < deadline)).toBe(true);
    expect(s.github.prs).toEqual([expect.objectContaining({ state: "open" })]);
    expect(s.lines("worker-end").at(-1)?.ok).toBe(true);
    expect(s.report()).toContain("2 fix jobs not finished when the night ended (not failed)");
    expect(s.report()).not.toContain("the log doesn't say why");
    expect(JSON.parse(readFileSync(nightPath(s.dataDir), "utf8"))).toMatchObject({ endedAt: deadline + GATE_SETTLE_MS });
  }, 60_000);

  it("limited jobs alone do not delay the exit", async () => {
    const s = setup({ issues: [smell("A", 1)], limitedUntil: START + 20 * HOUR });
    await s.run(0.5);
    expect(s.lines("night-end")[0]).toMatchObject({ at: iso(START + 30 * MIN), notFinished: [expect.objectContaining({ jobId: "sonar-fix:shop:A" })] });
    expect(s.lines("job-outcome").some((l) => l.outcome === "failed")).toBe(false);
  }, 60_000);

  it("a gate that answers after the deadline finishes its job, then the worker exits at once", async () => {
    const s = setup({ issues: [smell("A", 1)] });
    s.gate.pending = true;
    let hung = false;
    void s.run(1, START + 65 * MIN, () => void (hung = true));
    await waitFor(() => hung, 20_000);
    s.gate.pending = false;
    writeQueuedFix(s.dataDir, "NEW", s.clock.at);
    await s.run(1);
    expect(s.jobs("sonar-fix:")).toEqual([["sonar-fix:shop:A", "done"], ["sonar-fix:shop:NEW", "queued"]]);
    expect(s.tirion.runs).toHaveLength(1);
    const end = s.lines("night-end")[0];
    expect(Date.parse(end?.at ?? "")).toBeLessThan(START + HOUR + GATE_SETTLE_MS);
    expect(end?.notFinished.map((j) => j.jobId)).toEqual(["sonar-fix:shop:NEW"]);
  }, 60_000);
});

describe("a gate that fails after the deadline", () => {
  it("starts no repair run and leaves the job unfinished with its PR open", async () => {
    const s = setup({ issues: [smell("A", 1)], gates: ["ERROR"] });
    s.gate.pending = true;
    let hung = false;
    void s.run(1, START + 65 * MIN, () => void (hung = true));
    await waitFor(() => hung, 20_000);
    s.gate.pending = false;
    await s.run(1);
    expect(s.tirion.runs).toHaveLength(1);
    expect(s.github.prs[0]?.state).toBe("open");
    const end = s.lines("night-end")[0];
    expect(end?.notFinished).toEqual([expect.objectContaining({ jobId: "sonar-fix:shop:A", reason: "held: night window over; fix-1 not started" })]);
    expect(Date.parse(end?.at ?? "")).toBeLessThan(START + HOUR + GATE_SETTLE_MS);
  }, 60_000);
});

/** Puts a fix job in the queue file, as a sweep would. */
function writeQueuedFix(dataDir: string, key: string, now: number): void {
  const queue = openJobQueue({ filePath: queuePath(dataDir), now: () => now });
  const issue = { key, rule: "typescript:S1", message: "m", component: "acme_shop:README.md", path: "README.md", impacts: [], tags: [] };
  queue.enqueue({ idempotencyKey: `sonar-fix:shop:${key}`, kind: "sonar-fix", payload: { repo: "shop", step_id: `sonar-fix:shop:${key}`, payload: { issue } } });
  queue.close?.();
}

describe("openNight", () => {
  it("continues an unfinished night and opens a new one after a clean end or a day", () => {
    const dir = tempDir();
    const first = openNight(dir, 7, START);
    expect(first).toEqual({ window: { night: NIGHT, startedAt: START, deadline: START + 7 * HOUR }, resumed: false });
    // a late restart in the same night still gets the original deadline
    expect(openNight(dir, 7, START + 10 * HOUR)).toEqual({ window: first.window, resumed: true });
    expect(openNight(dir, 7, START + 24 * HOUR).resumed).toBe(false);

    closeNight(dir, first.window, START + 7 * HOUR);
    expect(openNight(dir, 1, START + 8 * HOUR)).toMatchObject({ window: { deadline: START + 9 * HOUR }, resumed: false });
  });

  it("starts afresh when the file does not hold a night", () => {
    const dir = tempDir();
    for (const text of ["{torn", "null", '{"night":1}']) {
      writeFileSync(nightPath(dir), text);
      expect(openNight(dir, 1, START).resumed).toBe(false);
    }
  });
});

describe("nextSweepJob", () => {
  it("never reuses an id", () => {
    expect(nextSweepJob("shop", NIGHT, []).step_id).toBe(`sonar-sweep:shop:${NIGHT}`);
    expect(nextSweepJob("shop", NIGHT, [`sonar-sweep:shop:${NIGHT}`, `sonar-sweep:shop:${NIGHT}:2`]).step_id).toBe(`sonar-sweep:shop:${NIGHT}:3`);
  });
});

describe("a missing base checkout under a relative data dir", () => {
  it("is cloned to that path, not to one nested inside it", async () => {
    const dir = relative(process.cwd(), tempDir());
    mkdirSync(dir, { recursive: true });
    const fork = makeFork();
    await ensureBaseCheckout(join(dir, "repos", "a"), "main", { remoteUrl: fork }, { command: "mkdir node_modules", timeoutMs: 10_000 });
    expect(existsSync(join(dir, "repos", "a", "node_modules"))).toBe(true);
    await ensureClone(join(dir, "repos", "b"), "main", { remoteUrl: fork });
    expect(existsSync(join(dir, "repos", "b", ".git"))).toBe(true);
  });
});
