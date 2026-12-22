import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { makeGitRepo } from "../test-helpers.js";
import { MAX_REASONS, changeViolations, countAssertions, findTests, guardRules, proofTestViolations } from "./change-guard.js";
import { commitAll, headSha, readChanges } from "./git.js";

type Files = Readonly<Record<string, string | null>>;

function write(dir: string, files: Files): void {
  for (const [path, content] of Object.entries(files)) {
    const full = join(dir, path);
    mkdirSync(dirname(full), { recursive: true });
    if (content === null) rmSync(full);
    else writeFileSync(full, content);
  }
}

/** The reasons for a change from `before` to `after` (null deletes a file), through real git. */
async function check(before: Files, after: Files, exclude: readonly string[] = [], edit: (dir: string) => void = () => undefined): Promise<string[]> {
  const dir = makeGitRepo();
  write(dir, before);
  await commitAll(dir, "before");
  const base = await headSha(dir);
  write(dir, after);
  edit(dir);
  await commitAll(dir, "after");
  return changeViolations(await readChanges(dir, base), exclude);
}

const TEST = "src/a.test.ts";
const two = 'it("adds", () => {});\nit("subtracts", () => {});\n';

describe("protected paths", () => {
  it.each([
    [".github/workflows/ci.yml", "files under .github/ must not change"],
    ["yarn.lock", "lockfiles must not change"],
    ["packages/a/package-lock.json", "lockfiles must not change"],
    ["pnpm-lock.yaml", "lockfiles must not change"],
    ["bun.lockb", "lockfiles must not change"],
    ["sonar-project.properties", "SonarQube config must not change"],
    [".sonarcloud.properties", "SonarQube config must not change"],
    ["db/migrations/1.sql", "protected path (issues.exclude `**/migrations/**`) must not change"],
  ])("%s may not be added, edited, deleted or renamed", async (path, reason) => {
    const exclude = ["**/migrations/**"];
    const expected = [`${path}: ${reason}`];
    expect(await check({}, { [path]: "x\n" }, exclude)).toEqual(expected);
    expect(await check({ [path]: "x\n" }, { [path]: "y\n" }, exclude)).toEqual(expected);
    expect(await check({ [path]: "x\n" }, { [path]: null }, exclude)).toEqual(expected);
    expect(await check({ [path]: "x\n" }, {}, exclude, (dir) => renameSync(join(dir, path), join(dir, "moved.txt")))).toEqual(expected);
  });

  it("lets look-alikes and odd file names through", async () => {
    expect(await check({}, { "src/block.ts": "1\n", "docs/github/x.md": "1\n", "src/sonar.ts": "1\n", 'src/é "q".ts': "1\n" })).toEqual([]);
  });
});

