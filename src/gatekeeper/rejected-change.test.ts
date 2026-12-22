import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { FileOmegaDurableTaskJournalStore } from "@future-agi/omega-core";
import { branchSha, fakeGitHub, fakeSonar, makeFork } from "../../test/fixtures/gatekeeper/fakes.js";
import { parseNightshiftConfig } from "../config/nightshift.js";
import { createGitHubClient } from "../github/client.js";
import { journalPath } from "../paths.js";
import { generateReport } from "../report/generate.js";
import { runSaga } from "../saga/saga.js";
import { createSonarClient } from "../sonar/client.js";
import { createSonarHttp } from "../sonar/http.js";
import { noSleep, tempDir } from "../test-helpers.js";
import type { TirionRunner } from "../tirion/runner.js";
import { openTirionBudget } from "./budget.js";
import { commitAll, git } from "./git.js";
import { fixJob, runLogPath, sonarFixSteps } from "./sonar-fix.js";

const BRANCH = "nightshift/sonar-K";
const issue = { key: "K", rule: "ts:S1", message: "m", component: "acme_shop:src/a.ts", path: "src/a.ts", line: 1, type: "BUG", severity: "MAJOR", impacts: [] };

/** Files to write in a round; null deletes one. */
type Edit = Readonly<Record<string, string | null>>;

const BASE: Edit = {
  "src/a.ts": "bad\n",
  "src/a.test.ts": 'it("works", () => {});\n',
  "db/migrations/1.sql": "create\n",
  "yarn.lock": "v1\n",
  "sonar-project.properties": "x=1\n",
};

function apply(dir: string, edit: Edit): void {
  for (const [path, content] of Object.entries(edit)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    if (content === null) rmSync(join(dir, path));
    else writeFileSync(join(dir, path), content);
  }
}

/** Runs one fix job for real over a shallow clone of a local fork; the fixer makes `edits[round]`. */
async function runFix(edits: readonly Edit[], gates: readonly ("OK" | "ERROR")[] = ["OK"], testCommand = "true", replies: readonly (string | undefined)[] = []) {
  const dataDir = tempDir();
  const fork = makeFork();
  const seed = join(tempDir(), "seed");
  await git(tempDir(), ["clone", "--quiet", fork, seed]);
  apply(seed, BASE);
  await commitAll(seed, "seed");
  await git(seed, ["push", "--quiet", "origin", "main"]);

  const config = parseNightshiftConfig({
    repos: [{ name: "shop", fork: "acme/shop", sonarProjectKey: "acme_shop", testCommand, defaultBranch: "main", cloneUrl: `file://${fork}`, issues: { exclude: ["**/migrations/**"] } }],
    sonar_fix: { max_repair_rounds: edits.length - 1 },
  });
  const github = fakeGitHub("acme/shop");
  const sonar = fakeSonar({ projectKey: "acme_shop", issues: [], gates, fork, branchOf: (n) => github.prs.find((p) => p.number === n)?.head });
  const prompts: string[] = [];
  /** The pushed commit when each round started. */
  const pushed: (string | undefined)[] = [];
  const tirionRunner: TirionRunner = async (inv) => {
    const value = (flag: string): string => inv.args[inv.args.indexOf(flag) + 1] ?? "";
    prompts.push(readFileSync(value("--prompt").replace(/^@/, ""), "utf8"));
    pushed.push(branchSha(fork, BRANCH));
    apply(value("--cd") || (inv.cwd ?? ""), edits[prompts.length - 1] ?? {});
    return { exitCode: 0, signal: null, stderr: "", stdout: JSON.stringify({ schema_version: 1, exit_code: 0, exit_classification: "success", session_id: "s", final_text: replies[prompts.length - 1] ?? "ok" }) };
  };
  // A resumed session is not given --cd, so every round is told where the worktree is.
  const worktree = join(dataDir, "worktrees", "sonar-fix_shop_K");
  const runner: TirionRunner = (inv) => tirionRunner({ ...inv, args: [...inv.args.filter((arg) => arg !== "--cd"), "--cd", worktree] });
  const job = fixJob("shop", issue);
  const steps = sonarFixSteps(job, { now: Date.now(), limitedSince: undefined }, {
    config,
    dataDir,
    sonar: () => createSonarClient({ http: createSonarHttp({ baseUrl: "https://sonarcloud.io", token: "t", organization: "acme" }, sonar.fetch), organization: "acme" }),
    github: () => createGitHubClient({ token: "gh" }, github.fetch),
    githubToken: () => undefined,
    budget: openTirionBudget({ maxRuns: 9, dir: join(dataDir, "budget"), now: Date.now() }),
    enqueue: () => ({ deduped: false }),
    tirionRunner: runner,
    sleep: noSleep,
  });
  const { receipt } = await runSaga({ taskId: job.step_id, epochId: "e", steps, journal: new FileOmegaDurableTaskJournalStore(journalPath(dataDir)) });
  const error = receipt.steps.find((s) => s.status === "failed")?.error;
  const log = readFileSync(runLogPath(dataDir), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { step: string; outcome: string; data?: Record<string, unknown> });
  const report = await generateReport({ dataDir, timeZone: "UTC", now: Date.now() });
  return { error, fork, github, prompts, pushed, report, done: log.at(-1), sha: () => branchSha(fork, BRANCH) };
}

