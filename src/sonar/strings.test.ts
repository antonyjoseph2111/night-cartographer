import { describe, expect, it } from "vitest";
import { dropLinkTargets, splitPropertyLine, trimLeadingSlashes, trimTrailingSlashes } from "./strings.js";

// The regexes these helpers replaced, kept here only as the behaviour reference on short inputs.
const OLD_TRAILING = /\/+$/;
const OLD_LEADING = /^\/+/;
const OLD_PROPERTY = /^([^=:\s]+)\s*[=:]\s*(.*)$/;

const oldProperty = (line: string) => {
  const match = OLD_PROPERTY.exec(line);
  return match?.[1] === undefined ? undefined : { key: match[1], value: (match[2] ?? "").trim() };
};

describe("slash trimming matches the old regexes", () => {
  const samples = ["", "/", "///", "a", "a/", "a//", "/a", "//a//", "https://h/x/", "a/b//c", "/ /"];
  it.each(samples)("%j", (s) => {
    expect(trimTrailingSlashes(s)).toBe(s.replace(OLD_TRAILING, ""));
    expect(trimLeadingSlashes(s)).toBe(s.replace(OLD_LEADING, ""));
  });
});

describe("dropLinkTargets", () => {
  it.each([
    ["see [a.js](https://h/a.js#L4) and [b](b.md).", "see a.js and b."],
    ["no links [here] (or here)", "no links [here] (or here)"],
    ["an open [link](never closes", "an open [link](never closes"],
    ["stray ](x) then [y](z)", "stray ](x) then y"],
  ])("%j", (line, text) => {
    expect(dropLinkTargets(line)).toBe(text);
  });

  it("finishes fast on long adversarial input", () => {
    const started = performance.now();
    dropLinkTargets(`${"[".repeat(100_000)}${"](".repeat(100_000)}`);
    dropLinkTargets(`${"](".repeat(100_000)})`);
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe("splitPropertyLine matches the old regex", () => {
  const samples = [
    "k=v", "k = v", "k: v", "k:v", "k\t=\tv", "k==v", "k=:v", "k=", "k =", "k:", "k = a = b ",
    "=v", ":v", "k", "k v", "k  v=1", "a.b-c_d=x y", " k=v", "k=v\u2028w", "k=\u2028v",
    "k\u2028=v", "k\u00a0=v", "k\ufeff=v", "k=\r", "ключ=значение", "k=v\r\nz", "",
  ];
  it.each(samples)("%j", (line) => {
    expect(splitPropertyLine(line)).toEqual(oldProperty(line));
  });
});
