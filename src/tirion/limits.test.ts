import { afterEach, describe, expect, it, vi } from "vitest";
import { detectLimit, mentions429, mentionsLimit, resetFromJson, resetFromText, toEpochMs } from "./limits.js";

const NOW = Date.parse("2026-12-20T03:00:00Z");
const MIN = 60_000;

describe("detectLimit", () => {
  const limited = (exitCode: number | null, json: Record<string, unknown> | undefined, stderr = "") =>
    detectLimit({ exitCode, json: json as never, stderr }, NOW);

  it("spots a usage limit in the result error, with no reset time", () => {
    expect(limited(1, { exit_classification: "failure", error: "You've hit your usage limit" })).toEqual({
      reason: "You've hit your usage limit",
      resetAt: undefined,
    });
  });

  it("spots a limit from the classification or from stderr alone", () => {
    expect(limited(1, { exit_classification: "rate_limited" })).toEqual({ reason: "exit classification rate_limited", resetAt: undefined });
    expect(limited(1, { exit_classification: "quota_exceeded", error: "stopped" })).toEqual({ reason: "stopped", resetAt: undefined });
    expect(limited(1, undefined, "\nError: provider answered 429 Too Many Requests\nmore")).toEqual({
      reason: "Error: provider answered 429 Too Many Requests",
      resetAt: undefined,
    });
    expect(limited(75, { error: { message: "rate limit exceeded", retry_after: 90 } })?.resetAt).toBe(NOW + 90_000);
  });

  it("takes the reset time from JSON first, then from the text", () => {
    expect(limited(1, { error: "usage limit; resets at 2026-12-20T05:00:00Z", resets_at: "2026-12-20T04:00:00Z" })?.resetAt).toBe(
      Date.parse("2026-12-20T04:00:00Z"),
    );
    expect(limited(1, { error: "usage limit; resets at 2026-12-20T05:00:00Z." })?.resetAt).toBe(Date.parse("2026-12-20T05:00:00Z"));
    expect(limited(1, {}, "rate limit hit, try again in 30 minutes")?.resetAt).toBe(NOW + 30 * MIN);
  });

  it("ignores a reset time in the past", () => {
    expect(limited(1, { error: "usage limit", reset_at: "2026-12-20T02:00:00Z" })?.resetAt).toBeUndefined();
  });

  it("is not a limit for success, a kill, or an ordinary failure", () => {
    expect(limited(0, { error: "usage limit" })).toBeUndefined();
    expect(limited(null, undefined, "rate limit")).toBeUndefined();
    expect(limited(1, { exit_classification: "failure", error: "model refused" }, "boom")).toBeUndefined();
    expect(limited(1, undefined)).toBeUndefined();
    expect(limited(1, { error: 42 }, "")).toBeUndefined();
  });

  it("reads a JSON error object without a message, or a top-level message", () => {
    expect(limited(1, { error: { code: "RESOURCE_EXHAUSTED" } })?.reason).toBe('{"code":"RESOURCE_EXHAUSTED"}');
    expect(limited(1, { message: "Quota exceeded for this project" })?.reason).toBe("Quota exceeded for this project");
  });

  it("finishes fast on long adversarial output", () => {
    const n = 200_000;
    const stderr = `${"4".repeat(n)}29${"9".repeat(n)} ${"retry ".repeat(n / 6)}${" ".repeat(n)}resets at`;
    const started = performance.now();
    expect(limited(1, { error: "x".repeat(n) }, stderr)).toBeUndefined();
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe("mentions", () => {
  it("429 only as a standalone number", () => {
    expect(mentions429("http 429")).toBe(true);
    expect(mentions429("(429)")).toBe(true);
    expect(mentions429("sess_4291")).toBe(false);
    expect(mentions429("id-a429")).toBe(false);
    expect(mentions429("4290 then 429x then 1429")).toBe(false);
  });

  it("limit phrases, case-insensitive", () => {
    expect(mentionsLimit("RESOURCE_EXHAUSTED")).toBe(true);
    expect(mentionsLimit("Too Many Requests")).toBe(true);
    expect(mentionsLimit("unlimited success")).toBe(false);
  });
});

describe("a reset given as a span and a local time", () => {
  const MESSAGE = "usage limit: quota exhausted; resets in 3h 29m (2026-12-21 15:40)";
  // Local times, so these hold in any time zone
  const sent = new Date(2026, 11, 21, 12, 11).getTime();
  const reset = new Date(2026, 11, 21, 15, 40).getTime();

  afterEach(() => void vi.unstubAllEnvs());

  it("takes the reset time from Tirion's message", () => {
    expect(detectLimit({ exitCode: 1, json: { error: MESSAGE }, stderr: "" }, sent)).toEqual({ reason: MESSAGE, resetAt: reset });
    expect(detectLimit({ exitCode: 1, json: undefined, stderr: MESSAGE }, sent)?.resetAt).toBe(reset);
  });

  it("reads the date and time in the machine's time zone", () => {
    vi.stubEnv("TZ", "Asia/Kolkata");
    expect(resetFromText(MESSAGE, Date.parse("2026-12-21T06:41:00Z"))).toBe(Date.parse("2026-12-21T10:10:00Z"));
  });

  it("falls back to the span without a date and time that is ahead", () => {
    const span = (3 * 60 + 29) * MIN;
    expect(resetFromText("usage limit; resets in 3h 29m", sent)).toBe(sent + span);
    expect(resetFromText("resets in 3h 29m (2026-12-20 15:40)", sent)).toBe(sent + span);
    expect(resetFromText("resets in 3h 29m (2026-13-45 15:40)", sent)).toBe(sent + span);
    expect(resetFromText("resets in 3h 29m (tomorrow afternoon)", sent)).toBe(sent + span);
    expect(resetFromText("limit reset in 2 hours, 5 minutes.", sent)).toBe(sent + 125 * MIN);
    expect(resetFromText("resets in 1d 2h", sent)).toBe(sent + 26 * 60 * MIN);
  });

  it("gives up on a span with no unit", () => {
    expect(resetFromText("resets in 5", sent)).toBeUndefined();
    expect(resetFromText("resets in a while (2026-12-21 15:40)", sent)).toBeUndefined();
    expect(resetFromText("resets in", sent)).toBeUndefined();
  });
});

describe("reset parsing", () => {
  it("toEpochMs reads ISO, epoch seconds and epoch ms", () => {
    expect(toEpochMs("2026-12-20T04:00:00Z")).toBe(Date.parse("2026-12-20T04:00:00Z"));
    expect(toEpochMs(1_797_000_000)).toBe(1_797_000_000_000);
    expect(toEpochMs("1797000000000")).toBe(1_797_000_000_000);
    expect(toEpochMs(12)).toBeUndefined();
    expect(toEpochMs("soon")).toBeUndefined();
    expect(toEpochMs(" ")).toBeUndefined();
    expect(toEpochMs(null)).toBeUndefined();
  });

  it("resetFromJson reads at-times and retry-after fields at the top, in error or in limit", () => {
    expect(resetFromJson(undefined, NOW)).toBeUndefined();
    expect(resetFromJson({ limit: { retry_after_ms: 5000 } }, NOW)).toBe(NOW + 5000);
    expect(resetFromJson({ retry_after_secs: "60" }, NOW)).toBe(NOW + 60_000);
    expect(resetFromJson({ error: { retry_at: 1_797_000_000 } }, NOW)).toBe(1_797_000_000_000);
    expect(resetFromJson({ retry_after: -1, retry_after_ms: 0, reset_at: "never" }, NOW)).toBeUndefined();
  });

  it("resetFromText reads the common phrasings", () => {
    expect(resetFromText("Your limit resets at 2026-12-20T06:30:00Z.", NOW)).toBe(Date.parse("2026-12-20T06:30:00Z"));
    expect(resetFromText("reset on 2026-12-21", NOW)).toBe(Date.parse("2026-12-21"));
    expect(resetFromText("Please retry after 120s", NOW)).toBe(NOW + 120_000);
    expect(resetFromText("try again in 2h", NOW)).toBe(NOW + 2 * 3_600_000);
    expect(resetFromText("try again in 1.5 hours", NOW)).toBe(NOW + 1.5 * 3_600_000);
    expect(resetFromText("Retry-After: 45", NOW)).toBe(NOW + 45_000);
    expect(resetFromText("retry in 10 parsecs", NOW)).toBe(NOW + 10_000);
  });

  it("resetFromText gives up on text with no usable time", () => {
    expect(resetFromText("resets at noon", NOW)).toBeUndefined();
    expect(resetFromText("retry after the limit resets", NOW)).toBeUndefined();
    expect(resetFromText("try again in 5x", NOW)).toBeUndefined();
    expect(resetFromText("retry-after: soon", NOW)).toBeUndefined();
    expect(resetFromText("try again in 0 minutes", NOW)).toBeUndefined();
    expect(resetFromText("", NOW)).toBeUndefined();
  });
});
