// Linear string helpers that replace regexes Sonar flags for super-linear backtracking (S8786).

/** `s` without trailing `/` characters. */
export function trimTrailingSlashes(s: string): string {
  let end = s.length;
  while (end > 0 && s[end - 1] === "/") end--;
  return s.slice(0, end);
}

/** `s` without leading `/` characters. */
export function trimLeadingSlashes(s: string): string {
  let start = 0;
  while (start < s.length && s[start] === "/") start++;
  return s.slice(start);
}

/** `s` with each Markdown link `[text](address)` cut down to its text. */
export function dropLinkTargets(s: string): string {
  let out = "";
  let from = 0;
  for (let at = s.indexOf("]("); at >= 0; at = s.indexOf("](", from)) {
    // both searches stay within what is consumed next, so this stays linear
    const text = s.slice(from, at);
    const open = text.lastIndexOf("[");
    if (open < 0) {
      out += s.slice(from, at + 2);
      from = at + 2;
      continue;
    }
    const close = s.indexOf(")", at + 2);
    if (close < 0) break;
    out += text.slice(0, open) + text.slice(open + 1);
    from = close + 1;
  }
  return out + s.slice(from);
}

/** One-character test for what a regex `\s` matches (the same set `trim` removes). */
const isSpace = (ch: string): boolean => ch.trim() === "";

const isSeparator = (ch: string): boolean => ch === "=" || ch === ":";

const LINE_TERMINATORS = ["\n", "\r", "\u2028", "\u2029"];

/**
 * Splits a trimmed properties line into key and value, as `^([^=:\s]+)\s*[=:]\s*(.*)$` did: the key
 * runs to the first `=`, `:` or whitespace and is not empty, whitespace may precede the separator,
 * and the value is the rest, trimmed. Undefined when the line has no such shape.
 */
export function splitPropertyLine(line: string): { key: string; value: string } | undefined {
  let i = 0;
  while (i < line.length && !isSeparator(line[i] as string) && !isSpace(line[i] as string)) i++;
  if (i === 0) return undefined;
  const key = line.slice(0, i);
  while (i < line.length && isSpace(line[i] as string)) i++;
  if (i >= line.length || !isSeparator(line[i] as string)) return undefined;
  i++;
  while (i < line.length && isSpace(line[i] as string)) i++;
  const value = line.slice(i);
  // `.` does not match line terminators, so the old pattern rejected a value holding one
  if (LINE_TERMINATORS.some((t) => value.includes(t))) return undefined;
  return { key, value: value.trim() };
}
