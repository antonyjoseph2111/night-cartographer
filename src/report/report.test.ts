import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { readRunLog, type RunLogLine } from "../gatekeeper/run-log.js";
import { runLogPath } from "../gatekeeper/sonar-fix.js";
import { tempDir } from "../test-helpers.js";
import type { TirionRunner } from "../tirion/runner.js";
import { parseReportArgs, runReport } from "./cli.js";
import { nightFacts, parseFixJobId, selectNight } from "./facts.js";
import { DISCORD_LIMIT, aiOpener, cleanOpener, discordMessage, generateReport, onboardingPath, openerFacts, postToDiscord, reportJsonPath, reportPath, type PostFetch } from "./generate.js";
import { MORNING_REPORT_SCHEMA } from "./json.js";
import { MAX_BULLETS, checkTimeZone, formatDuration, renderReport } from "./render.js";

const NOW = Date.parse("2026-12-20T07:30:00Z");
const fixture = (night: string) => fileURLToPath(new URL(`../../test/fixtures/report/${night}-night.jsonl`, import.meta.url));

/** A data dir holding one sample night's run log (none for `empty`). */
function dataDirWith(night: string): string {
  const dataDir = tempDir();
  if (night !== "empty") copyFileSync(fixture(night), runLogPath(dataDir));
  return dataDir;
}

async function report(night: string, extra: Partial<Parameters<typeof generateReport>[0]> = {}) {
  return generateReport({ dataDir: dataDirWith(night), timeZone: "UTC", now: NOW, ...extra });
}

const section = (main: string, heading: string): string[] => {
  const lines = main.split("\n");
  const start = lines.indexOf(heading);
  const end = lines.findIndex((l, i) => i > start && (l.startsWith("## ") || l.startsWith("— ")));
  return lines.slice(start + 1, end).filter((l) => l.startsWith("- "));
};
const bullets = (main: string): string[] => {
  const lines = main.split("\n");
  const start = lines.indexOf("Good morning. Here's what happened while you were asleep:");
  return lines.slice(start + 1, lines.indexOf("## What I got wrong")).filter((l) => l.startsWith("- "));
};

describe("every sample night", () => {
  it.each(["good", "restart", "failed", "limit", "empty"])("%s: fits one screen, 1-7 bullets, same facts on every run", async (night) => {
    const dataDir = dataDirWith(night);
    const first = await generateReport({ dataDir, timeZone: "UTC", now: NOW });
    const again = await generateReport({ dataDir, timeZone: "UTC", now: NOW + 3_600_000 });
    expect(again.markdown).toBe(first.markdown);
    expect(again.facts).toEqual(first.facts);
    expect(first.main.split("\n").length).toBeLessThanOrEqual(30);
    expect(bullets(first.main).length).toBeGreaterThanOrEqual(1);
    expect(bullets(first.main).length).toBeLessThanOrEqual(MAX_BULLETS);
    expect(first.markdown).toContain("\n---\n\n## Details");
    expect(first.path).toBe(reportPath(dataDir, "2026-12-20"));
    expect(first.jsonPath).toBe(reportJsonPath(dataDir, "2026-12-20"));
    expect(readFileSync(first.path, "utf8")).toBe(first.markdown);
    expect(again.json.facts).toEqual(first.json.facts);
    const writtenJson = JSON.parse(readFileSync(first.jsonPath, "utf8")) as Record<string, unknown>;
    expect(writtenJson).toEqual(again.json);
    expect(writtenJson["schema"]).toBe(MORNING_REPORT_SCHEMA);
    expect(writtenJson["date"]).toBe(first.date);
    expect(first.markdown).not.toContain("AI-written)_");
    expect(first.posted).toBe(false);
  });
});

describe("a good night", () => {
  it("counts the fixes, lists the repaired gate rejection, and links the PRs", async () => {
    const r = await report("good");
    expect(r.facts.fixJobs.map((j) => [j.jobId, j.repo, j.rule, j.result, j.rounds, j.prNumber, j.gates.map((g) => g.status)])).toEqual([
      ["sonar-fix:shop:AY-1", "shop", "typescript:S2259", "passed", 1, 7, ["OK"]],
      ["sonar-fix:api:AY-2", "api", "typescript:S5332", "passed", 2, 3, ["ERROR", "OK"]],
    ]);
    expect(r.facts).toMatchObject({
      night: "2026-12-19",
      start: Date.parse("2026-12-20T01:00:00.000Z"),
      end: Date.parse("2026-12-20T02:58:10.000Z"),
      ending: "clean",
      budget: { used: 3, max: 20 },
      models: ["claude-plan/claude-sonnet-5-5"],
      durableRuns: [{ runId: "durable_run_good", status: "succeeded" }],
      restarts: [],
      limits: [],
      unreadable: 0,
    });
    expect(bullets(r.main)).toEqual([
      "- Tried 2 SonarQube issues across 2 repos. 2 fixed with a green gate.",
      "- On shift 01:00–02:58 (1h 58m). Used 3 of 20 Tirion runs.",
      "- 01:00: checked SonarQube for shop: 12 open issues, picked the top 1.",
      "- 01:01: checked SonarQube for api: 4 open issues, picked the top 1.",
      "- 02:41: SonarQube rejected my fix for typescript:S5332 in api. I repaired it on round 2.",
    ]);
    expect(section(r.main, "## What I got wrong")).toEqual(["- Nothing I know of: every fix I tried passed the gate and no job failed."]);
    expect(section(r.main, "## Needs you")).toEqual([
      "- Review 2 PRs with a green gate (I never merge): [PR #7](https://github.com/acme/shop/pull/7), [PR #3](https://github.com/acme/api/pull/3).",
    ]);
    expect(r.details).toContain("| api | typescript:S5332: Using http protocol is insecure. Use https instead. | 2 | ERROR → OK | passed | [PR #3](https://github.com/acme/api/pull/3) |");
    expect(r.details).toContain("- Omega durable run: `durable_run_good` (succeeded)");
    expect(r.details).toContain("- Tirion runs used: 3 of 20");
  });

  it("shows times in the chosen time zone", async () => {
    const r = await report("good", { timeZone: "Europe/Berlin" });
    expect(r.main).toContain("- 03:41: SonarQube rejected my fix");
    expect(r.main).toContain("Times are Europe/Berlin.");
  });
});

