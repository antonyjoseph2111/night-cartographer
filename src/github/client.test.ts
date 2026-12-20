import { describe, expect, it } from "vitest";
import { fakeGitHub } from "../../test/fixtures/gatekeeper/fakes.js";
import { GitHubApiError, createGitHubClient, githubErrorDetail, loadGitHubConfig, type HttpFetch } from "./client.js";

const TOKEN = "ghp_secret_token";

describe("createGitHubClient", () => {
  it("finds, creates, comments on and closes PRs with the bearer token", async () => {
    const gh = fakeGitHub("acme/shop");
    const client = createGitHubClient({ token: TOKEN, apiUrl: "https://api.github.com/" }, gh.fetch);
    expect(await client.findOpenPullRequest("acme/shop", "b")).toBeUndefined();
    const pr = await client.createPullRequest("acme/shop", { title: "t", head: "b", base: "main", body: "x" });
    expect(pr).toEqual({ number: 1, url: "https://github.com/acme/shop/pull/1", state: "open", head: "b" });
    expect(await client.findOpenPullRequest("acme/shop", "b")).toEqual(pr);
    await client.addComment("acme/shop", 1, "hello");
    expect(await client.listComments("acme/shop", 1)).toEqual(["hello"]);
    await client.closePullRequest("acme/shop", 1);
    expect(await client.findOpenPullRequest("acme/shop", "b")).toBeUndefined();
    expect(gh.calls.every((c) => c.auth === `Bearer ${TOKEN}`)).toBe(true);
  });

  it("throws API errors that name the call but not the token", async () => {
    const gh = fakeGitHub("acme/shop");
    const client = createGitHubClient({ token: TOKEN }, gh.fetch);
    const error = await client.closePullRequest("acme/shop", 9).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GitHubApiError);
    expect((error as Error).message).toBe("github PATCH /repos/acme/shop/pulls/9 answered 404: Not Found");
    await client.createPullRequest("acme/shop", { title: "t", head: "b", base: "main", body: "" });
    await expect(client.createPullRequest("acme/shop", { title: "t", head: "b", base: "main", body: "" })).rejects.toThrow(
      "answered 422: Validation Failed; A pull request already exists",
    );
  });

  it("tolerates odd bodies", async () => {
    const replies: string[] = ["{}", "[{}, {\"body\": 3}, {\"body\": \"ok\"}]", ""];
    const fetch: HttpFetch = async () => ({ status: 200, ok: true, text: async () => replies.shift() ?? "" });
    const client = createGitHubClient({ token: TOKEN }, fetch);
    expect(await client.findOpenPullRequest("a/b", "x")).toBeUndefined();
    expect(await client.listComments("a/b", 1)).toEqual(["ok"]);
    await expect(client.createPullRequest("a/b", { title: "", head: "", base: "", body: "" })).rejects.toThrow("pull request without a number");
  });

  it("passes an AbortSignal timeout on every request", async () => {
    const signals: (AbortSignal | undefined)[] = [];
    const fetch: HttpFetch = async (_url, init) => {
      signals.push(init.signal);
      return { status: 200, ok: true, text: async () => "[]" };
    };
    const client = createGitHubClient({ token: TOKEN, timeoutMs: 2_000 }, fetch);
    await client.findOpenPullRequest("a/b", "main");
    await client.listComments("a/b", 1);
    expect(signals).toHaveLength(2);
    expect(signals.every((s) => s instanceof AbortSignal && !s.aborted)).toBe(true);
  });

  it("fills missing PR fields", async () => {
    const fetch: HttpFetch = async () => ({ status: 201, ok: true, text: async () => '{"number": 4}' });
    expect(await createGitHubClient({ token: TOKEN }, fetch).createPullRequest("a/b", { title: "", head: "", base: "", body: "" })).toEqual({
      number: 4, url: "", state: "", head: "",
    });
  });
});

describe("githubErrorDetail and loadGitHubConfig", () => {
  it("masks the token and cuts raw bodies", () => {
    expect(githubErrorDetail(`{"message":"bad ${TOKEN}"}`, TOKEN)).toBe("bad ***");
    expect(githubErrorDetail("x".repeat(300), "")).toHaveLength(200);
  });

  it("reads GITHUB_TOKEN and GITHUB_API_URL, naming only the variable when missing", () => {
    expect(loadGitHubConfig({ GITHUB_TOKEN: " t " })).toEqual({ token: "t" });
    expect(loadGitHubConfig({ GITHUB_TOKEN: "t", GITHUB_API_URL: "https://ghe/api" })).toEqual({ token: "t", apiUrl: "https://ghe/api" });
    expect(() => loadGitHubConfig({})).toThrow(/^GITHUB_TOKEN is not set$/);
  });
});
