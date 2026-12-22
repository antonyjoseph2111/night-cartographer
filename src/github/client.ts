import { trimTrailingSlashes } from "../sonar/strings.js";

/** The slice of `fetch` the GitHub client uses; the global `fetch` fits it, tests pass a fake. */
export type HttpFetch = (
  url: string,
  init: {
    readonly method: string;
    readonly headers: Record<string, string>;
    readonly body?: string;
    readonly signal?: AbortSignal;
  },
) => Promise<{ readonly status: number; readonly ok: boolean; text(): Promise<string> }>;

export const GITHUB_API_URL = "https://api.github.com";
export const DEFAULT_GITHUB_TIMEOUT_MS = 30_000;

export interface PullRequest {
  readonly number: number;
  readonly url: string;
  readonly state: string;
  readonly head: string;
}

/** A non-2xx answer. Names the method, path and status; never the token. */
export class GitHubApiError extends Error {
  constructor(
    readonly status: number,
    readonly method: string,
    readonly path: string,
    detail: string,
  ) {
    super(`github ${method} ${path} answered ${status}${detail ? `: ${detail}` : ""}`);
    this.name = "GitHubApiError";
  }
}

export interface GitHubClient {
  /** The open PR from `branch` (in the same repo), if there is one. */
  findOpenPullRequest(repo: string, branch: string): Promise<PullRequest | undefined>;
  /** The newest PR from `branch`, open or closed. */
  findPullRequest(repo: string, branch: string): Promise<PullRequest | undefined>;
  /** Whether `branch` exists. Every error answer is thrown, so a failed check never reads as "no". */
  branchExists(repo: string, branch: string): Promise<boolean>;
  createPullRequest(repo: string, input: { title: string; head: string; base: string; body: string }): Promise<PullRequest>;
  closePullRequest(repo: string, prNumber: number): Promise<void>;
  /** Comment bodies on a PR, oldest first (first 100). */
  listComments(repo: string, prNumber: number): Promise<string[]>;
  addComment(repo: string, prNumber: number, body: string): Promise<void>;
}

export interface AllowedPrTarget {
  readonly repo: string;
  readonly base?: string;
}

export interface GitHubConfig {
  readonly token: string;
  readonly apiUrl?: string;
  readonly timeoutMs?: number;
  /** When set, every PR operation targeting a repo/base outside this allowlist is refused. */
  readonly allowedTargets?: readonly AllowedPrTarget[];
}

/** Refuses any GitHub PR target or base branch that does not match the configured fork allowlist. */
export function assertAllowedTarget(
  allowedTargets: readonly AllowedPrTarget[] | undefined,
  repo: string,
  base?: string,
): void {
  if (allowedTargets === undefined) return;
  const target = allowedTargets.find((t) => t.repo === repo);
  if (target === undefined) {
    const allowed = allowedTargets.map((t) => t.repo).join(", ") || "none";
    throw new Error(`fork safety: refused GitHub PR operation targeting "${repo}" (allowed: ${allowed})`);
  }
  if (base !== undefined && target.base !== undefined && target.base !== base) {
    throw new Error(`fork safety: refused PR base "${base}" on "${repo}" (expected "${target.base}")`);
  }
}

/** Reads GITHUB_TOKEN (and optional GITHUB_API_URL). The error names the variable, never a value. */
export function loadGitHubConfig(env: Readonly<Record<string, string | undefined>>): GitHubConfig {
  const token = env["GITHUB_TOKEN"]?.trim();
  if (!token) throw new Error("GITHUB_TOKEN is not set");
  const apiUrl = env["GITHUB_API_URL"]?.trim();
  return apiUrl ? { token, apiUrl } : { token };
}

/** GitHub error bodies hold `message`; anything else is cut. The token is masked if echoed. */
export function githubErrorDetail(body: string, token: string): string {
  let detail = body.slice(0, 200);
  try {
    const parsed = JSON.parse(body) as { message?: unknown; errors?: { message?: unknown }[] };
    const parts = [parsed.message, ...(parsed.errors ?? []).map((e) => e.message)].filter((m): m is string => typeof m === "string");
    if (parts.length > 0) detail = parts.join("; ");
  } catch {
    // not JSON: keep the raw prefix
  }
  return token ? detail.split(token).join("***") : detail;
}

