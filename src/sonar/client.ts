import { sleep as realSleep } from "../jobs/echo-steps.js";
import { loadSonarConfig, type SonarConfig } from "./config.js";
import { SonarApiError, createSonarHttp, type QueryParams, type SonarFetch, type SonarHttp } from "./http.js";
import {
  COMMON_METRICS,
  LEGACY_METRICS,
  MQR_METRICS,
  asArray,
  asRecord,
  componentMeasures,
  hasAnyMetric,
  parseGate,
  parseHotspots,
  parseIssues,
  totalOf,
} from "./parse.js";
import type { ComponentMeasures, PrGateCheck, PrGateResult, QualityMetricSet, SonarHotspot, SonarIssue, SonarMeasures, SonarSnapshot } from "./types.js";

/** Sonar search endpoints refuse results past the 10,000th. */
export const SEARCH_RESULT_CAP = 10_000;

export interface PollOptions {
  readonly timeoutMs: number;
  readonly initialDelayMs: number;
  readonly maxDelayMs: number;
  readonly factor: number;
}

export const DEFAULT_PR_GATE_TIMEOUT_MS = 30 * 60_000;

export const DEFAULT_POLL: PollOptions = { timeoutMs: DEFAULT_PR_GATE_TIMEOUT_MS, initialDelayMs: 5_000, maxDelayMs: 60_000, factor: 2 };

export interface SonarClientOptions {
  readonly http: SonarHttp;
  readonly organization: string;
  /** Page size for every paged endpoint (Sonar's maximum is 500). */
  readonly pageSize?: number;
  readonly poll?: Partial<PollOptions>;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
  readonly log?: (message: string) => void;
}

/**
 * Which analysis the gate must come from. After a push to an already-analysed PR, the old gate is still
 * there until the new analysis lands; with these set, only an analysis of `commitSha` (when Sonar reports
 * the commit) or one dated at or after `analyzedAfter` (epoch ms) counts.
 */
export interface PrGateOptions extends Partial<PollOptions> {
  readonly commitSha?: string;
  readonly analyzedAfter?: number;
}

export interface SonarClient {
  sweep(projectKey: string): Promise<SonarSnapshot>;
  checkPrGate(projectKey: string, prNumber: number, options?: Pick<PrGateOptions, "commitSha" | "analyzedAfter">): Promise<PrGateCheck>;
  prGate(projectKey: string, prNumber: number, options?: PrGateOptions): Promise<PrGateResult>;
}

/**
 * Whether `api/project_pull_requests/list` shows an analysis of PR `pullRequest` recent enough for
 * `expect`: the same commit when Sonar reports one, else an analysis date at or after `analyzedAfter`.
 */
export function prAnalysisFresh(body: unknown, pullRequest: string, expect: Pick<PrGateOptions, "commitSha" | "analyzedAfter">): boolean {
  const entry = asArray(asRecord(body)["pullRequests"]).map((pr) => asRecord(pr)).find((pr) => pr["key"] === pullRequest);
  if (entry === undefined) return false;
  const sha = asRecord(entry["commit"])["sha"];
  if (expect.commitSha !== undefined && typeof sha === "string") return sha === expect.commitSha;
  if (expect.analyzedAfter === undefined) return expect.commitSha === undefined;
  const date = entry["analysisDate"];
  const at = typeof date === "string" ? Date.parse(date) : Number.NaN;
  return Number.isFinite(at) && at >= expect.analyzedAfter;
}

/** Fetches every page of a search: stops at `total`, an empty page, or the 10,000-result cap. */
export async function fetchAllPages<T>(
  fetchPage: (page: number) => Promise<unknown>,
  parse: (body: unknown) => T[],
  pageSize: number,
): Promise<{ items: T[]; total: number }> {
  const items: T[] = [];
  let total = 0;
  for (let page = 1; ; page++) {
    const body = await fetchPage(page);
    total = Math.max(total, totalOf(body));
    const batch = parse(body);
    items.push(...batch);
    if (batch.length === 0 || items.length >= total || page * pageSize >= SEARCH_RESULT_CAP) return { items, total };
  }
}