const FIX: Edit = { "src/a.ts": "good\n" };

const REASON = "Refusing paths outside the directory would break --config.";
const ASKS = `Not mine to decide.\n\n\`\`\`needs-human\n${JSON.stringify({ reason: REASON, options: ["Accept the warning", "Deprecate the option first"] })}\n\`\`\``;
const DECISION = { reason: REASON, options: ["Accept the warning", "Deprecate the option first"] };

describe("a fix that needs a human", () => {
  it("opens no PR, runs no repair round and is listed for you to decide", async () => {
    const r = await runFix([{}, {}, {}], ["OK"], "true", [ASKS]);
    expect(r.prompts).toHaveLength(1);
    expect(r.sha()).toBeUndefined();
    expect(r.github.calls).toEqual([]);
    expect(r.done).toMatchObject({ step: "done", outcome: "needs human", data: { rounds: 1, needs_human: DECISION } });
    expect(r.report.main).toContain(
      `## For you to decide\n\n- **ts:S1 in shop** (src/a.ts:1): ${REASON} Options: (1) Accept the warning (2) Deprecate the option first No PR.\n\n## Needs you\n\n- Nothing besides the decisions above.`,
    );
    expect(r.report.main).toContain("Nothing I know of: no job failed.");
    expect(r.report.details).toContain("needs human");
    expect(r.report.json.facts.forYouToDecide).toEqual([{ jobId: "sonar-fix:shop:K", repo: "shop", issueKey: "K", rule: "ts:S1", file: "src/a.ts:1", ...DECISION, prUrl: null }]);
    expect(r.report.json.facts.fixJobs[0]).toMatchObject({ result: "needs human", decision: DECISION });
  }, 30_000);

  it("pushes nothing even if the fixer changed files all the same", async () => {
    const r = await runFix([FIX], ["OK"], "true", [ASKS]);
    expect(r.sha()).toBeUndefined();
    expect(r.github.calls).toEqual([]);
    expect(r.done).toMatchObject({ outcome: "needs human" });
  }, 30_000);

  it("in a repair of an open PR closes it, saying what there is to decide", async () => {
    const r = await runFix([FIX, {}, {}], ["ERROR"], "true", [undefined, ASKS]);
    expect(r.prompts).toHaveLength(2);
    expect(r.sha()).toBe(r.pushed[1]);
    expect(r.github.prs[0]?.state).toBe("closed");
    expect(r.github.prs[0]?.comments[0]).toContain("Closing: this needs a human decision. After 1 repair round, the fixer asked for a human decision");
    expect(r.github.prs[0]?.comments[0]).toContain("- Deprecate the option first");
    expect(r.done).toMatchObject({ outcome: "needs human" });
    expect(r.report.main).toContain("I closed [PR #1]");
    expect(r.report.main).not.toContain("Decide on the closed");
    expect(r.report.json.facts.forYouToDecide[0]?.prUrl).toContain("/pull/1");
  }, 30_000);

  it("with a malformed block is a failed round: nothing of it is pushed, and the next one is told why", async () => {
    const r = await runFix([FIX, {}], ["OK"], "true", ["```needs-human\nnot json\n```"]);
    expect(r.pushed).toEqual([undefined, undefined]);
    expect(r.prompts[1]).toContain("Your needs-human block could not be read: the block does not hold valid JSON.");
    // the second round changed nothing either
    expect(r.sha()).toBeUndefined();
    expect(r.done).toMatchObject({ outcome: "tests failing", data: { rounds: 2 } });
    expect(r.report.main).not.toContain("For you to decide");
  }, 30_000);

  it("after a rejected round, a malformed one does not let the rejected commit into what is pushed", async () => {
    const r = await runFix([{ ...FIX, "yarn.lock": "v2\n" }, { "yarn.lock": "v1\n" }, { "src/a.ts": "best\n" }], ["OK"], "true", [undefined, "```needs-human\n{}\n```"]);
    expect(r.done).toMatchObject({ outcome: "passed" });
    expect(await git(r.fork, ["log", "--format=", "--name-only", `main..${BRANCH}`])).not.toContain("yarn.lock");
  }, 30_000);
});

