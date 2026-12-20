import { describe, expect, it } from "vitest";
import { tempDir } from "../test-helpers.js";
import { nextNightStart, nightKey, openFallbackBudget, openTirionBudget, recordedRuns } from "./budget.js";
import { join } from "node:path";

const at = (iso: string) => Date.parse(iso);

describe("nights", () => {
  it("run from 12:00 UTC to 12:00 UTC, keyed by their start date", () => {
    expect(nightKey(at("2026-12-20T03:00:00Z"))).toBe("2026-12-19");
    expect(nightKey(at("2026-12-19T22:00:00Z"))).toBe("2026-12-19");
    expect(nightKey(at("2026-12-20T12:00:00Z"))).toBe("2026-12-20");
    expect(nextNightStart(at("2026-12-20T03:00:00Z"))).toBe(at("2026-12-20T12:00:00Z"));
    expect(nextNightStart(at("2026-12-20T13:00:00Z"))).toBe(at("2026-12-21T12:00:00Z"));
  });
});

describe("openTirionBudget", () => {
  const now = at("2026-12-20T03:00:00Z");

  it("allows max runs a night and keeps the count across a restart", async () => {
    const dir = tempDir();
    const budget = openTirionBudget({ maxRuns: 2, dir, now });
    expect(budget.night).toBe("2026-12-19");
    expect(await budget.take("a")).toBe(true);
    expect(budget.hasRoom()).toBe(true);
    expect(await budget.take("b")).toBe(true);
    expect(budget.hasRoom()).toBe(false);
    expect(await budget.take("c")).toBe(false);
    expect(budget.used()).toBe(2);
    expect(recordedRuns(join(dir, "tirion-runs-2026-12-19.jsonl"))).toBe(2);

    const restarted = openTirionBudget({ maxRuns: 2, dir, now });
    expect(restarted.used()).toBe(2);
    expect(await restarted.take("d")).toBe(false);
    // the next night starts from zero
    expect(openTirionBudget({ maxRuns: 2, dir, now: now + 24 * 3_600_000 }).used()).toBe(0);
  });

  it("a budget of zero allows no run", async () => {
    const budget = openTirionBudget({ maxRuns: 0, dir: tempDir(), now });
    expect(budget.hasRoom()).toBe(false);
    expect(await budget.take("a")).toBe(false);
  });

  it("openFallbackBudget persists fallback runs separately and survives a restart", async () => {
    const dir = tempDir();
    const primary = openTirionBudget({ maxRuns: 10, dir, now });
    const fb = openFallbackBudget({ maxRuns: 2, dir, now });
    expect(await primary.take("p1")).toBe(true);
    expect(await fb.take("fb1")).toBe(true);
    expect(fb.used()).toBe(1);
    expect(primary.used()).toBe(1);

    const restarted = openFallbackBudget({ maxRuns: 2, dir, now });
    expect(restarted.used()).toBe(1);
    expect(await restarted.take("fb2")).toBe(true);
    expect(restarted.hasRoom()).toBe(false);
    expect(await restarted.take("fb3")).toBe(false);
  });
});