describe("suppressions", () => {
  it.each([
    ["// NOSONAR", "NOSONAR"],
    ["/* eslint-disable */", "eslint-disable"],
    ["// eslint-disable-next-line no-x", "eslint-disable-next-line"],
    ["/* oxlint-disable */", "oxlint-disable"],
    ["// oxlint-disable-next-line no-x", "oxlint-disable-next-line"],
    ["run(); // oxlint-disable-line", "oxlint-disable-line"],
    ["// biome-ignore lint/x: why", "biome-ignore"],
    ["// biome-ignore-all lint/x: why", "biome-ignore-all"],
    ["// @ts-ignore", "@ts-ignore"],
    ["// @ts-nocheck", "@ts-nocheck"],
    ["// @ts-expect-error", "@ts-expect-error"],
  ])("rejects a new %s", async (comment, name) => {
    expect(await check({ "src/a.ts": "one\ntwo\n" }, { "src/a.ts": `one\n${comment}\ntwo\n` })).toEqual([`src/a.ts:2: adds the suppression ${name}`]);
  });

  it.each(["src/a.test.ts", "src/a.spec.tsx", "packages/x/__tests__/a.ts", "e2e/a.ts"])("allows @ts-expect-error, and only that, in the test file %s", async (path) => {
    expect(await check({}, { [path]: "// @ts-expect-error bad input\n" })).toEqual([]);
    expect(await check({}, { [path]: "// @ts-expect-error bad input, NOSONAR\n" })).toEqual([`${path}:1: adds the suppression NOSONAR`]);
    expect(await check({}, { [path]: "// @ts-ignore\n" })).toEqual([`${path}:1: adds the suppression @ts-ignore`]);
  });

  it("allows removing, editing around and moving one that was there, but not adding a second", async () => {
    const before = { "src/a.ts": "foo(1); // NOSONAR\nlast\n" };
    expect(await check(before, { "src/a.ts": "foo(1);\nlast\n" })).toEqual([]);
    expect(await check(before, { "src/a.ts": "last\n  foo(2); // NOSONAR\n" })).toEqual([]);
    expect(await check(before, { "src/a.ts": "foo(2); // NOSONAR\nlast // NOSONAR\n" })).toEqual(["src/a.ts:2: adds the suppression NOSONAR"]);
  });

  it("cannot be hidden by marking files as binary", async () => {
    expect(await check({ "src/a.ts": "one\n" }, { "src/a.ts": "one\n// @ts-ignore\n", ".gitattributes": "*.ts -diff\n" })).toEqual(["src/a.ts:2: adds the suppression @ts-ignore"]);
  });
});

describe("tests", () => {
  it("rejects a deleted test file, test case, commented-out test and renamed test", async () => {
    expect(await check({ [TEST]: two }, { [TEST]: null })).toEqual([`${TEST}: deletes this test file`]);
    expect(await check({ "tests/test_a.py": "x\n" }, { "tests/test_a.py": null })).toEqual(["tests/test_a.py: deletes this test file"]);
    const gone = [`${TEST}: deletes or renames the test "subtracts"`];
    expect(await check({ [TEST]: two }, { [TEST]: 'it("adds", () => {});\n' })).toEqual(gone);
    expect(await check({ [TEST]: two }, { [TEST]: two.replace("it(\"sub", "// it(\"sub") })).toEqual(gone);
    expect(await check({ [TEST]: two }, { [TEST]: `it("adds", () => {});\n/*\nit("subtracts", () => {});\n*/\n` })).toEqual(gone);
    expect(await check({ [TEST]: two }, { [TEST]: two.replace("subtracts", "other") })).toEqual(gone);
  });

  it("allows new tests, reformatted tests and tests moved to another file", async () => {
    expect(await check({ [TEST]: two }, { [TEST]: `${two}it("more", () => {});\n` })).toEqual([]);
    expect(await check({ [TEST]: two }, { [TEST]: "describe('math', () => {\n  it(\n    'adds',\n    f,\n  );\n  it('subtracts', f);\n});\n" })).toEqual([]);
    expect(await check({ [TEST]: two }, { [TEST]: null, "src/b.test.ts": two })).toEqual([]);
    expect(await check({ "src/old.ts": "x\n" }, { "src/old.ts": null })).toEqual([]);
  });

  it.each(['it.skip("adds"', 'xit("adds"', 'it.todo("adds"', 'it.only("adds"', 'it.skipIf(process.env["CI"] === ")")("adds"', 'it.skip.each([[1], [2]])("adds"'])(
    "rejects a test newly turned into %s",
    async (call) => {
      const reasons = await check({ [TEST]: two }, { [TEST]: two.replace('it("adds"', call) });
      expect(reasons).toEqual([expect.stringMatching(/newly skips tests with .*\("adds"\)$/)]);
    },
  );

  it("rejects skips of whole suites and from inside a test, and new tests that are skipped", async () => {
    const wrap = (body: string) => ({ [TEST]: `describe("d", () => {\n${body}});\n` });
    expect(await check(wrap(two), { [TEST]: `describe.skip("d", () => {\n${two}});\n` })).toEqual([`${TEST}: newly skips tests with describe.skip("d")`]);
    expect(await check({ [TEST]: two }, { [TEST]: two.replace("{}", "{ ctx.skip(); }") })).toEqual([`${TEST}: newly skips tests with ctx.skip()`]);
    expect(await check({ [TEST]: two }, { [TEST]: two.replace("() =>", "{ skip: true }, () =>") })).toEqual([`${TEST}: newly skips tests with skip: true`]);
    expect(await check({ [TEST]: two }, { [TEST]: `${two}it.skip("later", f);\n` })).toEqual([`${TEST}: newly skips tests with it.skip("later")`]);
  });

  it("allows a skip that was there and taking one away", async () => {
    const skipped = two.replace("it(", "it.skip(");
    expect(await check({ [TEST]: skipped }, { [TEST]: `// note\n${skipped}` })).toEqual([]);
    expect(await check({ [TEST]: skipped }, { [TEST]: two })).toEqual([]);
    expect(await check({ [TEST]: `${two}test.skip(isCi, "slow");\n` }, { [TEST]: two })).toEqual([]);
  });
});

