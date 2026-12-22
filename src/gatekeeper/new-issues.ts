import { readFileSync } from "node:fs";
import type { SonarIssue } from "../sonar/types.js";

/** The issue keys in a skip file's text: one per line; blank lines and lines starting with `#` are ignored. */
export function parseSkipList(text: string): ReadonlySet<string> {
  const lines = text.split("\n").map((line) => line.trim());
  return new Set(lines.filter((line) => line !== "" && !line.startsWith("#")));
}

/** Thin I/O boundary: no path or no file means nothing is skipped; any other read error is thrown. */
export function readSkipList(path: string | undefined): ReadonlySet<string> {
  if (path === undefined) return new Set();
  try {
    return parseSkipList(readFileSync(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Set();
    throw error;
  }
}

export interface NewIssues {
  readonly picked: readonly SonarIssue[];
  readonly skipped: readonly { readonly key: string; readonly reason: string }[];
}

/**
 * Goes down the ranked list until `wanted` issues are new (no `skipReason`) or the list runs out.
 * `ranked(n)` is the first `n` of the list; a longer call must start with the shorter one.
 */
export async function pickNewIssues(
  ranked: (n: number) => readonly SonarIssue[],
  wanted: number,
  skipReason: (issue: SonarIssue) => Promise<string | undefined>,
): Promise<NewIssues> {
  const picked: SonarIssue[] = [];
  const skipped: { key: string; reason: string }[] = [];
  let seen = 0;
  for (let n = wanted; picked.length < wanted; n *= 2) {
    const list = ranked(n);
    for (const issue of list.slice(seen)) {
      if (picked.length === wanted) break;
      const reason = await skipReason(issue);
      if (reason === undefined) picked.push(issue);
      else skipped.push({ key: issue.key, reason });
    }
    if (list.length < n) break;
    seen = list.length;
  }
  return { picked, skipped };
}
