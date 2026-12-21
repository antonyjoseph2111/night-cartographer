import { describe, expect, it } from "vitest";
import type { CheckedClaim } from "./claims.js";
import { NO_CLAIMS, claimDecisions, claimFacts } from "./facts.js";
import { parsePrecedence, precedenceClashes } from "./precedence.js";
import type { RunLogLine } from "../gatekeeper/run-log.js";

const INDEX = "packages/docs/docs/config/index.md";
const CONFIG = "packages/sync-server/src/load-config.ts";
// actual's doc line, and the false claim the live run verified
const DOC_LINE = "All values can also be specified as environment variables, which will override the values in the `config.json` file.";
const FALSE_CLAIM = "config.json values override plain environment variables";

const claim = (over: Partial<CheckedClaim>): CheckedClaim => ({
  subject: "config",
  property: "behaviour",
  value: FALSE_CLAIM,
  file: CONFIG,
  line: 343,
  quote: "configSchema.loadFile(configPath);",
  source: "module",
  target: CONFIG,
  status: "verified",
  cited: true,
  refuted: false,
  reason: "ok",
  ...over,
});
const doc = claim({ subject: "settings", property: "rule", value: "environment variables win", quote: DOC_LINE, file: INDEX, line: 5, source: "doc", target: INDEX });

describe("parsePrecedence", () => {
  it.each([
    [DOC_LINE, "environment variables", "the config file"],
    [FALSE_CLAIM, "the config file", "environment variables"],
    ["environment variables override config.json", "environment variables", "the config file"],
    ["config.json > env vars", "the config file", "environment variables"],
    ["The config file is overridden by environment variables.", "environment variables", "the config file"],
    ["`_FILE`-suffixed environment variables take priority over config.json", "_FILE variables", "the config file"],
    ["Command line flags take precedence over defaults", "command-line options", "the defaults"],
  ])("%j", (text, winner, loser) => {
    expect(parsePrecedence(text)).toEqual({ winner, loser });
  });

  it.each([
    "`_FILE`-suffixed environment variables take priority over regular ones.",
    "If present, any keys you define there will override the default values.",
    "config.json does not override environment variables",
    "environment variables override config.json except for ports",
    "config.json and environment variables override defaults",
    "environment variables override environment variables",
    "the server reads config.json",
    "node >= 22",
  ])("does not guess at %j", (text) => {
    expect(parsePrecedence(text)).toBeUndefined();
  });
});

describe("opposite precedence", () => {
  it("flags a doc and a module that state opposite orders, whatever their keys and verdicts", () => {
    expect(precedenceClashes([claim({}), doc])).toMatchObject([{ a: doc, b: claim({}) }]);
    expect(precedenceClashes([doc, claim({ status: "unverified" })])).toHaveLength(1);
    // two claims from one file too
    const agrees = claim({ value: "env overrides config.json", line: 9 });
    expect(precedenceClashes([claim({}), agrees])).toMatchObject([{ a: claim({}), b: agrees }]);
  });

  it("leaves claims that agree, are refuted or have no valid citation alone", () => {
    expect(precedenceClashes([doc, claim({ value: "environment variables override config.json" })])).toEqual([]);
    expect(precedenceClashes([doc, claim({ refuted: true, status: "unverified" })])).toEqual([]);
    expect(precedenceClashes([doc, claim({ cited: false, status: "unverified" })])).toEqual([]);
    expect(precedenceClashes([])).toEqual([]);
  });

  const step = (at: string, name: string, data: Record<string, unknown>): RunLogLine => ({
    kind: "step",
    at,
    jobId: "map:actual:2026-12-20:x",
    step: name,
    outcome: "ok",
    durationMs: 1,
    model: null,
    sessionId: null,
    prNumber: null,
    gateStatus: null,
    data: data as never,
  });

  it("puts the clash before a human once and keeps both sides out of onboarding", () => {
    const module = claim({});
    const facts = claimFacts([
      step("2026-12-20T22:00:00Z", "verify", { repo: "actual", target: INDEX, claims: [doc] }),
      step("2026-12-20T22:01:00Z", "verify", { repo: "actual", target: CONFIG, claims: [module] }),
      // the model check saying `conflict` about the same two adds no second line
      step("2026-12-20T22:02:00Z", "cross-check", { repo: "actual", target: CONFIG, pairs: [{ a: doc, b: module, conflict: true }] }),
    ]);
    expect(claimDecisions({ ...NO_CLAIMS, contradictions: facts.contradictions })).toEqual([
      `The docs say "${DOC_LINE}" (\`${INDEX}:5\`). My reading of the code is "${FALSE_CLAIM}" (\`${CONFIG}:343\`). These are opposite orders of precedence, so one is wrong.`,
    ]);
    expect(facts.onboarding).toEqual([]);
  });
});
