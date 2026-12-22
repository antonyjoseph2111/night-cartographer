import { compileGlob } from "../sonar/issue-filter.js";
import { isTestIssuePath } from "../sonar/top-issues.js";

/**
 * What a fix may never do, checked on its full diff against the base branch before anything is pushed:
 * touch a protected file, add a suppression, or delete or skip a test. Pure: git.ts reads the diff.
 */

export interface AddedLine {
  readonly line: number;
  readonly text: string;
}

/** One file of the diff. A rename is a deleted file plus an added one. */
export interface FileChange {
  readonly path: string;
  /** Git's status letter: `A`, `M`, `D` or `T`. */
  readonly status: string;
  readonly added: readonly AddedLine[];
  readonly removed: readonly string[];
  /** Whole contents, read only for files `holdsTests` names. */
  readonly before?: string;
  readonly after?: string;
}

/** The most reasons a rejection lists, so a runaway change does not flood the prompt and the report. */
export const MAX_REASONS = 20;

const LOCKFILE = /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|packages\.lock\.json|pnpm-lock\.yaml|go\.sum|gradle\.lockfile|[^/]+\.lockb?)$/i;
const SONAR_CONFIG = /(?:^|\/)(?:\.?sonar[^/]*\.properties|\.sonar(?:lint|qube|cloud)\/.*)$/i;
const SUPPRESSION = /NOSONAR|(?:eslint|oxlint)-disable(?:-next-line|-line)?|biome-ignore(?:-all|-start|-end)?|@ts-ignore|@ts-nocheck|@ts-expect-error/gi;
/** Test files may assert that something does not type-check, so `@ts-expect-error` is theirs to use. */
const TEST_SUPPRESSION = new RegExp(SUPPRESSION.source.replace("|@ts-expect-error", ""), SUPPRESSION.flags);

const SCRIPT_FILE = /\.[cm]?[jt]sx?$/i;

/** True for script files in test locations: the ones whose test cases are compared. */
export const holdsTests = (path: string): boolean => isTestIssuePath(path) && SCRIPT_FILE.test(path);