describe("more decisions than fit one screen", () => {
  it("lists five, and all of them below", () => {
    const lines = Array.from({ length: 7 }, (_, i) => ({
      kind: "step" as const,
      at: "2026-12-20T02:00:00.000Z",
      jobId: `sonar-fix:shop:K${i}`,
      step: "done",
      outcome: "needs human",
      durationMs: 0,
      model: null,
      sessionId: null,
      prNumber: null,
      gateStatus: null,
      data: { repo: "shop", rule: `ts:S${i}`, needs_human: { reason: `why ${i}.`, options: ["a"] } },
    }));
    const r = renderReport(nightFacts(lines), { timeZone: "UTC", now: NOW });
    expect(section(r.main, "## For you to decide")).toHaveLength(6);
    expect(r.main).toContain('- …and 2 more under "Everything for you to decide" below.');
    expect(r.details).toContain("### Everything for you to decide");
    expect(r.details).toContain("- **ts:S6 in shop**: why 6. Options: (1) a No PR.");
  });
});

describe("a night with a kill and a restart", () => {
  it("says when I went down, which step I resumed from, and that nothing ran twice", async () => {
    const r = await report("restart");
    expect(r.facts.restarts).toEqual([
      {
        downAt: Date.parse("2026-12-20T01:12:00.000Z"),
        upAt: Date.parse("2026-12-20T01:13:00.000Z"),
        jobs: [{ jobId: "sonar-fix:shop:AY-1", resumedStep: { step: "test-0", index: 3, count: 14 }, compensated: [], repeated: [] }],
      },
    ]);
    expect(r.json.facts.restarts).toEqual([
      {
        downAt: Date.parse("2026-12-20T01:12:00.000Z"),
        downAtIso: "2026-12-20T01:12:00.000Z",
        upAt: Date.parse("2026-12-20T01:13:00.000Z"),
        upAtIso: "2026-12-20T01:13:00.000Z",
        jobs: [{ jobId: "sonar-fix:shop:AY-1", resumedStep: { step: "test-0", index: 3, count: 14 }, compensated: [], repeated: [] }],
      },
    ]);
    expect(r.facts.unreadable).toBe(1);
    expect(r.facts.durableRuns).toEqual([{ runId: "durable_run_r", status: "succeeded" }]);
    expect(bullets(r.main)).toContain(
      "- 01:12: I was killed. 01:13: picked up the fix for typescript:S2259 in shop again from step 3 of 14, nothing done twice.",
    );
    // the torn line is admitted, not hidden
    expect(section(r.main, "## What I got wrong")).toEqual([
      "- 1 line of my log couldn't be read (probably cut off by a kill), so this report may miss something.",
    ]);
    expect(r.details).toContain("- Restarts recovered: 1");
  });

  it("admits a step that ran twice", () => {
    const step = (at: string, name: string) =>
      ({ kind: "step", at, jobId: "sonar-fix:shop:K", step: name, outcome: "ok", durationMs: 0, model: null, sessionId: null, prNumber: null, gateStatus: null, stepIndex: 3, stepCount: 14 }) as const;
    const start = (at: string, recoveredJobs: string[]) =>
      ({ kind: "worker-start", at, workerId: "w", night: "2026-12-19", recoveredJobs, budgetUsed: 0, budgetMax: 5 }) as const;
    const lines: RunLogLine[] = [start("2026-12-20T01:00:00Z", []), step("2026-12-20T01:01:00Z", "test-0"), start("2026-12-20T01:02:00Z", ["sonar-fix:shop:K"]), step("2026-12-20T01:03:00Z", "test-0")];
    const r = renderReport(nightFacts(lines), { timeZone: "UTC", now: NOW });
    expect(r.main).toContain("- 01:01: I was killed. 01:02: picked up the fix for K in shop again from step 3 of 14; test-0 ran twice.");
    expect(section(r.main, "## What I got wrong")).toContain("- After the restart at 01:02, test-0 of the fix for K in shop ran twice.");
    // the log stops without a sign-off, and the report says so
    expect(r.main).toContain("My log stops there without a sign-off.");
    expect(section(r.main, "## Needs you")).toContain("- Check whether the worker is still running: it never signed off.");
  });
});

