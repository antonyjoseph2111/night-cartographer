import { describe, expect, it } from "vitest";
import { NEEDS_HUMAN_RULES, parseNeedsHuman } from "./needs-human.js";

const block = (body: string): string => `I looked.\n\n\`\`\`needs-human\n${body}\n\`\`\`\n`;
const valid = JSON.stringify({ reason: "it breaks --config", options: ["keep it", "warn"] });

describe("parseNeedsHuman", () => {
  it("reads the reason and options, pretty-printed or not", () => {
    const asked = { kind: "asked", reason: "it breaks --config", options: ["keep it", "warn"] };
    expect(parseNeedsHuman(block(valid))).toEqual(asked);
    expect(parseNeedsHuman(block(JSON.stringify(JSON.parse(valid), null, 2)))).toEqual(asked);
    expect(parseNeedsHuman(`${block('{"reason":"old","options":["x"]}')}\nOn reflection:\n${block(valid)}`)).toEqual(asked);
  });

  it("puts each text on one line and limits how long and how many", () => {
    const reply = parseNeedsHuman(block(JSON.stringify({ reason: `a\n\n## b ${"x".repeat(900)}`, options: ["1", "2", "3", "4", "5", "6"] })));
    expect(reply).toMatchObject({ kind: "asked", options: ["1", "2", "3", "4", "5"] });
    const { reason } = reply as { reason: string };
    expect(reason.startsWith("a ## b x")).toBe(true);
    expect(reason).toHaveLength(600);
  });

  it("is nothing without a block, however the reply talks about it", () => {
    for (const reply of [null, undefined, "", "Fixed it; no needs-human block was needed.", `\`\`\`json\n${valid}\n\`\`\``]) {
      expect(parseNeedsHuman(reply)).toEqual({ kind: "none" });
    }
  });

  it.each([
    ["```needs-human\n" + valid, "not closed"],
    [block("{reason: nope}"), "valid JSON"],
    [block("null"), '"reason"'],
    [block('{"options":["a"]}'), '"reason"'],
    [block('{"reason":" ","options":["a"]}'), '"reason"'],
    [block('{"reason":"r"}'), '"options"'],
    [block('{"reason":"r","options":[]}'), '"options"'],
    [block('{"reason":"r","options":"a"}'), '"options"'],
    [block('{"reason":"r","options":["a",2]}'), '"options"'],
  ])("calls %j malformed", (reply, problem) => {
    expect(parseNeedsHuman(reply)).toEqual({ kind: "malformed", problem: expect.stringContaining(problem) });
  });

  it("tells the fixer a format it can read", () => {
    expect(parseNeedsHuman(NEEDS_HUMAN_RULES)).toMatchObject({ kind: "asked" });
  });
});
