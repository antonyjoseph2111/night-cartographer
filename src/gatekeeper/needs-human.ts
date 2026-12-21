/**
 * The fixer's way out when no fix is its to make: it changes nothing and ends its reply with a
 * `needs-human` block. Pure: reads the reply text, nothing else.
 */

export interface HumanDecision {
  readonly reason: string;
  readonly options: readonly string[];
}

export type NeedsHumanReply =
  | { readonly kind: "none" }
  | ({ readonly kind: "asked" } & HumanDecision)
  /** There is a `needs-human` block, but it does not say what one must; `problem` says why. */
  | { readonly kind: "malformed"; readonly problem: string };

const MAX_REASON = 600;
const MAX_OPTION = 300;
const MAX_OPTIONS = 5;

const OPENING = /^\s*```\s*needs-human\s*$/;
const CLOSING = /^\s*```\s*$/;

/** The rule and the block format as the fixer is told them; keep in step with `parseNeedsHuman`. */
export const NEEDS_HUMAN_RULES = [
  "Do not change user-facing behaviour (CLI options, configuration, API, defaults, file formats) just to",
  "satisfy a rule. If the only fix does that, or the issue looks like a false positive, change no files and",
  "end your reply with this block, holding valid JSON with a reason and at least one option for a human:",
  "",
  "```needs-human",
  '{"reason": "why there is no fix you should make", "options": ["one way to go", "another way to go"]}',
  "```",
].join("\n");

/** One line, cut to `max`: the text goes into a report and a PR comment. */
function tidy(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

const nonBlank = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";

const malformed = (problem: string): NeedsHumanReply => ({ kind: "malformed", problem });

/** Reads the last `needs-human` block of a reply. */
export function parseNeedsHuman(reply: string | null | undefined): NeedsHumanReply {
  const lines = (reply ?? "").split("\n");
  const open = lines.findLastIndex((line) => OPENING.test(line));
  if (open < 0) return { kind: "none" };
  const length = lines.slice(open + 1).findIndex((line) => CLOSING.test(line));
  if (length < 0) return malformed("the block is not closed with ```");
  let value: unknown;
  try {
    value = JSON.parse(lines.slice(open + 1, open + 1 + length).join("\n"));
  } catch {
    return malformed("the block does not hold valid JSON");
  }
  const { reason, options } = (typeof value === "object" && value !== null ? value : {}) as { reason?: unknown; options?: unknown };
  if (!nonBlank(reason)) return malformed('"reason" must be a non-blank string');
  if (!Array.isArray(options) || options.length === 0 || !options.every(nonBlank)) return malformed('"options" must be a non-empty list of non-blank strings');
  return { kind: "asked", reason: tidy(reason, MAX_REASON), options: options.slice(0, MAX_OPTIONS).map((option) => tidy(option, MAX_OPTION)) };
}