describe("a night where everything failed", () => {
  it("lists every failure plainly, with no PR to praise", async () => {
    const r = await report("failed");
    expect(r.main).toContain("_A rough night, honestly.");
    expect(bullets(r.main)[0]).toBe("- Tried 4 SonarQube issues across 1 repo. 0 fixed with a green gate.");
    expect(section(r.main, "## What I got wrong")).toEqual([
      "- **typescript:S2259 in shop** (src/cart.ts:88): SonarQube still rejected it after 3 rounds (new_coverage 52.0 (LT 80)). I closed [PR #4](https://github.com/acme/shop/pull/4) and kept the branch.",
      "- **typescript:S3776 in shop** (src/cart.ts:40): the tests still failed after 3 rounds, so I never opened a PR.",
      "- **typescript:S1854 in shop** (src/cart.ts:101): SonarQube never gave a verdict on [PR #5](https://github.com/acme/shop/pull/5) in time. It's open, but unchecked.",
      "- **AY-4 in shop**: failed outright: git fetch failed (exit 128): fatal: could not read Username for 'https://github.com'",
    ]);
    expect(section(r.main, "## Needs you")).toEqual([
      "- Check [PR #5](https://github.com/acme/shop/pull/5) by hand: no gate verdict.",
      "- Decide on the closed [PR #4](https://github.com/acme/shop/pull/4): finish it by hand, or delete the branch.",
      "- Decide whether to re-queue the 1 failed job.",
    ]);
    expect(r.main).not.toContain("Review");
    expect(r.details).toContain("| shop | AY-4 | — | — | failed | — |");
    expect(r.details).toContain("| shop | typescript:S1854: Remove this useless assignment to variable \"total\". | 1 | TIMEOUT | gate never answered | [PR #5](https://github.com/acme/shop/pull/5) |");
    expect(r.details).toMatch(/\| typescript:S3776: Refactor this function to reduce its Cognitive [^|]{5,}… \| 3 \|/);
    expect(openerFacts(r.facts)).toMatchObject({ failed: 2, gate_never_answered: 1 });
  });

  it("moves a long list of failures below the divider instead of growing the main report", () => {
    const lines: RunLogLine[] = Array.from({ length: 8 }, (_, i) => ({
      kind: "job-outcome" as const,
      at: `2026-12-20T01:0${i}:00Z`,
      jobId: `sonar-fix:shop:K${i}`,
      outcome: "failed" as const,
      reason: `boom ${i}`,
    }));
    const r = renderReport(nightFacts(lines), { timeZone: "UTC", now: NOW });
    expect(section(r.main, "## What I got wrong")).toHaveLength(6);
    expect(r.main).toContain('…and 3 more under "Everything that went wrong" below.');
    expect(r.details.match(/: failed outright: boom/g)).toHaveLength(8);
  });
});

describe("an empty night", () => {
  it("says nothing ran instead of inventing a night", async () => {
    const r = await report("empty");
    expect(r.facts).toMatchObject({ lines: 0, fixJobs: [], ending: "unknown", start: undefined });
    expect(bullets(r.main)).toEqual(["- Nothing ran: my log for this night is empty, so there's nothing to hand over."]);
    expect(section(r.main, "## What I got wrong")).toEqual(["- Nothing, because nothing ran."]);
    expect(section(r.main, "## Needs you")).toEqual(["- Nothing. The coffee's all yours."]);
    expect(r.details).toContain("- Omega durable run: none recorded");
    expect(r.date).toBe("2026-12-20");
  });
});

