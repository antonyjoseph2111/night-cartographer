import { describe, expect, it } from "vitest";
import { SonarApiError, buildUrl, createSonarHttp, errorDetail, type SonarFetch } from "./http.js";

const config = { baseUrl: "https://sonarcloud.io", token: "secret-token", organization: "acme" };

describe("buildUrl", () => {
  it("joins base and path and drops undefined params", () => {
    expect(buildUrl("https://sonarcloud.io/", "/api/issues/search", { p: 2, resolved: false, branch: undefined })).toBe(
      "https://sonarcloud.io/api/issues/search?p=2&resolved=false",
    );
    expect(buildUrl("https://host/sonar", "api/x")).toBe("https://host/sonar/api/x");
  });

  it("trims long runs of leading and trailing slashes fast (S8786)", () => {
    const slashes = "/".repeat(200_000);
    const started = performance.now();
    const url = buildUrl(`https://h${slashes}x${slashes}`, `${slashes}api/x`);
    expect(performance.now() - started).toBeLessThan(200);
    expect(url.endsWith("/x/api/x")).toBe(true);
  });
});

describe("errorDetail", () => {
  it("joins Sonar error messages", () => {
    expect(errorDetail('{"errors":[{"msg":"a"},{"msg":"b"},{}]}', "")).toBe("a; b");
  });

  it("keeps a raw prefix of non-JSON or message-less bodies", () => {
    expect(errorDetail("x".repeat(300), "")).toHaveLength(200);
    expect(errorDetail('{"other":1}', "")).toBe('{"other":1}');
  });

  it("redacts the token if a body echoes it", () => {
    expect(errorDetail('{"errors":[{"msg":"bad token secret-token"}]}', "secret-token")).toBe("bad token ***");
  });
});

describe("createSonarHttp", () => {
  it("sends the bearer token and a timeout abort signal (combined with caller signal), and parses JSON", async () => {
    const seen: Parameters<SonarFetch>[] = [];
    const controller = new AbortController();
    const http = createSonarHttp(
      config,
      async (url, init) => {
        seen.push([url, init]);
        return { status: 200, ok: true, text: async () => '{"a":1}' };
      },
      controller.signal,
    );
    expect(await http.get("api/x", { q: "y" })).toEqual({ a: 1 });
    expect(seen[0]?.[0]).toBe("https://sonarcloud.io/api/x?q=y");
    expect(seen[0]?.[1].headers).toEqual({ Authorization: "Bearer secret-token", Accept: "application/json" });
    expect(seen[0]?.[1].signal).toBeInstanceOf(AbortSignal);
    expect(seen[0]?.[1].signal?.aborted).toBe(false);
    controller.abort();
    expect(seen[0]?.[1].signal?.aborted).toBe(true);

    const defaultSignals: (AbortSignal | undefined)[] = [];
    const defaultHttp = createSonarHttp(config, async (_url, init) => {
      defaultSignals.push(init.signal);
      return { status: 200, ok: true, text: async () => '{"ok":true}' };
    });
    await defaultHttp.get("api/ping");
    expect(defaultSignals[0]).toBeInstanceOf(AbortSignal);
  });

  it("rejects a 2xx body that is not JSON", async () => {
    const http = createSonarHttp(config, async () => ({ status: 200, ok: true, text: async () => "<html>" }));
    await expect(http.get("api/x")).rejects.toThrow("sonar api/x answered 200: response is not JSON");
  });

  it("reports an empty error body without a detail suffix", async () => {
    const http = createSonarHttp(config, async () => ({ status: 500, ok: false, text: async () => "" }));
    const error = await http.get("api/x").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SonarApiError);
    expect((error as Error).message).toBe("sonar api/x answered 500");
    expect((error as Error).name).toBe("SonarApiError");
  });
});