const splitRepo = (repo: string): [string, string] => {
  const [owner = "", name = ""] = repo.split("/");
  return [owner, name];
};

function toPullRequest(value: unknown): PullRequest {
  const record = (value ?? {}) as { number?: unknown; html_url?: unknown; state?: unknown; head?: { ref?: unknown } };
  if (typeof record.number !== "number") throw new Error("github: pull request without a number");
  return {
    number: record.number,
    url: typeof record.html_url === "string" ? record.html_url : "",
    state: typeof record.state === "string" ? record.state : "",
    head: typeof record.head?.ref === "string" ? record.head.ref : "",
  };
}

const realFetch: HttpFetch = (url, init) => fetch(url, init);

export function createGitHubClient(config: GitHubConfig, fetchImpl: HttpFetch = realFetch): GitHubClient {
  const base = trimTrailingSlashes(config.apiUrl ?? GITHUB_API_URL);
  const headers = {
    Authorization: `Bearer ${config.token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "Content-Type": "application/json",
  };
  async function call(method: string, path: string, body?: object): Promise<unknown> {
    const response = await fetchImpl(`${base}${path}`, {
      method,
      headers,
      signal: AbortSignal.timeout(config.timeoutMs ?? DEFAULT_GITHUB_TIMEOUT_MS),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    if (!response.ok) throw new GitHubApiError(response.status, method, path.split("?")[0] ?? path, githubErrorDetail(text, config.token));
    return text === "" ? undefined : (JSON.parse(text) as unknown);
  }
  /** The newest PR from `branch` in that state. */
  async function findByHead(repo: string, branch: string, state: "open" | "all"): Promise<PullRequest | undefined> {
    assertAllowedTarget(config.allowedTargets, repo);
    const [owner] = splitRepo(repo);
    const head = encodeURIComponent(`${owner}:${branch}`);
    const pulls = await call("GET", `/repos/${repo}/pulls?state=${state}&head=${head}&per_page=10`);
    const first = Array.isArray(pulls) ? pulls[0] : undefined;
    return first === undefined ? undefined : toPullRequest(first);
  }
  return {
    findOpenPullRequest: (repo, branch) => findByHead(repo, branch, "open"),
    findPullRequest: (repo, branch) => findByHead(repo, branch, "all"),
    async branchExists(repo, branch) {
      assertAllowedTarget(config.allowedTargets, repo);
      // matching-refs answers a missing branch with an empty list, so a 404 is a real error (no repo, no access).
      const path = branch.split("/").map(encodeURIComponent).join("/");
      const refs = await call("GET", `/repos/${repo}/git/matching-refs/heads/${path}`);
      if (!Array.isArray(refs)) throw new Error(`github: no list of refs for ${branch}`);
      // it matches by prefix: AY-1 would also list AY-10
      return refs.some((ref: { ref?: unknown }) => ref?.ref === `refs/heads/${branch}`);
    },
    async createPullRequest(repo, input) {
      assertAllowedTarget(config.allowedTargets, repo, input.base);
      const [owner] = splitRepo(repo);
      if (input.head.includes(":") && !input.head.startsWith(`${owner}:`)) {
        throw new Error(`fork safety: refused cross-repo PR head "${input.head}" on "${repo}"`);
      }
      return toPullRequest(await call("POST", `/repos/${repo}/pulls`, input));
    },
    async closePullRequest(repo, prNumber) {
      assertAllowedTarget(config.allowedTargets, repo);
      await call("PATCH", `/repos/${repo}/pulls/${prNumber}`, { state: "closed" });
    },
    async listComments(repo, prNumber) {
      assertAllowedTarget(config.allowedTargets, repo);
      const comments = await call("GET", `/repos/${repo}/issues/${prNumber}/comments?per_page=100`);
      return (Array.isArray(comments) ? comments : []).flatMap((c: { body?: unknown }) => (typeof c?.body === "string" ? [c.body] : []));
    },
    async addComment(repo, prNumber, body) {
      assertAllowedTarget(config.allowedTargets, repo);
      await call("POST", `/repos/${repo}/issues/${prNumber}/comments`, { body });
    },
  };
}