describe("a night with a usage-limit wait", () => {
  it("reports how long each wait took, the fallback and the spent budget", async () => {
    const r = await report("limit");
    expect(r.facts.limits).toEqual([
      {
        jobId: "sonar-fix:shop:AY-1",
        at: Date.parse("2026-12-20T01:05:00.100Z"),
        times: 2,
        model: "claude-plan/claude-sonnet-5-5",
        reason: "fix-0: usage limit: You've hit your usage limit for claude-sonnet-5-5",
        until: Date.parse("2026-12-20T01:45:00.000Z"),
        resumedAt: Date.parse("2026-12-20T01:45:00.000Z"),
      },
      {
        jobId: "sonar-fix:shop:AY-2",
        at: Date.parse("2026-12-20T01:09:00.100Z"),
        times: 1,
        model: "claude-plan/claude-sonnet-5-5",
        reason: "fix-0: usage limit: You've hit your usage limit for claude-sonnet-5-5; resets at 2026-12-20T06:00:00Z",
        until: Date.parse("2026-12-20T01:54:00.100Z"),
        resumedAt: Date.parse("2026-12-20T01:54:00.000Z"),
      },
    ]);
    expect(r.facts.fallbacks).toEqual([
      { jobId: "sonar-fix:shop:AY-2", at: Date.parse("2026-12-20T01:54:00.000Z"), model: "google/gemini-3.8-flash", limitedForMs: 2_699_900 },
    ]);
    expect(r.facts.holds.map((h) => h.jobId)).toEqual(["sonar-fix:shop:AY-3"]);
    expect(bullets(r.main)).toEqual([
      "- Tried 2 SonarQube issues across 1 repo. 2 fixed with a green gate. 1 more fix job never got started.",
      "- On shift 01:00–03:30 (2h 30m). Used 2 of 2 Tirion runs.",
      "- 01:00: checked SonarQube for shop: 3 open issues, picked the top 3.",
      "- 01:05: hit the usage limit on claude-plan/claude-sonnet-5-5 (2 times) during the fix for typescript:S2259 in shop; waited 40 min, then carried on.",
      "- 01:09: hit the usage limit on claude-plan/claude-sonnet-5-5 during the fix for typescript:S5332 in shop; waited 45 min, then carried on.",
      "- 01:54: still limited after 45 min, so I switched the fix for typescript:S5332 in shop to google/gemini-3.8-flash.",
      "- 03:30: used up tonight's budget of 2 Tirion runs; 1 fix job had to wait.",
    ]);
    expect(section(r.main, "## Needs you")).toContain("- 1 fix job is still waiting in the queue; it runs when the worker next starts.");
    expect(r.details).toContain("- Models: claude-plan/claude-sonnet-5-5, google/gemini-3.8-flash");
  });

  it("reports when fallback budget is used up and jobs wait for the Claude limit to reset", () => {
    const lines: RunLogLine[] = [
      {
        kind: "worker-start",
        at: "2026-12-20T01:00:00Z",
        workerId: "w",
        night: "2026-12-19",
        recoveredJobs: [],
        budgetUsed: 12,
        budgetMax: 80,
        fallbackBudgetUsed: 10,
        fallbackBudgetMax: 10,
      },
      {
        kind: "job-outcome",
        at: "2026-12-20T02:00:00Z",
        jobId: "sonar-fix:shop:K1",
        outcome: "limited",
        reason: "fix-0: usage limit",
        until: "2026-12-20T06:00:00Z",
        why: "fallback budget used up (10/10), waiting for the Claude limit to reset",
      },
    ];
    const r = renderReport(nightFacts(lines), { timeZone: "UTC", now: NOW });
    expect(r.main).toContain("fallback budget used up (10/10), waiting for the Claude limit to reset");
    expect(r.details).toContain("- Fallback runs used: 10 of 10");
  });

  it("a wait still open when the log ends is reported as still waiting", () => {
    const lines: RunLogLine[] = [
      { kind: "job-outcome", at: "2026-12-20T04:05:00Z", jobId: "sonar-fix:shop:K", outcome: "limited", reason: "usage limit", until: "2026-12-20T04:20:00Z" },
      { kind: "job-outcome", at: "2026-12-20T04:06:00Z", jobId: "sonar-fix:shop:J", outcome: "limited", reason: "usage limit" },
    ];
    const r = renderReport(nightFacts(lines), { timeZone: "UTC", now: NOW });
    expect(r.main).toContain("- 04:05: hit the usage limit on my model during the fix for K in shop; still waiting when the log ends (until 04:20).");
    expect(r.main).toContain("- 04:06: hit the usage limit on my model during the fix for J in shop; still waiting when the log ends.");
  });

  it("caps the bullets at seven", () => {
    const lines: RunLogLine[] = Array.from({ length: 9 }, (_, i) => ({
      kind: "job-outcome" as const,
      at: `2026-12-20T02:0${i}:00Z`,
      jobId: `sonar-fix:shop:K${i}`,
      outcome: "held" as const,
      reason: "queue paused",
    }));
    const r = renderReport(nightFacts(lines), { timeZone: "UTC", now: NOW });
    expect(bullets(r.main)).toHaveLength(MAX_BULLETS);
    expect(bullets(r.main).at(-1)).toBe("- …and 5 more things in the timeline below.");
    expect(r.details.match(/: held the fix for K\d in shop: queue paused\./g)).toHaveLength(9);
  });
});

describe("selecting a night", () => {
  it("reports the latest night by default, or the one asked for", () => {
    const start = (at: string, night: string) => ({ kind: "worker-start", at, workerId: "w", night, recoveredJobs: [], budgetUsed: 0, budgetMax: 1 }) as const;
    const lines: RunLogLine[] = [start("2026-12-19T01:00:00Z", "2026-12-18"), start("2026-12-20T01:00:00Z", "2026-12-19")];
    expect(selectNight(lines).lines).toHaveLength(1);
    expect(selectNight(lines, "2026-12-18").lines).toHaveLength(2);
    expect(selectNight(lines, "2026-01-01").lines).toEqual([]);
    expect(nightFacts([], {}).night).toBeUndefined();
    expect(parseFixJobId("sonar-fix:shop:a:b")).toEqual({ repo: "shop", issueKey: "a:b" });
  });

  it("an error at the end is admitted", () => {
    const lines: RunLogLine[] = [
      { kind: "worker-start", at: "2026-12-20T01:00:00Z", workerId: "w", night: "2026-12-19", recoveredJobs: [], budgetUsed: 0, budgetMax: 1 },
      { kind: "worker-end", at: "2026-12-20T01:30:00Z", workerId: "w", ok: false, budgetUsed: 0, budgetMax: 1, error: "queue file corrupt" },
    ];
    const r = renderReport(nightFacts(lines), { timeZone: "UTC", now: NOW });
    expect(r.main).toContain("I stopped on an error.");
    expect(section(r.main, "## What I got wrong")).toEqual(["- I stopped on an error at 01:30: queue file corrupt."]);
  });

  it("reads a log written before `kind` existed and counts junk lines", () => {
    const path = join(tempDir(), "run-log.jsonl");
    writeFileSync(path, '{"at":"2026-12-20T01:00:00Z","jobId":"x","step":"s","outcome":"ok","durationMs":0}\n[1]\n{"at":3}\n{"at":"x"}\nnot json\n');
    const { lines, unreadable } = readRunLog(path);
    expect(lines.map((l) => l.kind)).toEqual(["step"]);
    expect(unreadable).toBe(4);
  });
});