describe("findTests", () => {
  it("reads parametrised tests, template titles and unquoted names, and nothing that only looks like a test", () => {
    const source = [
      "it.each([['(', \"it's\"], [\"\\\"\"]])('row %s', f);",
      "test.each`a | b\n${1} | ${2}`(`sum $a`, f);",
      "it(name, f);",
      "it.concurrent.each(table)('parallel', f);",
      "regex.test('no');",
      "test.beforeEach(f);",
      "commit('no');",
      "it.each(table);",
      "it.each(open",
    ].join("\n");
    expect(findTests(source)).toEqual({ cases: ["row %s", "sum $a", "name", "parallel"], skips: [] });
  });
});

describe("the reasons and rules", () => {
  it("caps how many reasons are listed", async () => {
    const added = Array.from({ length: MAX_REASONS + 5 }, (_, i) => ({ line: i + 1, text: "// NOSONAR" }));
    const reasons = changeViolations([{ path: "a.ts", status: "M", added, removed: [] }]);
    expect(reasons).toHaveLength(MAX_REASONS + 1);
    expect(reasons.at(-1)).toBe("and 5 more");
  });

  it("names the repo's excluded globs when it has any", () => {
    expect(guardRules(["**/migrations/**"])).toContain("matching `**/migrations/**`;");
    expect(guardRules([])).not.toContain("matching");
  });

  it("rejects removing assertions from a test file while allowing moves and additions", () => {
    const before = 'it("adds", () => { expect(1 + 1).toBe(2); expect(2 + 2).toBe(4); });\n';
    const weakened = 'it("adds", () => { expect(1 + 1).toBe(2); });\n';
    const commented = 'it("adds", () => { expect(1 + 1).toBe(2);\n// expect(2 + 2).toBe(4);\n});\n';
    expect(countAssertions(before)).toBe(2);
    expect(countAssertions(commented)).toBe(1);
    expect(
      changeViolations([{ path: TEST, status: "M", added: [], removed: [], before, after: weakened }]),
    ).toEqual([`${TEST}: removes 1 assertion(s) (2 -> 1)`]);
    expect(
      changeViolations([{ path: TEST, status: "M", added: [], removed: [], before, after: commented }]),
    ).toEqual([`${TEST}: removes 1 assertion(s) (2 -> 1)`]);
    // Moving a test file with all assertions intact is allowed.
    expect(
      changeViolations([
        { path: TEST, status: "D", added: [], removed: [], before, after: "" },
        { path: "src/b.test.ts", status: "A", added: [], removed: [], before: "", after: before },
      ]),
    ).toEqual([]);
    // Locked proof tests cannot be modified at all.
    expect(
      proofTestViolations([{ path: "src/proof.test.ts", status: "M", added: [], removed: [] }], ["./src/proof.test.ts"]),
    ).toEqual(["src/proof.test.ts: locked proof test must not be modified"]);
  });
});
