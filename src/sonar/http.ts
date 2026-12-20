import type { SonarConfig } from "./config.js";
import { trimLeadingSlashes, trimTrailingSlashes } from "./strings.js";

/** The slice of a fetch Response the client reads. */
export interface SonarFetchResponse {
  readonly status: number;
  readonly ok: boolean;
  text(): Promise<string>;
}

/** The network boundary; the global `fetch` fits it, tests pass a fake. */
export type SonarFetch = (
  url: string,
  init: { readonly headers: Record<string, string>; readonly signal?: AbortSignal },
) => Promise<SonarFetchResponse>;

export type QueryParams = Readonly<Record<string, string | number | boolean | undefined>>;

export interface SonarHttp {
  get(path: string, params?: QueryParams): Promise<unknown>;
}

/** A non-2xx answer. Carries the path and status; never the token or headers. */
export class SonarApiError extends Error {
  constructor(
    readonly status: number,
    readonly path: string,
    detail: string,
  ) {
    super(`sonar ${path} answered ${status}${detail ? `: ${detail}` : ""}`);
    this.name = "SonarApiError";
  }
}

export function buildUrl(baseUrl: string, path: string, params: QueryParams = {}): string {
  const url = new URL(trimLeadingSlashes(path), `${trimTrailingSlashes(baseUrl)}/`);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) url.searchParams.set(key, String(value));
  }
  return url.toString();
}

/** Sonar error bodies look like `{"errors":[{"msg":"..."}]}`; anything else is cut to 200 chars. */
export function errorDetail(body: string, secret: string): string {
  let detail = body.slice(0, 200);
  try {
    const parsed = JSON.parse(body) as { errors?: { msg?: unknown }[] };
    const messages = (parsed.errors ?? []).map((e) => e.msg).filter((m): m is string => typeof m === "string");
    if (messages.length > 0) detail = messages.join("; ");
  } catch {
    // not JSON: keep the raw prefix
  }
  return secret ? detail.split(secret).join("***") : detail;
}

const realFetch: SonarFetch = (url, init) => fetch(url, init);

export function createSonarHttp(config: SonarConfig, fetchImpl: SonarFetch = realFetch, signal?: AbortSignal): SonarHttp {
  const headers = { Authorization: `Bearer ${config.token}`, Accept: "application/json" };
  return {
    async get(path, params) {
      const response = await fetchImpl(buildUrl(config.baseUrl, path, params), signal ? { headers, signal } : { headers });
      const body = await response.text();
      if (!response.ok) throw new SonarApiError(response.status, path, errorDetail(body, config.token));
      try {
        return JSON.parse(body) as unknown;
      } catch {
        throw new SonarApiError(response.status, path, "response is not JSON");
      }
    },
  };
}
