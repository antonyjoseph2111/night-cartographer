import { describe, expect, it, vi, afterEach } from "vitest";
import { fakeFetch, type FakeRoute } from "../../test/fixtures/sonar/fake-fetch.js";
import { DEFAULT_POLL, DEFAULT_PR_GATE_TIMEOUT_MS, SEARCH_RESULT_CAP, createSonarClient, fetchAllPages, gateOutcome, isPending, nextDelay, prAnalysisFresh, sonarClientFromEnv } from "./client.js";
import { SonarApiError, createSonarHttp } from "./http.js";
import { COMMON_METRICS, LEGACY_METRICS, MQR_METRICS } from "./parse.js";
import * as barrel from "./index.js";

const TOKEN = "squ_test_token_do_not_log";
const config = { baseUrl: "https://sonarcloud.io", token: TOKEN, organization: "acme" };
const MQR_KEYS = [...MQR_METRICS, ...COMMON_METRICS].join(",");
const LEGACY_KEYS = [...LEGACY_METRICS, ...COMMON_METRICS].join(",");

afterEach(() => void vi.unstubAllGlobals());

function setup(routes: FakeRoute[], pageSize = 500) {
  const { fetch, requests } = fakeFetch(routes);
  const messages: string[] = [];
  const sleeps: number[] = [];
  let clock = Date.parse("2026-12-20T03:00:00Z");
  const client = createSonarClient({
    http: createSonarHttp(config, fetch),
    organization: config.organization,
    pageSize,
    poll: { initialDelayMs: 1000, factor: 2, maxDelayMs: 3000, timeoutMs: 60_000 },
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
    now: () => clock,
    log: (m) => void messages.push(m),
  });
  return { client, requests, messages, sleeps };
}

const sweepRoutes = (tree: FakeRoute[]): FakeRoute[] => [
  ...tree,
  { path: "api/issues/search", query: { p: "1" }, fixture: "issues-search.p1" },
  { path: "api/issues/search", query: { p: "2" }, fixture: "issues-search.p2" },
  { path: "api/hotspots/search", fixture: "hotspots-search" },
];

