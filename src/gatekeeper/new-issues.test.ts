import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { SonarIssue } from "../sonar/types.js";
import { tempDir } from "../test-helpers.js";
import { parseSkipList, pickNewIssues, readSkipList } from "./new-issues.js";

const issue = (key: string): SonarIssue => ({ key, rule: "r", message: "m", component: "p:a.ts", path: "a.ts", line: undefined, type: undefined, severity: undefined, impacts: [] });

describe("the skip file", () => {
  it("holds one key per line; blank lines and # comments are ignored", () => {
    const text = "# left for a human\r\nAY-1\r\n\n   \n  AY-2  \n  # AY-3\nAY-4";
    expect([...parseSkipList(text)]).toEqual(["AY-1", "AY-2", "AY-4"]);
  });

  it("skips nothing when it is not set or does not exist", () => {
    expect(readSkipList(undefined).size).toBe(0);
    expect(readSkipList(join(tempDir(), "no-such-file")).size).toBe(0);
  });

  it("is read from disk, and a file that cannot be read is an error", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "skip"), "AY-1\n");
    expect([...readSkipList(join(dir, "skip"))]).toEqual(["AY-1"]);
    mkdirSync(join(dir, "a-directory"));
    expect(() => readSkipList(join(dir, "a-directory"))).toThrow("EISDIR");
  });
});

describe("pickNewIssues", () => {
  const list = ["A", "B", "C", "D", "E", "F", "G"].map(issue);
  const ranked = (n: number) => list.slice(0, n);

  function run(wanted: number, old: readonly string[]) {
    const asked: string[] = [];
    const result = pickNewIssues(ranked, wanted, async ({ key }) => {
      asked.push(key);
      return old.includes(key) ? "old" : undefined;
    });
    return { asked, result };
  }

  it("refills from further down the list, asking about each issue once and none past the last pick", async () => {
    const { asked, result } = run(2, ["A", "B", "D"]);
    const { picked, skipped } = await result;
    expect(picked.map((i) => i.key)).toEqual(["C", "E"]);
    expect(skipped).toEqual([{ key: "A", reason: "old" }, { key: "B", reason: "old" }, { key: "D", reason: "old" }]);
    expect(asked).toEqual(["A", "B", "C", "D", "E"]);
  });

  it("stops when the list runs out", async () => {
    const { asked, result } = run(5, ["A", "B", "C", "D", "E"]);
    expect((await result).picked.map((i) => i.key)).toEqual(["F", "G"]);
    expect(asked).toEqual(["A", "B", "C", "D", "E", "F", "G"]);
  });

  it("passes on a failed check instead of picking", async () => {
    await expect(pickNewIssues(ranked, 1, async () => Promise.reject(new Error("rate limited")))).rejects.toThrow("rate limited");
  });
});