/** The rules as the fixer is told them; keep in step with `changeViolations`. */
export function guardRules(exclude: readonly string[]): string {
  return [
    "Your full diff against the base branch is checked before anything is pushed. It is rejected if it:",
    ...(exclude.length === 0 ? [] : [`- adds, edits or deletes a file matching ${exclude.map((glob) => `\`${glob}\``).join(", ")};`]),
    "- adds, edits or deletes anything under `.github/`, any lockfile, or SonarQube config;",
    "- adds a `NOSONAR`, `eslint-disable`, `oxlint-disable`, `biome-ignore`, `@ts-ignore` or `@ts-nocheck`",
    "  comment, or a `@ts-expect-error` outside test files;",
    "- deletes or renames a test, skips one (`.skip`, `.todo`, `.only`, `xit` and the like), or removes assertions (`expect(...)`, `assert(...)`).",
  ].join("\n");
}

// ---- finding test cases ----

export interface TestCalls {
  /** Titles of the test cases. */
  readonly cases: readonly string[];
  /** Calls that keep a test from running, such as `it.skip("title")`; `.only` skips all the others. */
  readonly skips: readonly string[];
}

const TEST_CALL = /(?<![\w$.])([xf]?)(it|test|specify|describe|suite)((?:\s*\.\s*[A-Za-z]+)*)\s*(?=[(`])/g;
const MORE_MODIFIERS = /^((?:\s*\.\s*[A-Za-z]+)*)\s*(?=[(`])/;
const INNER_SKIP = /(?<![\w$.])(?:(?:this|ctx|context|t)\.)?skip\s*\(|\bskip\s*:\s*true\b/g;
/** Modifiers that take arguments of their own before the test's: `it.each(table)("title", ...)`. */
const CURRIED = new Set(["each", "for", "skipIf", "runIf"]);
const DISABLING = new Set(["skip", "todo", "only", "skipIf", "runIf", "fixme", "fails", "failing"]);
const CASE_MODIFIERS = new Set([...DISABLING, "each", "for", "concurrent", "sequential"]);

const blank = (text: string): string => text.replace(/[^\n]/g, " ");

/** Blanks whole-line comments, so a commented-out test counts as deleted. */
const withoutComments = (text: string): string => text.replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, blank).replace(/^[ \t]*\/\/.*$/gm, blank);

const isQuote = (char: string | undefined): boolean => char === '"' || char === "'" || char === "`";

/** The index of the quote closing the one at `open`; a plain string ends at its line's end at the latest. */
function closingQuote(text: string, open: number): number {
  const quote = text[open];
  let i = open + 1;
  while (i < text.length && text[i] !== quote && (quote === "`" || text[i] !== "\n")) i += text[i] === "\\" ? 2 : 1;
  return i;
}

/** The index just past the `(...)` or template literal at `open`. */
function afterGroup(text: string, open: number): number {
  if (text[open] === "`") return closingQuote(text, open) + 1;
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (isQuote(text[i])) i = closingQuote(text, i);
    else if (text[i] === "(") depth++;
    else if (text[i] === ")" && --depth === 0) return i + 1;
  }
  return text.length;
}

function firstArgument(text: string, open: number): { title: string; literal: boolean } {
  let start = open + 1;
  while (/\s/.test(text[start] ?? "")) start++;
  if (isQuote(text[start])) return { title: text.slice(start + 1, closingQuote(text, start)), literal: true };
  const rest = text.slice(start);
  const end = rest.search(/[,)\n]/);
  return { title: (end < 0 ? rest : rest.slice(0, end)).trim(), literal: false };
}

const modifierNames = (chain: string | undefined): string[] => (chain ?? "").split(".").map((name) => name.trim()).filter((name) => name !== "");

/** The test cases and skips in a JavaScript or TypeScript test file (Vitest, Jest, Mocha and Playwright style). */
export function findTests(source: string): TestCalls {
  const text = withoutComments(source);
  const cases: string[] = [];
  const skips: string[] = [];
  for (const match of text.matchAll(TEST_CALL)) {
    const [whole, prefix = "", name = "", chain] = match;
    const modifiers = modifierNames(chain);
    let at = match.index + whole.length;
    let called = true;
    while (CURRIED.has(modifiers.at(-1) ?? "")) {
      at = afterGroup(text, at);
      const more = MORE_MODIFIERS.exec(text.slice(at, at + 200));
      // `const slow = it.skipIf(ci);` defines no test itself.
      called = more !== null;
      at += more?.[0].length ?? 0;
      const next = modifierNames(more?.[1]);
      if (next.length === 0) break;
      modifiers.push(...next);
    }
    const { title, literal } = called ? firstArgument(text, at) : { title: "", literal: false };
    const disabled = prefix !== "" || modifiers.some((modifier) => DISABLING.has(modifier));
    if (disabled) skips.push(`${[`${prefix}${name}`, ...modifiers].join(".")}(${JSON.stringify(title)})`);
    const isCase = called && name !== "describe" && name !== "suite" && modifiers.every((modifier) => CASE_MODIFIERS.has(modifier));
    // Playwright's `test.skip(condition)` inside a test is a skip, not a case.
    if (isCase && (literal || !disabled)) cases.push(title);
  }
  for (const [inner] of text.matchAll(INNER_SKIP)) skips.push(inner.endsWith("(") ? `${inner})` : inner);
  return { cases, skips };
}

// ---- the rules ----

/** Hands out each item at most as often as it was put in. */
function pool(items: readonly string[]): (item: string) => boolean {
  const left = new Map<string, number>();
  for (const item of items) left.set(item, (left.get(item) ?? 0) + 1);
  return (item) => {
    const count = left.get(item) ?? 0;
    left.set(item, count - 1);
    return count > 0;
  };
}

function pathReasons(files: readonly FileChange[], exclude: readonly string[]): string[] {
  const globs = exclude.map((glob) => ({ glob, matches: compileGlob(glob) }));
  return files.flatMap(({ path }) => {
    const excluded = globs.find(({ matches }) => matches(path));
    if (excluded !== undefined) return [`${path}: protected path (issues.exclude \`${excluded.glob}\`) must not change`];
    if (path.startsWith(".github/")) return [`${path}: files under .github/ must not change`];
    if (LOCKFILE.test(path)) return [`${path}: lockfiles must not change`];
    if (SONAR_CONFIG.test(path)) return [`${path}: SonarQube config must not change`];
    return [];
  });
}

/** From the first suppression to the end of the line: what makes a moved suppression recognisable. */
const suppressionText = (line: string, pattern: RegExp): string | undefined => {
  const at = line.search(pattern);
  return at < 0 ? undefined : line.slice(at).trim();
};

/** A suppression the same file already had, on a line that was only edited or moved, is not new. */
function suppressionReasons(files: readonly FileChange[]): string[] {
  return files.flatMap(({ path, added, removed }) => {
    const pattern = isTestIssuePath(path) ? TEST_SUPPRESSION : SUPPRESSION;
    const wasThere = pool(removed.flatMap((line) => suppressionText(line, pattern) ?? []));
    return added.flatMap(({ line, text }) => {
      const found = suppressionText(text, pattern);
      if (found === undefined || wasThere(found)) return [];
      const names = [...new Set([...text.matchAll(pattern)].map(([name]) => name))];
      return [`${path}:${line}: adds the suppression ${names.join(", ")}`];
    });
  });
}

const ASSERTION_CALL = /(?<![\w$.])(?:expect(?:\.soft)?|assert(?:\.[A-Za-z]+)?)\s*\(/g;

/** Counts `expect(...)` / `assert(...)` / `assert.<method>(...)` calls outside whole-line comments. */
export function countAssertions(source: string): number {
  return [...withoutComments(source).matchAll(ASSERTION_CALL)].length;
}

/** Rejects any edit, deletion, or replacement of a locked regression/proof test file. */
export function proofTestViolations(files: readonly FileChange[], lockedPaths: readonly string[]): string[] {
  const locked = new Set(lockedPaths.map((p) => p.replace(/^\.\//, "")));
  return files
    .filter(({ path }) => locked.has(path.replace(/^\.\//, "")))
    .map(({ path }) => `${path}: locked proof test must not be modified`);
}

function testReasons(files: readonly FileChange[]): string[] {
  const parsed = files.map((file) => ({
    file,
    before: findTests(file.before ?? ""),
    after: findTests(file.after ?? ""),
    beforeAssertions: holdsTests(file.path) ? countAssertions(file.before ?? "") : 0,
    afterAssertions: holdsTests(file.path) ? countAssertions(file.after ?? "") : 0,
  }));
  const stillThere = pool(parsed.flatMap(({ after }) => after.cases));
  const wasSkipped = pool(parsed.flatMap(({ before }) => before.skips));
  const totalBeforeAssertions = parsed.reduce((sum, entry) => sum + entry.beforeAssertions, 0);
  const totalAfterAssertions = parsed.reduce((sum, entry) => sum + entry.afterAssertions, 0);
  const assertionsDropped = totalAfterAssertions < totalBeforeAssertions;
  return parsed.flatMap(({ file, before, after, beforeAssertions, afterAssertions }) => {
    const gone = before.cases.filter((title) => !stillThere(title));
    const newSkips = after.skips.filter((skip) => !wasSkipped(skip));
    // A deleted file is fine only when all of its tests moved to another one.
    const fileGone = file.status === "D" && isTestIssuePath(file.path) && (before.cases.length === 0 || gone.length > 0);
    const removedAssertions =
      assertionsDropped && !fileGone && afterAssertions < beforeAssertions
        ? [`${file.path}: removes ${beforeAssertions - afterAssertions} assertion(s) (${beforeAssertions} -> ${afterAssertions})`]
        : [];
    return [
      ...(fileGone ? [`${file.path}: deletes this test file`] : gone.map((title) => `${file.path}: deletes or renames the test ${JSON.stringify(title)}`)),
      ...newSkips.map((skip) => `${file.path}: newly skips tests with ${skip}`),
      ...removedAssertions,
    ];
  });
}

/** Why a change must not be pushed, one reason per finding; empty when it may be. */
export function changeViolations(files: readonly FileChange[], exclude: readonly string[] = []): string[] {
  const reasons = [...pathReasons(files, exclude), ...suppressionReasons(files), ...testReasons(files)];
  if (reasons.length <= MAX_REASONS) return reasons;
  return [...reasons.slice(0, MAX_REASONS), `and ${reasons.length - MAX_REASONS} more`];
}
