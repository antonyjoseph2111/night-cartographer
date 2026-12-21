import type { CheckedClaim } from "./claims.js";

/** "The winner overrides the loser", between two of the usual sources of a setting. */
export interface Precedence {
  readonly winner: string;
  readonly loser: string;
}

const SOURCES: readonly { readonly name: string; readonly words: readonly string[] }[] = [
  { name: "the config file", words: [" config.json", " config file", " configuration file"] },
  { name: "environment variables", words: [" environment variable", " environmental variable", " env var", " env "] },
  { name: "the defaults", words: [" default"] },
  { name: "command-line options", words: [" command line", " command-line", " cli flag", " cli option", " cli argument"] },
];

/** The one source a side of a statement names; undefined when it names none or several. */
function sourceIn(side: string): string | undefined {
  const text = ` ${side} `;
  const named = SOURCES.filter((source) => source.words.some((word) => text.includes(word))).map((source) => source.name);
  // `X_FILE` variables are a source of their own, above or below the plain ones
  const found = text.includes("_file") ? [...named.filter((name) => name !== "environment variables"), "_FILE variables"] : named;
  return found.length === 1 ? found[0] : undefined;
}

const LOSES = ["is overridden by", "are overridden by", "be overridden by", "gets overridden by", "get overridden by"];
const WINS = [
  "overrides",
  "override",
  "takes precedence over",
  "take precedence over",
  "takes priority over",
  "take priority over",
  "has precedence over",
  "have precedence over",
  "wins over",
  "win over",
  "beats",
  ">",
];

const PHRASES = [...LOSES.map((phrase) => ({ phrase, reversed: true })), ...WINS.map((phrase) => ({ phrase, reversed: false }))];

const negated = (before: string): boolean => before.split(" ").slice(-2).some((word) => word === "not" || word === "never" || word === "cannot" || word.endsWith("n't"));

function inSentence(sentence: string): Precedence | undefined {
  const words = sentence.toLowerCase().split(/\s+/).join(" ");
  const text = ` ${[..."`*\"()"].reduce((t, mark) => t.replaceAll(mark, ""), words)} `;
  // a rule with exceptions is not a plain order
  if (text.includes(" except ") || text.includes(" unless ")) return undefined;
  for (const { phrase, reversed } of PHRASES) {
    const at = text.indexOf(` ${phrase} `);
    if (at < 0) continue;
    const before = text.slice(0, at).trim();
    if (negated(before)) return undefined;
    const first = sourceIn(before);
    const second = sourceIn(text.slice(at + phrase.length + 2).split(",")[0] ?? "");
    if (first === undefined || second === undefined || first === second) return undefined;
    return reversed ? { winner: second, loser: first } : { winner: first, loser: second };
  }
  return undefined;
}

/** The order a text states between two sources; undefined when it states none plainly. */
export function parsePrecedence(text: string): Precedence | undefined {
  for (const sentence of text.split(/[.;!?]\s/)) {
    const found = inSentence(sentence);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** The order a claim states: in its value, else in the claim read as a sentence, else in its quote. */
export function statedPrecedence({ subject, property, value, quote }: Pick<CheckedClaim, "subject" | "property" | "value" | "quote">): Precedence | undefined {
  return parsePrecedence(value) ?? parsePrecedence(`${subject} ${property} ${value}`) ?? parsePrecedence(quote);
}

export const opposite = (a: Precedence | undefined, b: Precedence | undefined): boolean => a !== undefined && b !== undefined && a.winner === b.loser && a.loser === b.winner;

export interface PrecedenceClash {
  /** The doc's side when one side is a doc. */
  readonly a: CheckedClaim;
  readonly b: CheckedClaim;
  /** Every claim stating either order: at least one order is wrong, so none of them is a fact yet. */
  readonly contested: readonly CheckedClaim[];
}

/**
 * Claims that state opposite orders for the same two sources, one clash for each two sources. It needs
 * no verdict: whatever the Verifier said, both cannot hold.
 */
export function precedenceClashes(claims: readonly CheckedClaim[]): PrecedenceClash[] {
  const bySources = new Map<string, { claim: CheckedClaim; order: Precedence }[]>();
  for (const claim of claims) {
    const order = claim.cited && !claim.refuted ? statedPrecedence(claim) : undefined;
    if (order === undefined) continue;
    const key = [order.winner, order.loser].sort((x, y) => x.localeCompare(y)).join("|");
    bySources.set(key, [...(bySources.get(key) ?? []), { claim, order }]);
  }
  return [...bySources.values()].flatMap((group) => {
    const first = group.find((s) => s.claim.source === "doc") ?? group[0];
    const others = group.filter((s) => opposite(first?.order, s.order));
    const second = others.find((s) => s.claim.source !== "doc") ?? others[0];
    return first === undefined || second === undefined ? [] : [{ a: first.claim, b: second.claim, contested: group.map((s) => s.claim) }];
  });
}
