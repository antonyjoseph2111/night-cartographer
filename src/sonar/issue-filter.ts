import type { SonarIssue } from "./types.js";

/** Which issues of a repo may become fix jobs, by path glob. */
export interface IssuePathFilter {
  /** When set, only issues in files matching one of these are eligible. */
  readonly include?: readonly string[];
  /** Issues in files matching one of these are never eligible, even when included. */
  readonly exclude?: readonly string[];
}

/** The index of the `}` that closes the `{` at `open`. */
function closingBrace(glob: string, open: number): number {
  let depth = 0;
  for (let i = open; i < glob.length; i++) {
    if (glob[i] === "{") depth++;
    if (glob[i] === "}" && --depth === 0) return i;
  }
  throw new Error(`glob "${glob}" has an unclosed {`);
}

/** Splits on the commas that are not inside a nested `{}`. */
function splitAlternatives(body: string): string[] {
  const parts = [""];
  let depth = 0;
  for (const char of body) {
    if (char === "{") depth++;
    if (char === "}") depth--;
    if (char === "," && depth === 0) parts.push("");
    else parts[parts.length - 1] += char;
  }
  return parts;
}

/** `a.{ts,js}` → `a.ts`, `a.js`. */
export function expandBraces(glob: string): string[] {
  const open = glob.indexOf("{");
  if (open < 0) {
    if (glob.includes("}")) throw new Error(`glob "${glob}" has an unopened }`);
    return [glob];
  }
  const close = closingBrace(glob, open);
  const head = glob.slice(0, open);
  const tails = expandBraces(glob.slice(close + 1));
  return splitAlternatives(glob.slice(open + 1, close))
    .flatMap((part) => expandBraces(part))
    .flatMap((part) => tails.map((tail) => `${head}${part}${tail}`));
}

function globSource(glob: string): string {
  let source = "";
  for (let i = 0; i < glob.length; i++) {
    const char = glob[i] ?? "";
    if (glob.startsWith("**/", i) && (i === 0 || glob[i - 1] === "/")) {
      source += "(?:[^/]+/)*";
      i += 2;
    } else if (glob.startsWith("**", i)) {
      source += ".*";
      i += 1;
    } else if (char === "*") source += "[^/]*";
    else if (char === "?") source += "[^/]";
    else source += char.replace(/[\\^$.|+()[\]]/, String.raw`\$&`);
  }
  return source;
}

/**
 * A case-sensitive matcher for a repo-relative path glob: `**` crosses directories, `*` and `?` do not,
 * `{a,b}` picks one. Throws on a glob that could never match as written, so a typo cannot pass unseen.
 */
export function compileGlob(glob: string): (path: string) => boolean {
  if (glob.startsWith("!")) throw new Error(`glob "${glob}" must not start with "!"; use exclude`);
  const clean = glob.replace(/^\.\//, "");
  if (clean.startsWith("/")) throw new Error(`glob "${glob}" must be relative to the repo root`);
  const pattern = new RegExp(`^(?:${expandBraces(clean).map((g) => globSource(g)).join("|")})$`);
  return (path) => pattern.test(path);
}

/** The issues the filter lets through, and how many it left out. An issue with no path cannot match an include. */
export function filterIssues(issues: readonly SonarIssue[], filter: IssuePathFilter = {}): { eligible: SonarIssue[]; leftOut: number } {
  const include = filter.include?.map((glob) => compileGlob(glob));
  const exclude = (filter.exclude ?? []).map((glob) => compileGlob(glob));
  const eligible = issues.filter(({ path }) => {
    if (path === undefined) return include === undefined;
    if (exclude.some((matches) => matches(path))) return false;
    return include === undefined || include.some((matches) => matches(path));
  });
  return { eligible, leftOut: issues.length - eligible.length };
}