describe("Discord", () => {
  const capture = () => {
    const sent: { url: string; body: string }[] = [];
    const fetch: PostFetch = async (url, init) => {
      sent.push({ url, body: init.body });
      return { ok: true, status: 204 };
    };
    return { sent, fetch };
  };

  it("posts the main report (not the details) when a webhook is set", async () => {
    const { sent, fetch } = capture();
    const messages: string[] = [];
    const r = await report("good", { discordWebhookUrl: "https://discord.test/hook/secret", discordFetch: fetch, log: (m) => void messages.push(m) });
    expect(r.posted).toBe(true);
    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0]?.body ?? "{}")).toEqual({ content: r.main, allowed_mentions: { parse: [] } });
    expect(messages.join("\n")).not.toContain("secret");
  });

  it("logs a failed post by status only, never the URL, and still writes the file", async () => {
    const messages: string[] = [];
    const r = await report("failed", {
      discordWebhookUrl: "https://discord.test/hook/secret",
      discordFetch: async () => ({ ok: false, status: 401 }),
      log: (m) => void messages.push(m),
    });
    expect(r.posted).toBe(false);
    expect(existsSync(r.path)).toBe(true);
    expect(messages).toContain("discord post failed: the webhook answered 401");
    await expect(postToDiscord("https://discord.test/hook/secret", "x", () => Promise.reject(new Error("https://discord.test/hook/secret unreachable")))).rejects.toThrow(
      /^discord post failed: the webhook could not be reached$/,
    );
  });

  it("passes an AbortSignal timeout and reports timeouts without leaking the URL", async () => {
    let sawSignal = false;
    await postToDiscord(
      "https://discord.test/hook/secret",
      "hi",
      async (_url, init) => {
        sawSignal = init.signal instanceof AbortSignal;
        return { ok: true, status: 204 };
      },
      5_000,
    );
    expect(sawSignal).toBe(true);
    const timeoutError = Object.assign(new Error("The operation was aborted due to timeout: https://discord.test/hook/secret"), { name: "TimeoutError" });
    await expect(postToDiscord("https://discord.test/hook/secret", "x", () => Promise.reject(timeoutError), 250)).rejects.toThrow(
      /^discord post failed: timed out after 250 ms$/,
    );
  });

  it("cuts a long report to one Discord message at a line break, and says where the rest is", () => {
    const long = Array.from({ length: 200 }, (_, i) => `- line ${i}`).join("\n");
    const message = discordMessage(long, "/d/reports/morning.md");
    expect(message.length).toBeLessThanOrEqual(DISCORD_LIMIT);
    expect(message.endsWith("…(cut to fit Discord; the full report is in /d/reports/morning.md)")).toBe(true);
    expect(discordMessage("short", "f")).toBe("short");
    expect(discordMessage("x".repeat(3000), "f").length).toBeLessThanOrEqual(DISCORD_LIMIT);
  });
});

describe("the AI-written opening line", () => {
  const runnerReplying = (finalText: string | null, exitCode = 0): TirionRunner => async () => ({
    exitCode,
    signal: null,
    stderr: "",
    stdout: JSON.stringify({ schema_version: 1, outcome: { status: exitCode === 0 ? "succeeded" : "failed" }, exit_code: exitCode, exit_classification: exitCode === 0 ? "success" : "failure", session_id: "s", final_text: finalText, error: "boom" }),
  });
  const model = { profile: "claude-plan", model: "claude-haiku-5-5" };

  it("is labelled, and the facts around it are unchanged", async () => {
    const plain = await report("good");
    const facts = plain.facts;
    const opener = await aiOpener(facts, { runner: runnerReplying("\n  **Two for two** — smooth shift!\nsecond line"), model, stateDir: tempDir() });
    expect(opener).toBe("Two for two — smooth shift!");
    const withOpener = renderReport(facts, { timeZone: "UTC", now: NOW, opener: opener ?? "" });
    expect(withOpener.main).toContain("> Two for two — smooth shift! _(AI-written)_");
    expect(withOpener.main.replace("\n> Two for two — smooth shift! _(AI-written)_\n", "")).toBe(plain.main);
  });

  it("gets only counts, and the report works without it when the model fails", async () => {
    const { facts } = await report("good");
    expect(openerFacts(facts)).toEqual({
      issues_tried: 2, fixed_with_green_gate: 2, rejected_by_gate: 0, repaired_after_gate_rejection: 1, failed: 0, restarts: 0, usage_limit_waits: 0, ending: "clean",
    });
    expect(await aiOpener(facts, { runner: runnerReplying("hi", 1), model, stateDir: tempDir() })).toBeUndefined();
    expect(await aiOpener(facts, { runner: () => Promise.reject(new Error("no tirion")), model, stateDir: tempDir() })).toBeUndefined();
    const r = await report("good", { opener: async () => undefined });
    expect(r.main).not.toContain("AI-written");
    expect(r.json.opener).toBeNull();
    const withJsonOpener = await report("good", { opener: async () => "Two for two!" });
    expect(withJsonOpener.json.opener).toBe("Two for two!");
    expect(cleanOpener(null)).toBeUndefined();
    expect(cleanOpener("**")).toBeUndefined();
    expect(cleanOpener("x".repeat(300))).toHaveLength(160);
  });
});

