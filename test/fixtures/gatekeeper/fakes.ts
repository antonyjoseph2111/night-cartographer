import { execFileSync } from "node:child_process";
import { join } from "node:path";
import type { HttpFetch } from "../../../src/github/client.js";
import type { SonarFetch } from "../../../src/sonar/http.js";
import { makeGitRepo, tempDir } from "../../../src/test-helpers.js";

/** A bare git repo standing in for the GitHub fork, with `main` holding README.md. */
export function makeFork(): string {
  const work = makeGitRepo();
  const fork = join(tempDir("nc-fork-"), "fork.git");
  execFileSync("git", ["clone", "--quiet", "--bare", work, fork]);
  execFileSync("git", ["-C", fork, "branch", "-m", execFileSync("git", ["-C", fork, "symbolic-ref", "--short", "HEAD"]).toString().trim(), "main"]);
  return fork;
}

export const branchSha = (fork: string, branch: string): string | undefined => {
  try {
    return execFileSync("git", ["-C", fork, "rev-parse", `refs/heads/${branch}`], { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  } catch {
    return undefined;
  }
};

interface FakePr {
  number: number;
  head: string;
  base: string;
  title: string;
  state: "open" | "closed";
  comments: string[];
}

const reply = (status: number, body: unknown) => ({ status, ok: status < 300, text: async () => (body === undefined ? "" : JSON.stringify(body)) });

/** An in-memory GitHub REST API for one fork: branches, pulls, their comments, open and close. */
export function fakeGitHub(repo: string, branches: () => readonly string[] = () => []) {
  const prs: FakePr[] = [];
  const calls: { method: string; path: string; auth: string | undefined }[] = [];
  const fetch: HttpFetch = async (url, init) => {
    const parsed = new URL(url);
    const path = parsed.pathname;
    calls.push({ method: init.method, path, auth: init.headers["Authorization"] });
    const body = init.body === undefined ? {} : (JSON.parse(init.body) as Record<string, string>);
    const base = `/repos/${repo}`;
    const refs = `${base}/git/matching-refs/heads/`;
    if (init.method === "GET" && path.startsWith(refs)) {
      const prefix = path.slice(refs.length);
      return reply(200, branches().filter((b) => b.startsWith(prefix)).map((b) => ({ ref: `refs/heads/${b}` })));
    }
    if (init.method === "GET" && path === `${base}/pulls`) {
      const head = (parsed.searchParams.get("head") ?? "").split(":")[1];
      const state = parsed.searchParams.get("state");
      // newest first, as GitHub lists them
      return reply(200, prs.filter((p) => p.head === head && (state === "all" || p.state === state)).reverse().map((p) => ({ number: p.number, html_url: `https://github.com/${repo}/pull/${p.number}`, state: p.state, head: { ref: p.head } })));
    }
    if (init.method === "POST" && path === `${base}/pulls`) {
      if (prs.some((p) => p.head === body["head"] && p.state === "open")) return reply(422, { message: "Validation Failed", errors: [{ message: "A pull request already exists" }] });
      const pr: FakePr = { number: prs.length + 1, head: body["head"] ?? "", base: body["base"] ?? "", title: body["title"] ?? "", state: "open", comments: [] };
      prs.push(pr);
      return reply(201, { number: pr.number, html_url: `https://github.com/${repo}/pull/${pr.number}`, state: "open", head: { ref: pr.head } });
    }
    const pull = /^\/repos\/[^/]+\/[^/]+\/(pulls|issues)\/(\d+)(\/comments)?$/.exec(path);
    const pr = pull === null ? undefined : prs.find((p) => p.number === Number(pull[2]));
    if (pr === undefined) return reply(404, { message: "Not Found" });
    if (init.method === "PATCH") {
      pr.state = body["state"] === "closed" ? "closed" : pr.state;
      return reply(200, { number: pr.number, state: pr.state });
    }
    if (init.method === "GET") return reply(200, pr.comments.map((c) => ({ body: c })));
    pr.comments.push(body["body"] ?? "");
    return reply(201, { id: pr.comments.length });
  };
  return { fetch, prs, calls, created: () => calls.filter((c) => c.method === "POST" && c.path.endsWith("/pulls")).length };
}

export interface FakeSonarOptions {
  readonly projectKey: string;
  /** Open issues the sweep finds (raw Sonar issue JSON). */
  readonly issues: readonly Record<string, unknown>[];
  /** Gate status for each new commit analysed, in order (the last repeats). */
  readonly gates: readonly ("OK" | "ERROR")[];
  /** The fork, to read which commit each PR's branch is on ("analysing" it). */
  readonly fork: string;
  /** PR number to branch, from the fake GitHub. */
  readonly branchOf: (pr: number) => string | undefined;
}

/**
 * A SonarQube Cloud API that analyses a PR as soon as its branch has a commit: each new commit gets
 * the next gate status from `gates`. A failing gate reports a coverage condition and one new issue.
 */
export function fakeSonar(options: FakeSonarOptions) {
  const verdicts = new Map<string, "OK" | "ERROR">();
  const analysed = (pr: number): { sha: string; status: "OK" | "ERROR" } | undefined => {
    const branch = options.branchOf(pr);
    const sha = branch === undefined ? undefined : branchSha(options.fork, branch);
    if (sha === undefined) return undefined;
    if (!verdicts.has(sha)) verdicts.set(sha, options.gates[Math.min(verdicts.size, options.gates.length - 1)] ?? "OK");
    return { sha, status: verdicts.get(sha) ?? "OK" };
  };
  const fetch: SonarFetch = async (url) => {
    const parsed = new URL(url);
    const path = parsed.pathname.replace(/^\/+/, "");
    const q = Object.fromEntries(parsed.searchParams);
    const pr = q["pullRequest"] === undefined ? undefined : Number(q["pullRequest"]);
    const ok = (body: unknown) => ({ status: 200, ok: true, text: async () => JSON.stringify(body) });
    switch (path) {
      case "api/measures/component_tree":
        return ok({ paging: { total: 0 }, baseComponent: { key: options.projectKey, measures: [{ metric: "bugs", value: "2" }] }, components: [] });
      case "api/hotspots/search":
        return ok({ paging: { total: 0 }, hotspots: [] });
      case "api/issues/search": {
        if (pr === undefined) return ok({ paging: { total: options.issues.length }, issues: options.issues });
        const failing = analysed(pr)?.status === "ERROR";
        const issues = failing ? [{ key: `new-${pr}`, rule: "typescript:S1854", message: "Remove this useless assignment.", component: `${options.projectKey}:README.md`, line: 3 }] : [];
        return ok({ paging: { total: issues.length }, issues });
      }
      case "api/project_pull_requests/list": {
        const prNumbers = [1, 2, 3, 4, 5].filter((n) => analysed(n) !== undefined);
        return ok({ pullRequests: prNumbers.map((n) => ({ key: String(n), analysisDate: new Date().toISOString(), commit: { sha: analysed(n)?.sha } })) });
      }
      case "api/qualitygates/project_status": {
        const result = pr === undefined ? undefined : analysed(pr);
        if (result === undefined) return { status: 404, ok: false, text: async () => '{"errors":[{"msg":"Pull request not found"}]}' };
        const conditions =
          result.status === "ERROR"
            ? [{ status: "ERROR", metricKey: "new_coverage", comparator: "LT", errorThreshold: "80", actualValue: "41.0" }]
            : [{ status: "OK", metricKey: "new_coverage", comparator: "LT", errorThreshold: "80", actualValue: "92.0" }];
        return ok({ projectStatus: { status: result.status, conditions } });
      }
      default:
        throw new Error(`fakeSonar: no route for ${path}`);
    }
  };
  return { fetch, analysedCommits: () => verdicts.size };
}

/** A raw Sonar issue as api/issues/search returns it. */
export const rawIssue = (key: string, projectKey: string, type: string, severity: string, line: number): Record<string, unknown> => ({
  key,
  rule: type === "BUG" ? "typescript:S2259" : "typescript:S3776",
  message: `${type} ${key} needs a fix`,
  component: `${projectKey}:README.md`,
  line,
  type,
  severity,
  impacts: [{ softwareQuality: type === "BUG" ? "RELIABILITY" : "MAINTAINABILITY", severity: "HIGH" }],
});
