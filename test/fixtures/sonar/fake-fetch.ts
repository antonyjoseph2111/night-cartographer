import { readFileSync } from "node:fs";
import type { SonarFetch } from "../../../src/sonar/http.js";

/** A recorded Sonar response by fixture name (in this folder, without `.json`). */
export const fixture = (name: string): string => readFileSync(new URL(`./${name}.json`, import.meta.url), "utf8");

export interface FakeRoute {
  readonly path: string;
  /** Query parameters that must equal these values. */
  readonly query?: Readonly<Record<string, string>>;
  readonly status?: number;
  /** A fixture name, or several served in order (the last repeats) for polling. */
  readonly fixture: string | readonly string[];
}

export interface RecordedRequest {
  readonly path: string;
  readonly query: Record<string, string>;
  readonly headers: Record<string, string>;
}

/** A fetch that answers from recorded fixtures and records each request; an unmatched request fails the test. */
export function fakeFetch(routes: readonly FakeRoute[]): { fetch: SonarFetch; requests: RecordedRequest[] } {
  const requests: RecordedRequest[] = [];
  const served = new Map<FakeRoute, number>();
  const fetch: SonarFetch = async (url, init) => {
    const parsed = new URL(url);
    const path = parsed.pathname.replace(/^\/+/, "");
    const query = Object.fromEntries(parsed.searchParams);
    requests.push({ path, query, headers: init.headers });
    const route = routes.find((r) => r.path === path && Object.entries(r.query ?? {}).every(([k, v]) => query[k] === v));
    if (route === undefined) throw new Error(`fakeFetch: no route for ${path}?${parsed.searchParams}`);
    const names = typeof route.fixture === "string" ? [route.fixture] : route.fixture;
    const index = served.get(route) ?? 0;
    served.set(route, index + 1);
    const name = names[Math.min(index, names.length - 1)] ?? "";
    const body = fixture(name);
    // `name.404` is a recorded 404 body; a route's `status` overrides it
    const status = route.status ?? Number(/\.(\d{3})$/.exec(name)?.[1] ?? 200);
    return { status, ok: status >= 200 && status < 300, text: async () => body };
  };
  return { fetch, requests };
}