describe("the report command", () => {
  it("parses its flags", () => {
    expect(parseReportArgs(["--data", "d"], {})).toEqual({ dataDir: "d", timeZone: "UTC", configPath: "nightshift.yaml", aiOpener: false });
    expect(parseReportArgs(["--data", "d", "--night", "2026-12-19", "--tz", "Europe/London", "--config", "c", "--ai-opener", "--tirion-bin", "/t"], {})).toEqual({
      dataDir: "d", night: "2026-12-19", timeZone: "Europe/London", configPath: "c", aiOpener: true, tirionBin: "/t",
    });
    expect(parseReportArgs(["--data", "d"], { NIGHTSHIFT_TZ: "Asia/Tokyo" }).timeZone).toBe("Asia/Tokyo");
    expect(() => parseReportArgs(["--data", "d", "--night", "yesterday"], {})).toThrow("--night must be YYYY-MM-DD, got yesterday");
    expect(() => parseReportArgs(["--data", "d", "--tz", "Mars/Olympus"], {})).toThrow('unknown time zone "Mars/Olympus"');
    expect(checkTimeZone("UTC")).toBe("UTC");
  });

  it("regenerates from the stored log, posts when DISCORD_WEBHOOK_URL is set, and can ask for an opener", async () => {
    const dataDir = dataDirWith("good");
    const sent: string[] = [];
    const runner: TirionRunner = async (invocation) => {
      sent.push(invocation.args.join(" "));
      return { exitCode: 0, signal: null, stderr: "", stdout: JSON.stringify({ exit_code: 0, exit_classification: "success", session_id: "s", final_text: "Morning!" }) };
    };
    const r = await runReport(
      { dataDir, timeZone: "UTC", configPath: join(dataDir, "none.yaml"), aiOpener: true, night: "2026-12-19" },
      () => undefined,
      { env: { DISCORD_WEBHOOK_URL: " https://discord.test/h " }, now: () => NOW, discordFetch: async () => ({ ok: true, status: 204 }), tirionRunner: runner },
    );
    expect(r.posted).toBe(true);
    expect(r.main).toContain("> Morning! _(AI-written)_");
    expect(sent[0]).toContain("--build-provider-profile claude-plan --build-base-model claude-haiku-5-5");
  });
});

describe("formatDuration", () => {
  it("reads like a person", () => {
    expect(formatDuration(10_000)).toBe("under a minute");
    expect(formatDuration(41 * 60_000)).toBe("41 min");
    expect(formatDuration(125 * 60_000)).toBe("2h 05m");
  });
});

describe("worker run log", () => {
  it("a worker run writes start, outcome, durable-run and end lines, and the report with --report", async () => {
    const { parseWorkerArgs } = await import("../worker/args.js");
    const { runWorker } = await import("../worker/run.js");
    const dataDir = tempDir();
    mkdirSync(dataDir, { recursive: true });
    const args = parseWorkerArgs(["--data", dataDir, "--step-ms", "0", "--demo-job", "demo-1", "--exit-when-idle", "--report", "--config", join(dataDir, "none.yaml")]);
    await runWorker(args, () => undefined, { env: {} });
    const { lines } = readRunLog(runLogPath(dataDir));
    expect(lines.map((l) => (l.kind === "durable-run" ? `${l.kind}:${l.status}` : l.kind))).toEqual([
      "worker-start", "run-manifest", "durable-run:queued", "job-outcome", "durable-run:succeeded", "worker-end",
    ]);
    const facts = nightFacts(lines);
    expect(facts.otherJobs).toEqual([{ jobId: "demo-1", outcome: "done", error: undefined }]);
    expect(facts.ending).toBe("clean");
    const date = renderReport(facts, { timeZone: "UTC", now: NOW }).date;
    expect(readFileSync(reportPath(dataDir, date), "utf8")).toContain("Also ran 1 other job.");
    const writtenJson = JSON.parse(readFileSync(join(dataDir, "reports", `morning-${date}.json`), "utf8")) as Record<string, unknown>;
    expect(writtenJson["runLogHash"]).toMatch(/^[0-9a-f]{64}$/);
    const jsonFacts = writtenJson["facts"] as Record<string, unknown>;
    expect(jsonFacts["manifest"]).toMatchObject({ nodeVersion: process.version });
    const writtenMd = readFileSync(reportPath(dataDir, date), "utf8");
    expect(writtenMd).toContain(`Run log hash (SHA-256): \`${writtenJson["runLogHash"]}\``);
    expect(writtenMd).toContain(`Run manifest: Node ${process.version}`);
  }, 30_000);

  it("a worker that stops on an error signs off with it, so the report can admit it", async () => {
    const { parseWorkerArgs } = await import("../worker/args.js");
    const { runWorker } = await import("../worker/run.js");
    const dataDir = tempDir();
    const args = parseWorkerArgs(["--data", dataDir, "--job", join(dataDir, "missing.json"), "--config", join(dataDir, "none.yaml")]);
    await expect(runWorker(args, () => undefined, { env: {} })).rejects.toThrow("ENOENT");
    const facts = nightFacts(readRunLog(runLogPath(dataDir)).lines);
    expect(facts.ending).toBe("error");
    expect(facts.endError).toContain("ENOENT");
  });

  it("records every job outcome kind", async () => {
    const { outcomeEvent } = await import("../worker/run.js");
    const at = "2026-12-20T01:00:00.000Z";
    expect(outcomeEvent({ kind: "idle" }, at)).toBeUndefined();
    expect(outcomeEvent({ kind: "limited", jobId: "j", reason: "r", until: 0, why: "w" }, at)).toEqual({
      kind: "job-outcome", at, jobId: "j", outcome: "limited", reason: "r", until: "1970-01-01T00:00:00.000Z", why: "w",
    });
    expect(outcomeEvent({ kind: "held", jobId: "j", reason: "r", until: 0 }, at)).toMatchObject({ outcome: "held", until: "1970-01-01T00:00:00.000Z" });
    expect(outcomeEvent({ kind: "failed", jobId: "j", error: "e" }, at)).toEqual({ kind: "job-outcome", at, jobId: "j", outcome: "failed", reason: "e" });
  });
});