describe("sweep", () => {
  it("pages measures, issues and hotspots into one snapshot (MQR metrics)", async () => {
    const { client, requests, messages } = setup(
      sweepRoutes([
        { path: "api/measures/component_tree", query: { metricKeys: MQR_KEYS, p: "1" }, fixture: "component-tree-mqr.p1" },
        { path: "api/measures/component_tree", query: { metricKeys: MQR_KEYS, p: "2" }, fixture: "component-tree-mqr.p2" },
      ]),
      2,
    );
    const snapshot = await client.sweep("acme_shop");

    expect(snapshot.projectKey).toBe("acme_shop");
    expect(snapshot.fetchedAt).toBe("2026-12-20T03:00:00.000Z");
    expect(snapshot.measures.metricSet).toBe("mqr");
    expect(snapshot.measures.project.quality).toEqual({ reliability: 3, security: 1, maintainability: 12 });
    expect(snapshot.measures.project.values).toMatchObject({ coverage: 81.4, cognitive_complexity: 143, ncloc: 2310 });
    expect(snapshot.measures.files.map((f) => [f.path, f.quality])).toEqual([
      ["src/cart.ts", { reliability: 2 }],
      ["src/auth.ts", { security: 1 }],
      ["src/util.ts", {}],
    ]);
    expect(snapshot.measures.files[2]?.values).toEqual({ ncloc: 55, coverage: 100 });
    expect(snapshot.issues.map((i) => i.key)).toEqual(["AY-smell-1", "AY-bug-1", "AY-vuln-1"]);
    expect(snapshot.issuesTotal).toBe(3);
    expect(snapshot.issues[2]).toMatchObject({ path: "src/auth.ts", line: 12, type: "VULNERABILITY" });
    expect(snapshot.hotspots).toEqual([
      expect.objectContaining({ key: "AY-hot-1", path: "src/auth.ts", line: 30, vulnerabilityProbability: "MEDIUM" }),
    ]);
    expect(messages).toEqual([]);

    const issueQuery = requests.find((r) => r.path === "api/issues/search")?.query;
    expect(issueQuery).toEqual({ organization: "acme", componentKeys: "acme_shop", resolved: "false", ps: "2", p: "1" });
    expect(requests.find((r) => r.path === "api/hotspots/search")?.query).toEqual({
      projectKey: "acme_shop", status: "TO_REVIEW", ps: "2", p: "1",
    });
    expect(requests.find((r) => r.path === "api/measures/component_tree")?.query).toMatchObject({ component: "acme_shop", qualifiers: "FIL" });
    expect(requests.every((r) => r.headers["Authorization"] === `Bearer ${TOKEN}`)).toBe(true);
  });

  it("falls back to legacy metrics when the MQR measures come back empty", async () => {
    const { client, messages } = setup(
      sweepRoutes([
        { path: "api/measures/component_tree", query: { metricKeys: MQR_KEYS }, fixture: "component-tree-mqr-empty" },
        { path: "api/measures/component_tree", query: { metricKeys: LEGACY_KEYS }, fixture: "component-tree-legacy" },
      ]),
      2,
    );
    const { measures } = await client.sweep("acme_legacy");
    expect(measures.metricSet).toBe("legacy");
    expect(measures.project.quality).toEqual({ reliability: 4, security: 0, maintainability: 31 });
    expect(measures.files[0]).toMatchObject({ path: "lib/main.ts", quality: { reliability: 4, maintainability: 31 } });
    expect(messages).toEqual(["sonar acme_legacy: no MQR measures; trying legacy metrics"]);
  });

  it("falls back to legacy metrics when the server does not know the MQR metric keys (404)", async () => {
    const { client, messages } = setup(
      sweepRoutes([
        { path: "api/measures/component_tree", query: { metricKeys: MQR_KEYS }, fixture: "metric-not-found.404" },
        { path: "api/measures/component_tree", query: { metricKeys: LEGACY_KEYS }, fixture: "component-tree-legacy" },
      ]),
      2,
    );
    expect((await client.sweep("acme_legacy")).measures.metricSet).toBe("legacy");
    expect(messages[0]).toContain("MQR metrics unavailable (sonar api/measures/component_tree answered 404: The following metric keys are not found");
  });

  it("reports metricSet none when neither metric family has values", async () => {
    const { client } = setup(sweepRoutes([{ path: "api/measures/component_tree", fixture: "component-tree-none" }]), 2);
    const { measures } = await client.sweep("acme_new");
    expect(measures).toEqual({
      metricSet: "none",
      project: { key: "acme_new", path: undefined, qualifier: "TRK", values: { ncloc: 10 }, quality: {} },
      files: [],
    });
  });

  it("never requests the metrics component_tree refuses", () => {
    expect(MQR_METRICS).toEqual(["software_quality_reliability_issues", "software_quality_security_issues", "software_quality_maintainability_issues"]);
  });

  it("falls back to legacy metrics on the real 400 about metric keys", async () => {
    const { client, messages } = setup(
      sweepRoutes([
        { path: "api/measures/component_tree", query: { metricKeys: MQR_KEYS }, fixture: "metrics-not-requestable.400" },
        { path: "api/measures/component_tree", query: { metricKeys: LEGACY_KEYS }, fixture: "component-tree-legacy" },
      ]),
      2,
    );
    expect((await client.sweep("acme_legacy")).measures.metricSet).toBe("legacy");
    expect(messages).toEqual([expect.stringMatching(/MQR metrics unavailable \(.* answered 400: Metrics maintainability_issues.*trying legacy metrics/)]);
  });

  it.each(["metrics-not-requestable.400", "metric-not-found.404", "bad-gateway.502"])("carries on with the issues when no metrics can be read (%s)", async (name) => {
    const { client, messages } = setup(sweepRoutes([{ path: "api/measures/component_tree", fixture: name }]), 2);
    const snapshot = await client.sweep("acme_shop");
    expect(snapshot.issues).toHaveLength(3);
    expect(snapshot.measures).toMatchObject({ metricSet: "none", project: { key: "acme_shop", values: {} }, files: [] });
    expect(messages.at(-1)).toContain("metrics could not be read");
  });

  it("still fails on a 400 about anything else, and on 403", async () => {
    const answer = (status: number, msg: string) =>
      createSonarClient({
        organization: "acme",
        http: createSonarHttp(config, async () => ({ status, ok: false, text: async () => JSON.stringify({ errors: [{ msg }] }) })),
      }).sweep("acme_shop");
    await expect(answer(400, "The 'metricKeys' parameter is missing")).rejects.toThrow("answered 400: The 'metricKeys' parameter is missing");
    await expect(answer(400, "Not authorized")).rejects.toThrow("answered 400");
    await expect(answer(403, "Insufficient privileges")).rejects.toThrow("answered 403");
  });

  it("throws other API errors without the token in the message", async () => {
    const { client } = setup(sweepRoutes([{ path: "api/measures/component_tree", fixture: "unauthorized.401" }]));
    const error = await client.sweep("acme_shop").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SonarApiError);
    expect((error as SonarApiError).status).toBe(401);
    expect((error as Error).message).toBe("sonar api/measures/component_tree answered 401: Insufficient privileges");
    expect(String((error as Error).message)).not.toContain(TOKEN);
  });

  it("logs when fewer issues came back than the server's total", async () => {
    const { client, messages } = setup(
      [
        { path: "api/measures/component_tree", fixture: "component-tree-legacy" },
        { path: "api/issues/search", query: { p: "1" }, fixture: "issues-search.p1" },
        { path: "api/issues/search", query: { p: "2" }, fixture: "issues-search-empty" },
        { path: "api/hotspots/search", fixture: "hotspots-search" },
      ],
      2,
    );
    const snapshot = await client.sweep("acme_shop");
    expect(snapshot.issues).toHaveLength(2);
    expect(snapshot.issuesTotal).toBe(3);
    expect(messages).toContain("sonar acme_shop: 3 open issues, fetched the first 2");
  });
});

