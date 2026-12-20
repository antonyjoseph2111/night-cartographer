import { describe, expect, it } from "vitest";
import {
  buildTirionArgs,
  decideTirionOutcome,
  parseResultJson,
  retryDelayMs,
  sessionIdFrom,
  toStepResult,
} from "./result.js";

const success = '{"exit_code":0,"exit_classification":"success","session_id":"sess_1","final_text":"Done."}';
const exit = (exitCode: number | null, stdout: string, signal: string | null = null) => ({ exitCode, signal, stdout });

describe("parseResultJson", () => {
  it("takes the last line that is a JSON object", () => {
    expect(parseResultJson(`noise\n${success}\n\n`)).toMatchObject({ session_id: "sess_1" });
    expect(parseResultJson('{"a":1}\n[1,2]\nnot json')).toEqual({ a: 1 });
  });

  it("returns undefined without one", () => {
    expect(parseResultJson("")).toBeUndefined();
    expect(parseResultJson("[1]\nnull\noops")).toBeUndefined();
  });
});

describe("decideTirionOutcome", () => {
  it("succeeds on exit 0 with a session id", () => {
    expect(decideTirionOutcome(exit(0, success))).toEqual({
      kind: "succeeded",
      result: { exitCode: 0, exitClassification: "success", sessionId: "sess_1", finalText: "Done." },
    });
  });

  it("fills defaults for a missing classification and final text", () => {
    const decision = decideTirionOutcome(exit(0, '{"session_id":"s"}'));
    expect(decision).toEqual({ kind: "succeeded", result: { exitCode: 0, exitClassification: "unknown", sessionId: "s", finalText: null } });
  });

  it("marks exit 75 safe to retry", () => {
    expect(decideTirionOutcome(exit(75, '{"error":"provider unreachable"}'))).toEqual({
      kind: "retry",
      reason: "tirion lost its connection (exit 75): provider unreachable",
    });
  });

  it("fails on any other exit code, a signal, or a missing result", () => {
    expect(decideTirionOutcome(exit(1, '{"error":"model refused"}'))).toEqual({ kind: "failed", reason: "tirion exited 1: model refused" });
    expect(decideTirionOutcome(exit(143, ""))).toEqual({ kind: "failed", reason: "tirion exited 143: no error message" });
    expect(decideTirionOutcome(exit(null, "", "SIGKILL"))).toEqual({ kind: "failed", reason: "tirion was killed by SIGKILL" });
    expect(decideTirionOutcome(exit(null, ""))).toEqual({ kind: "failed", reason: "tirion was killed by an unknown signal" });
    expect(decideTirionOutcome(exit(0, "not json"))).toEqual({ kind: "failed", reason: "tirion exited 0 but printed no result JSON" });
    expect(decideTirionOutcome(exit(0, '{"exit_code":0}'))).toEqual({ kind: "failed", reason: "tirion result JSON has no session_id" });
  });
});

describe("decideTirionOutcome on a usage limit", () => {
  const now = Date.parse("2026-12-20T03:00:00Z");

  it("classifies a limit as limited, not failed", () => {
    expect(decideTirionOutcome({ ...exit(1, '{"error":"usage limit reached; try again in 10 minutes"}') }, now)).toEqual({
      kind: "limited",
      reason: "usage limit reached; try again in 10 minutes",
      resetAt: now + 600_000,
    });
  });

  it("reads the limit from stderr, and prefers it over an exit-75 retry", () => {
    expect(decideTirionOutcome({ ...exit(75, '{"error":"provider unreachable"}'), stderr: "HTTP 429 Too Many Requests" }, now)).toEqual({
      kind: "limited",
      reason: "HTTP 429 Too Many Requests",
      resetAt: undefined,
    });
  });

  it("leaves an ordinary failure failed", () => {
    expect(decideTirionOutcome({ ...exit(1, '{"error":"model refused"}'), stderr: "boom" }, now).kind).toBe("failed");
  });
});

describe("toStepResult", () => {
  it("journals the fields a repair round needs", () => {
    const result = { exitCode: 0, exitClassification: "success", sessionId: "s", finalText: null };
    expect(toStepResult(result, 2)).toEqual({ session_id: "s", exit_classification: "success", final_text: null, exit_code: 0, attempts: 2 });
  });
});

describe("sessionIdFrom", () => {
  it("reads an earlier step's session id", () => {
    expect(sessionIdFrom({ fix: { session_id: "sess_9" } }, "fix")).toBe("sess_9");
  });

  it("throws when there is none", () => {
    expect(() => sessionIdFrom({}, "fix")).toThrow("step fix has no session_id to resume");
    expect(() => sessionIdFrom({ fix: "text" }, "fix")).toThrow("no session_id");
    expect(() => sessionIdFrom({ fix: { session_id: "" } }, "fix")).toThrow("no session_id");
  });
});

describe("buildTirionArgs", () => {
  const input = { promptFile: "/t/task.md", worktree: "/w", timeoutSec: 1200, providerProfile: "google", baseModel: "gemini-flash-latest" };

  it("builds the headless command line", () => {
    expect(buildTirionArgs(input).join(" ")).toBe(
      "--prompt @/t/task.md --cd /w --format result-json --prompt-permission-mode fail-on-ask --timeout 1200 " +
        "--build-provider-profile google --build-base-model gemini-flash-latest --in-process",
    );
  });

  it("adds --resume for a repair round", () => {
    expect(buildTirionArgs({ ...input, resumeSessionId: "sess_1" }).slice(0, 3)).toEqual(["--resume", "sess_1", "--prompt"]);
  });
});

describe("retryDelayMs", () => {
  it("backs off exponentially up to 30 s", () => {
    expect([0, 1, 2, 3, 4, 10].map((attempt) => retryDelayMs(attempt))).toEqual([5000, 5000, 10000, 20000, 30000, 30000]);
  });
});