describe("a change that breaks the rules", () => {
  it.each<[string, Edit, string]>([
    ["an excluded path", { "db/migrations/1.sql": "drop\n" }, "db/migrations/1.sql: protected path"],
    [".github", { ".github/workflows/ci.yml": "x\n" }, ".github/workflows/ci.yml: files under .github/"],
    ["a lockfile", { "yarn.lock": "v2\n" }, "yarn.lock: lockfiles must not change"],
    ["SonarQube config", { "sonar-project.properties": "x=2\n" }, "sonar-project.properties: SonarQube config"],
    ["a suppression", { "src/a.ts": "good // NOSONAR\n" }, "src/a.ts:1: adds the suppression NOSONAR"],
    ["a deleted test", { "src/a.test.ts": null }, "src/a.test.ts: deletes this test file"],
    ["a skipped test", { "src/a.test.ts": 'it.skip("works", () => {});\n' }, 'src/a.test.ts: newly skips tests with it.skip("works")'],
  ])("%s: is never pushed, opens no PR, and is reported with the reason", async (_name, edit, reason) => {
    // the second round changes nothing, so the violation is still there
    const r = await runFix([{ ...FIX, ...edit }, {}]);
    expect(r.sha()).toBeUndefined();
    expect(r.github.calls).toEqual([]);
    expect(r.prompts).toHaveLength(2);
    expect(r.prompts[1]).toContain("Your change was rejected and not pushed");
    expect(r.prompts[1]).toContain(`- ${reason}`);
    expect(r.done).toMatchObject({ step: "done", outcome: "change rejected", data: { rounds: 2, rejected: [expect.stringContaining(reason)] } });
    expect(r.report.main).toContain(reason);
    expect(r.report.main).toContain("I pushed nothing and opened no PR.");
    expect(r.report.main).not.toContain("A clean night");
    expect(r.report.json.facts.fixJobs[0]).toMatchObject({ result: "change rejected", rejection: [expect.stringContaining(reason)] });
  }, 30_000);

  it("is checked again right before the push, so one committed by the tests is not pushed either", async () => {
    const r = await runFix([FIX], ["OK"], "echo v2 > yarn.lock && git -c user.name=t -c user.email=t@t commit -qam sneaky");
    expect(r.error).toContain("change rejected, nothing pushed: yarn.lock: lockfiles must not change");
    expect(r.sha()).toBeUndefined();
    expect(r.github.calls).toEqual([]);
  }, 30_000);

  it("states the rules in the first prompt and in repairs", async () => {
    const r = await runFix([{ ...FIX, "yarn.lock": "v2\n" }, {}]);
    for (const prompt of r.prompts) {
      expect(prompt).toContain("matching `**/migrations/**`");
      expect(prompt).toContain("anything under `.github/`, any lockfile, or SonarQube config");
      expect(prompt).toContain("`NOSONAR`, `eslint-disable`, `oxlint-disable`, `biome-ignore`, `@ts-ignore` or `@ts-nocheck`");
      expect(prompt).toContain("`@ts-expect-error` outside test files");
      expect(prompt).toContain("Do not change user-facing behaviour (CLI options, configuration, API, defaults, file formats)");
      expect(prompt).toContain("```needs-human\n");
      expect(prompt).toContain("deletes or renames a test, skips one");
      expect(prompt).toContain("removes assertions (`expect(...)`, `assert(...)`)");
    }
  }, 30_000);

  it("is pushed once repaired, without the rejected commit in its history", async () => {
    const r = await runFix([{ ...FIX, "db/migrations/1.sql": "drop\n" }, { "db/migrations/1.sql": "create\n" }]);
    expect(r.pushed).toEqual([undefined, undefined]);
    expect(r.done).toMatchObject({ outcome: "passed" });
    expect(r.github.prs).toEqual([expect.objectContaining({ state: "open", head: BRANCH })]);
    expect(await git(r.fork, ["log", "--format=", "--name-only", `main..${BRANCH}`])).toBe("src/a.ts");
  }, 30_000);

  it("opens no empty PR when the fixer undoes everything, and still reports the rejection", async () => {
    const r = await runFix([{ "yarn.lock": "v2\n" }, { "yarn.lock": "v1\n" }]);
    expect(r.sha()).toBeUndefined();
    expect(r.github.calls).toEqual([]);
    expect(r.done).toMatchObject({ outcome: "change rejected", data: { rejected: ["yarn.lock: lockfiles must not change"] } });
  }, 30_000);

  it("in a repair of an open PR is not pushed; the PR is closed saying why", async () => {
    const r = await runFix([FIX, { "src/a.ts": "better // NOSONAR\n" }], ["ERROR"]);
    expect(r.pushed[1]).toBeDefined();
    expect(r.sha()).toBe(r.pushed[1]);
    expect(r.github.prs[0]?.state).toBe("closed");
    expect(r.github.prs[0]?.comments[0]).toContain("rejected before it was pushed");
    expect(r.github.prs[0]?.comments[0]).toContain("- src/a.ts:1: adds the suppression NOSONAR");
    expect(r.done).toMatchObject({ outcome: "change rejected" });
    expect(r.report.main).toContain("I never pushed that change, closed [PR #1]");
  }, 30_000);

  it("a second clean repair of an open PR is pushed from the shallow clone", async () => {
    const r = await runFix([FIX, { "src/a.ts": "better // NOSONAR\n" }, { "src/a.ts": "best\n" }], ["ERROR", "OK"]);
    expect(r.done).toMatchObject({ outcome: "passed" });
    expect(r.sha()).not.toBe(r.pushed[1]);
    expect(await git(r.fork, ["show", `${BRANCH}:src/a.ts`])).toBe("best");
    expect(await git(r.fork, ["log", "-p", `main..${BRANCH}`])).not.toContain("NOSONAR");
  }, 30_000);
});