describe("prGate", () => {
  const gateRoutes = (gate: string | string[]): FakeRoute[] => [
    { path: "api/qualitygates/project_status", query: { projectKey: "acme_shop", pullRequest: "7" }, fixture: gate },
    { path: "api/issues/search", query: { pullRequest: "7" }, fixture: "issues-search-pr" },
  ];

  it("polls with backoff until the PR analysis exists, then returns conditions and new issues", async () => {
    const { client, sleeps, requests, messages } = setup(
      gateRoutes(["qualitygate-pr-not-found.404", "qualitygate-pr-none", "bad-gateway.502", "qualitygate-pr-error"]),
    );
    const result = await client.prGate("acme_shop", 7);
    expect(result.status).toBe("ERROR");
    expect(result.polls).toBe(4);
    expect(sleeps).toEqual([1000, 2000, 3000]);
    expect(result.conditions).toEqual([
      { status: "ERROR", metricKey: "new_coverage", comparator: "LT", errorThreshold: "80", actualValue: "42.5" },
      { status: "OK", metricKey: "new_violations", comparator: "GT", errorThreshold: "0", actualValue: "0" },
    ]);
    expect(result.newIssues.map((i) => [i.key, i.path, i.line])).toEqual([["AY-pr-bug", "src/cart.ts", 101]]);
    expect(requests.at(-1)?.query).toMatchObject({ componentKeys: "acme_shop", pullRequest: "7", resolved: "false", organization: "acme" });
    expect(messages).toEqual([
      "sonar acme_shop PR 7: sonar api/qualitygates/project_status answered 404: Pull request '7' in project 'acme_shop' not found; waiting",
      "sonar acme_shop PR 7: gate status NONE; waiting",
      "sonar acme_shop PR 7: sonar api/qualitygates/project_status answered 502: <html><body><h1>502 Bad Gateway</h1></body></html>\n; waiting",
    ]);
  });

  it("returns OK at once when the analysis is already there", async () => {
    const { client, sleeps } = setup(gateRoutes("qualitygate-pr-ok"));
    const result = await client.prGate("acme_shop", 7);
    expect(result).toMatchObject({ status: "OK", polls: 1 });
    expect(result.conditions).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it("times out, clamping the last wait to the time left", async () => {
    const { client, sleeps, messages } = setup(gateRoutes("qualitygate-pr-none"));
    const result = await client.prGate("acme_shop", 7, { timeoutMs: 2500 });
    expect(result).toEqual({ status: "TIMEOUT", conditions: [], newIssues: [], polls: 3 });
    expect(sleeps).toEqual([1000, 1500]);
    expect(messages.at(-1)).toBe("sonar acme_shop PR 7: no analysis after 2500 ms");
  });

  it("fails on an error that polling cannot fix", async () => {
    const { client } = setup([{ path: "api/qualitygates/project_status", fixture: "unauthorized.401" }]);
    await expect(client.prGate("acme_shop", 7)).rejects.toThrow("answered 401: Insufficient privileges");
  });

  it("defaults PR gate wait timeout to 30 minutes and checkPrGate reports PENDING non-blockingly", async () => {
    expect(DEFAULT_PR_GATE_TIMEOUT_MS).toBe(30 * 60_000);
    expect(DEFAULT_POLL.timeoutMs).toBe(30 * 60_000);
    const { client, sleeps } = setup(gateRoutes(["qualitygate-pr-not-found.404", "qualitygate-pr-none", "qualitygate-pr-ok"]));
    expect(await client.checkPrGate("acme_shop", 7)).toEqual({ status: "PENDING", conditions: [], newIssues: [] });
    expect(await client.checkPrGate("acme_shop", 7)).toEqual({ status: "PENDING", conditions: [], newIssues: [] });
    expect(await client.checkPrGate("acme_shop", 7)).toMatchObject({ status: "OK" });
    expect(sleeps).toEqual([]);
  });

  it("never logs the token", async () => {
    const { client, messages } = setup(gateRoutes(["qualitygate-pr-not-found.404", "qualitygate-pr-ok"]));
    await client.prGate("acme_shop", 7);
    expect(messages.length).toBeGreaterThan(0);
    expect(messages.join("\n")).not.toContain(TOKEN);
  });
});

describe("prGate after a new push", () => {
  const prList = (sha: string | undefined, date: string) =>
    ({ pullRequests: [{ key: "8" }, { key: "7", analysisDate: date, ...(sha === undefined ? {} : { commit: { sha } }) }] });

  it("waits until the PR's latest analysis is of the pushed commit", async () => {
    const lists = [prList("old", "2026-12-20T03:00:00+0000"), prList("new", "2026-12-20T03:05:00+0000")];
    const gets: string[] = [];
    const http = {
      get: async (path: string) => {
        gets.push(path);
        if (path === "api/project_pull_requests/list") return lists.shift() ?? prList("new", "");
        if (path === "api/qualitygates/project_status") return { projectStatus: { status: "OK", conditions: [] } };
        return { paging: { total: 0 }, issues: [] };
      },
    };
    const messages: string[] = [];
    const client = createSonarClient({ http, organization: "acme", sleep: async () => undefined, log: (m) => void messages.push(m) });
    expect(await client.prGate("acme_shop", 7, { commitSha: "new" })).toMatchObject({ status: "OK", polls: 2 });
    expect(gets.filter((p) => p === "api/qualitygates/project_status")).toHaveLength(1);
    expect(messages).toEqual(["sonar acme_shop PR 7: latest push not analysed yet; waiting"]);
  });

  it("prAnalysisFresh: commit first, then analysis date", () => {
    const after = Date.parse("2026-12-20T03:01:00Z");
    expect(prAnalysisFresh(prList("a", ""), "7", { commitSha: "a" })).toBe(true);
    expect(prAnalysisFresh(prList("a", ""), "7", { commitSha: "b", analyzedAfter: 0 })).toBe(false);
    expect(prAnalysisFresh(prList(undefined, "2026-12-20T03:02:00+0000"), "7", { commitSha: "b", analyzedAfter: after })).toBe(true);
    expect(prAnalysisFresh(prList(undefined, "2026-12-20T03:00:00+0000"), "7", { analyzedAfter: after })).toBe(false);
    expect(prAnalysisFresh(prList(undefined, "garbage"), "7", { analyzedAfter: after })).toBe(false);
    expect(prAnalysisFresh(prList(undefined, ""), "7", { commitSha: "b" })).toBe(false);
    expect(prAnalysisFresh(prList(undefined, ""), "7", {})).toBe(true);
    expect(prAnalysisFresh({}, "7", {})).toBe(false);
  });
});

describe("helpers", () => {
  it("fetchAllPages stops at the 10,000-result search cap", async () => {
    const pages: number[] = [];
    const { items, total } = await fetchAllPages(
      async (p) => {
        pages.push(p);
        return { paging: { total: 50_000 } };
      },
      () => [1],
      SEARCH_RESULT_CAP / 2,
    );
    expect(pages).toEqual([1, 2]);
    expect(items).toEqual([1, 1]);
    expect(total).toBe(50_000);
  });

  it("nextDelay grows by the factor up to the cap", () => {
    expect(nextDelay(5000, DEFAULT_POLL)).toBe(10_000);
    expect(nextDelay(50_000, DEFAULT_POLL)).toBe(60_000);
  });

  it("gateOutcome maps server statuses", () => {
    expect(gateOutcome("OK")).toBe("OK");
    expect(gateOutcome("WARN")).toBe("OK");
    expect(gateOutcome("ERROR")).toBe("ERROR");
    expect(gateOutcome("NONE")).toBeUndefined();
    expect(gateOutcome(undefined)).toBeUndefined();
  });

  it("isPending only for 404 and 5xx API errors", () => {
    expect(isPending(new SonarApiError(404, "p", ""))).toBe(true);
    expect(isPending(new SonarApiError(503, "p", ""))).toBe(true);
    expect(isPending(new SonarApiError(403, "p", ""))).toBe(false);
    expect(isPending(new Error("network"))).toBe(false);
  });
});

describe("sonarClientFromEnv", () => {
  it("wires config from env into an authenticated client", async () => {
    const { fetch, requests } = fakeFetch([{ path: "api/qualitygates/project_status", fixture: "qualitygate-pr-ok" }, { path: "api/issues/search", fixture: "issues-search-empty" }]);
    const client = sonarClientFromEnv(
      { SONAR_TOKEN: TOKEN, SONAR_ORGANIZATION: "acme", SONAR_HOST_URL: "https://sonar.example.com/" },
      { fetch },
    );
    expect((await client.prGate("acme_shop", 3)).status).toBe("OK");
    expect(requests[0]?.headers["Authorization"]).toBe(`Bearer ${TOKEN}`);
    expect(requests[1]?.query["organization"]).toBe("acme");
  });

  it("uses the global fetch by default", async () => {
    const { fetch, requests } = fakeFetch([{ path: "api/qualitygates/project_status", fixture: "qualitygate-pr-ok" }, { path: "api/issues/search", fixture: "issues-search-empty" }]);
    vi.stubGlobal("fetch", fetch);
    const client = barrel.sonarClientFromEnv({ SONAR_TOKEN: TOKEN, SONAR_ORGANIZATION: "acme" });
    expect((await client.prGate("acme_shop", 3)).status).toBe("OK");
    expect(requests).toHaveLength(2);
  });

  it("refuses to start without a token", () => {
    expect(() => sonarClientFromEnv({ SONAR_ORGANIZATION: "acme" })).toThrow("SONAR_TOKEN is not set");
  });
});