describe("gate rejection story on failed jobs and real Rounds column", () => {
  it("tells the gate rejection condition, repair action and ending even when the job later failed, and counts real rounds", async () => {
    const dataDir = tempDir();
    const lines: RunLogLine[] = [
      { kind: "worker-start", at: "2026-12-20T01:00:00Z", workerId: "w", night: "2026-12-19", recoveredJobs: [], budgetUsed: 0, budgetMax: 20 },
      { kind: "step", at: "2026-12-20T01:01:00Z", jobId: "sonar-fix:shop:K1", step: "worktree", outcome: "ok", durationMs: 10, model: null, sessionId: null, prNumber: null, gateStatus: null, data: { repo: "shop", issue: "K1", rule: "ts:S1", message: "msg", file: "src/a.ts:10" } },
      { kind: "step", at: "2026-12-20T01:05:00Z", jobId: "sonar-fix:shop:K1", step: "fix-0", outcome: "ok", durationMs: 10, model: "claude-plan/claude-sonnet-5-5", sessionId: "s1", prNumber: null, gateStatus: null, data: { round: 0 } },
      { kind: "step", at: "2026-12-20T01:06:00Z", jobId: "sonar-fix:shop:K1", step: "test-0", outcome: "ok", durationMs: 10, model: null, sessionId: "s1", prNumber: null, gateStatus: null, data: { round: 0, passed: true, exit_code: 0 } },
      { kind: "step", at: "2026-12-20T01:07:00Z", jobId: "sonar-fix:shop:K1", step: "pr-0", outcome: "ok", durationMs: 10, model: null, sessionId: "s1", prNumber: 12, gateStatus: null, data: { round: 0, pr_url: "https://github.com/acme/shop/pull/12", reused: false } },
      { kind: "step", at: "2026-12-20T01:12:00Z", jobId: "sonar-fix:shop:K1", step: "gate-0", outcome: "ok", durationMs: 10, model: null, sessionId: "s1", prNumber: 12, gateStatus: "ERROR", data: { round: 0, failing: ["new_coverage 53.3 (LT 80)"], new_issues: 0 } },
      { kind: "step", at: "2026-12-20T01:15:00Z", jobId: "sonar-fix:shop:K1", step: "fix-1", outcome: "ok", durationMs: 10, model: "claude-plan/claude-sonnet-5-5", sessionId: "s1", prNumber: 12, gateStatus: null, data: { round: 1 } },
      { kind: "step", at: "2026-12-20T01:16:00Z", jobId: "sonar-fix:shop:K1", step: "test-1", outcome: "ok", durationMs: 10, model: null, sessionId: "s1", prNumber: 12, gateStatus: null, data: { round: 1, passed: true, exit_code: 0 } },
      { kind: "step", at: "2026-12-20T01:17:00Z", jobId: "sonar-fix:shop:K1", step: "pr-1", outcome: "failed", durationMs: 10, model: null, sessionId: "s1", prNumber: 12, gateStatus: null, error: "git push rejected" },
      { kind: "job-outcome", at: "2026-12-20T01:17:01Z", jobId: "sonar-fix:shop:K1", outcome: "failed", reason: "git push rejected" },
      { kind: "worker-end", at: "2026-12-20T01:17:05Z", workerId: "w", ok: true, budgetUsed: 2, budgetMax: 20 },
    ];
    writeFileSync(runLogPath(dataDir), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    const r = await generateReport({ dataDir, timeZone: "UTC", now: NOW });
    expect(r.facts.fixJobs[0]?.rounds).toBe(2);
    expect(r.facts.fixJobs[0]?.gateStory).toBe(
      "SonarQube rejected round 1: coverage on new code 53.3%, needs 80%; round 2 patched and passed tests, push/PR failed (git push rejected); ended failed",
    );
    expect(r.details).toContain("| shop | ts:S1: msg | 2 | ERROR | failed | [PR #12](https://github.com/acme/shop/pull/12) |");
    expect(r.details).toContain("SonarQube rejected round 1: coverage on new code 53.3%, needs 80%; round 2 patched and passed tests, push/PR failed (git push rejected); ended failed.");
    expect(r.main).toContain("SonarQube rejected round 1: coverage on new code 53.3%, needs 80%");
    expect(r.json.facts.fixJobs[0]?.rounds).toBe(2);
    expect(r.json.facts.fixJobs[0]?.gateStory).toContain("coverage on new code 53.3%, needs 80%");
    expect(existsSync(onboardingPath(dataDir))).toBe(true);
  });
});

describe("claims, contradictions and onboarding in morning report", () => {
  it("reports checked/verified/unverified claims, contradictions under For you to decide, wrong claims, and onboarding.md", async () => {
    const dataDir = tempDir();
    const earlier = {
      source: "module",
      target: "src/a.ts",
      subject: "a.unit",
      property: "unit",
      value: "cents",
      file: "src/a.ts",
      line: 1,
      quote: "const u = 'cents'",
      status: "verified",
      cited: true,
      refuted: false,
      reason: "confirmed",
    };
    const nowWrong = { ...earlier, status: "unverified", refuted: true, reason: "disproved at src/a.ts:1" };
    const docSide = {
      source: "doc",
      target: "README.md",
      subject: "cart.total",
      property: "unit",
      value: "dollars",
      file: "README.md",
      line: 2,
      quote: "amounts are dollars",
      status: "unverified",
      cited: true,
      refuted: true,
      reason: "disproved at src/cart.ts:5",
    };
    const codeSide = {
      source: "module",
      target: "src/cart.ts",
      subject: "cart.total",
      property: "unit",
      value: "cents",
      file: "src/cart.ts",
      line: 5,
      quote: "return cents;",
      status: "verified",
      cited: true,
      refuted: false,
      reason: "confirmed",
    };
    const lines: RunLogLine[] = [
      { kind: "worker-start", at: "2026-12-19T01:00:00Z", workerId: "w", night: "2026-12-18", recoveredJobs: [], budgetUsed: 0, budgetMax: 10 },
      { kind: "step", at: "2026-12-19T01:05:00Z", jobId: "map:shop:2026-12-18:module:src/a.ts", step: "verify", outcome: "ok", durationMs: 10, model: null, sessionId: null, prNumber: null, gateStatus: null, data: { repo: "shop", target: "src/a.ts", claims: [earlier] } },
      { kind: "worker-start", at: "2026-12-20T01:00:00Z", workerId: "w", night: "2026-12-19", recoveredJobs: [], budgetUsed: 0, budgetMax: 10 },
      { kind: "step", at: "2026-12-20T01:05:00Z", jobId: "map:shop:2026-12-19:module:src/a.ts", step: "verify", outcome: "ok", durationMs: 10, model: null, sessionId: null, prNumber: null, gateStatus: null, data: { repo: "shop", target: "src/a.ts", claims: [nowWrong] } },
      { kind: "step", at: "2026-12-20T01:10:00Z", jobId: "map:shop:2026-12-19:doc:README.md", step: "verify", outcome: "ok", durationMs: 10, model: null, sessionId: null, prNumber: null, gateStatus: null, data: { repo: "shop", target: "README.md", claims: [docSide] } },
      { kind: "step", at: "2026-12-20T01:15:00Z", jobId: "map:shop:2026-12-19:module:src/cart.ts", step: "verify", outcome: "ok", durationMs: 10, model: null, sessionId: null, prNumber: null, gateStatus: null, data: { repo: "shop", target: "src/cart.ts", claims: [codeSide] } },
      { kind: "worker-end", at: "2026-12-20T01:20:00Z", workerId: "w", ok: true, budgetUsed: 0, budgetMax: 10 },
    ];
    writeFileSync(runLogPath(dataDir), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    const r = await generateReport({ dataDir, timeZone: "UTC", now: NOW });
    expect(r.main).toContain("Checked 3 claims (1 verified, 2 unverified).");
    expect(section(r.main, "## For you to decide")).toEqual([
      '- The docs say cart.total unit is dollars (`README.md:2`). The code does "return cents;" (`src/cart.ts:5`).',
    ]);
    expect(r.main).toContain("I open no PR for these.");
    expect(section(r.main, "## What I got wrong")).toEqual([
      "- I had verified a.unit · unit = cents (`src/a.ts:1`); disproved at src/a.ts:1.",
    ]);
    expect(r.json.facts.claims.checked).toBe(3);
    expect(r.json.facts.claims.verified).toBe(1);
    expect(r.json.facts.claims.unverifiedCount).toBe(2);
    expect(r.json.facts.claims.contradictions).toHaveLength(1);
    expect(r.json.facts.claims.wrong).toHaveLength(1);
    const onboard = readFileSync(r.onboardingPath, "utf8");
    expect(onboard).toContain("cart.total · unit: cents (`src/cart.ts:5`)");
    expect(onboard).not.toContain("amounts are dollars");
    expect(onboard).not.toContain("a.unit");
  });
});