/** The next backoff delay, capped. */
export const nextDelay = (delay: number, poll: PollOptions): number => Math.min(poll.maxDelayMs, delay * poll.factor);

/** Server gate status → ours; undefined while the PR analysis is not there yet. */
export function gateOutcome(status: string | undefined): "OK" | "ERROR" | undefined {
  if (status === "OK" || status === "WARN") return "OK";
  if (status === "ERROR") return "ERROR";
  return undefined;
}

/** 404 (no analysis yet) and 5xx are worth polling again; anything else is a real failure. */
export const isPending = (error: unknown): boolean =>
  error instanceof SonarApiError && (error.status === 404 || error.status >= 500);

const METRIC_KEYS_REFUSED = /\bmetrics?\b.*\b(?:can['’]?t|cannot) be requested\b|\bmetric keys?\b.*\bnot found\b/i;

/** The server does not serve the metric keys asked for; other keys may still work. */
export const isMetricKeysError = (error: unknown): boolean =>
  error instanceof SonarApiError && (error.status === 404 || (error.status === 400 && METRIC_KEYS_REFUSED.test(error.detail)));

/** Errors that mean the request or token is wrong; a sweep must not hide them behind missing metrics. */
const isRequestError = (error: unknown): boolean =>
  error instanceof SonarApiError && [400, 401, 403].includes(error.status) && !isMetricKeysError(error);

export function createSonarClient(options: SonarClientOptions): SonarClient {
  const { http, organization } = options;
  const pageSize = options.pageSize ?? 500;
  const wait = options.sleep ?? realSleep;
  const now = options.now ?? Date.now;
  const log = options.log ?? (() => undefined);

  const searchIssues = (projectKey: string, extra: QueryParams) =>
    fetchAllPages(
      (p) => http.get("api/issues/search", { organization, componentKeys: projectKey, resolved: false, ps: pageSize, p, ...extra }),
      parseIssues,
      pageSize,
    );

  async function componentTree(projectKey: string, metrics: readonly string[]): Promise<{ base: unknown; components: unknown[] }> {
    let base: unknown;
    const { items } = await fetchAllPages(
      async (p) => {
        const body = await http.get("api/measures/component_tree", {
          component: projectKey,
          metricKeys: metrics.join(","),
          qualifiers: "FIL",
          ps: pageSize,
          p,
        });
        base ??= asRecord(body)["baseComponent"];
        return body;
      },
      (body) => asArray(asRecord(body)["components"]),
      pageSize,
    );
    return { base, components: items };
  }

  /**
   * MQR metrics first; refused metric keys or no MQR values at the project falls back to legacy. Metrics
   * are only context for the issues, so when none can be read the sweep logs it and goes on without them.
   */
  async function measures(projectKey: string): Promise<SonarMeasures> {
    const attempts: [QualityMetricSet, readonly string[]][] = [
      ["mqr", MQR_METRICS],
      ["legacy", LEGACY_METRICS],
    ];
    let last: { base: unknown; components: unknown[] } | undefined;
    for (const [set, qualityMetrics] of attempts) {
      try {
        last = await componentTree(projectKey, [...qualityMetrics, ...COMMON_METRICS]);
      } catch (error) {
        if (isRequestError(error)) throw error;
        const message = error instanceof Error ? error.message : String(error);
        if (set === "mqr" && isMetricKeysError(error)) {
          log(`sonar ${projectKey}: MQR metrics unavailable (${message}); trying legacy metrics`);
          continue;
        }
        log(`sonar ${projectKey}: metrics could not be read (${message}); carrying on with the issues only`);
        break;
      }
      const project = componentMeasures(last.base, set);
      if (hasAnyMetric(project.values, qualityMetrics)) {
        return { metricSet: set, project, files: last.components.map((c) => componentMeasures(c, set)) };
      }
      if (set === "mqr") log(`sonar ${projectKey}: no MQR measures; trying legacy metrics`);
    }
    const toNone = (c: unknown): ComponentMeasures => componentMeasures(c, "none");
    return { metricSet: "none", project: toNone(last?.base ?? { key: projectKey }), files: (last?.components ?? []).map((c) => toNone(c)) };
  }

  return {
    async sweep(projectKey) {
      const fetchedAt = new Date(now()).toISOString();
      const measured = await measures(projectKey);
      const issues = await searchIssues(projectKey, {});
      const hotspots = await fetchAllPages<SonarHotspot>(
        (p) => http.get("api/hotspots/search", { projectKey, status: "TO_REVIEW", ps: pageSize, p }),
        parseHotspots,
        pageSize,
      );
      if (issues.items.length < issues.total) {
        log(`sonar ${projectKey}: ${issues.total} open issues, fetched the first ${issues.items.length}`);
      }
      return {
        projectKey,
        fetchedAt,
        measures: measured,
        issues: issues.items,
        issuesTotal: issues.total,
        hotspots: hotspots.items,
      };
    },

    async checkPrGate(projectKey, prNumber, gateOptions = {}) {
      const { commitSha, analyzedAfter } = gateOptions;
      const pullRequest = String(prNumber);
      const needsFresh = commitSha !== undefined || analyzedAfter !== undefined;
      if (needsFresh) {
        const body = await http.get("api/project_pull_requests/list", { project: projectKey });
        const ok = prAnalysisFresh(body, pullRequest, {
          ...(commitSha === undefined ? {} : { commitSha }),
          ...(analyzedAfter === undefined ? {} : { analyzedAfter }),
        });
        if (!ok) {
          log(`sonar ${projectKey} PR ${pullRequest}: latest push not analysed yet; waiting`);
          return { status: "PENDING", conditions: [], newIssues: [] };
        }
      }
      try {
        const gate = parseGate(await http.get("api/qualitygates/project_status", { projectKey, pullRequest }));
        const status = gateOutcome(gate.status);
        if (status === undefined) {
          log(`sonar ${projectKey} PR ${pullRequest}: gate status ${gate.status ?? "missing"}; waiting`);
          return { status: "PENDING", conditions: gate.conditions, newIssues: [] };
        }
        const newIssues: SonarIssue[] = (await searchIssues(projectKey, { pullRequest })).items;
        return { status, conditions: gate.conditions, newIssues };
      } catch (error) {
        if (!isPending(error)) throw error;
        log(`sonar ${projectKey} PR ${pullRequest}: ${(error as Error).message}; waiting`);
        return { status: "PENDING", conditions: [], newIssues: [] };
      }
    },

    async prGate(projectKey, prNumber, gateOptions = {}) {
      const { commitSha, analyzedAfter, ...pollOverrides } = gateOptions;
      const poll: PollOptions = { ...DEFAULT_POLL, ...options.poll, ...pollOverrides };
      const pullRequest = String(prNumber);
      const freshExpect = {
        ...(commitSha === undefined ? {} : { commitSha }),
        ...(analyzedAfter === undefined ? {} : { analyzedAfter }),
      };
      const started = now();
      let delay = poll.initialDelayMs;
      for (let polls = 1; ; polls++) {
        const check = await this.checkPrGate(projectKey, prNumber, freshExpect);
        if (check.status !== "PENDING") {
          return { status: check.status, conditions: check.conditions, newIssues: check.newIssues, polls };
        }
        const remaining = poll.timeoutMs - (now() - started);
        if (remaining <= 0) {
          log(`sonar ${projectKey} PR ${pullRequest}: no analysis after ${poll.timeoutMs} ms`);
          return { status: "TIMEOUT", conditions: [], newIssues: [], polls };
        }
        await wait(Math.min(delay, remaining));
        delay = nextDelay(delay, poll);
      }
    },
  };
}

/** A client wired to the real network from SONAR_TOKEN / SONAR_ORGANIZATION / SONAR_HOST_URL. */
export function sonarClientFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
  extra: Omit<SonarClientOptions, "http" | "organization"> & { fetch?: SonarFetch } = {},
): SonarClient {
  const config: SonarConfig = loadSonarConfig(env);
  const { fetch: fetchImpl, ...rest } = extra;
  return createSonarClient({ ...rest, http: createSonarHttp(config, fetchImpl), organization: config.organization });
}
