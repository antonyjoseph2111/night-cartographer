import { PLAIN_PROPERTIES, type CheckedClaim } from "./claims.js";

export interface Contradiction {
  readonly subject: string;
  readonly property: string;
  /** The doc's side when one side is a doc. */
  readonly a: CheckedClaim;
  readonly b: CheckedClaim;
}

/** Two verified claims about the same thing in different words: only a model can tell whether they conflict. */
export type ClaimPair = Pick<Contradiction, "a" | "b">;

const norm = (text: string): string => text.toLowerCase().replace(/\s+/g, " ").trim();

/** `expects.unit` on a symbol is compared with its `unit`. */
export const claimKey = (claim: Pick<CheckedClaim, "subject" | "property">): string => `${norm(claim.subject)}|${norm(claim.property).replace(/^expects\./, "")}`;

/** One claim as stated on one line: the same side in a later map has the same key. */
export const sideKey = (claim: CheckedClaim): string => `${claimKey(claim)}|${claim.file}:${claim.line}=${norm(claim.value)}`;

export const pairKey = ({ a, b }: ClaimPair): string => [sideKey(a), sideKey(b)].sort((x, y) => x.localeCompare(y)).join("\n");

/**
 * The two claims as a pair worth comparing, the doc first; undefined when they are about different
 * things, say the same words, are two docs or come from one code file.
 */
function paired(first: CheckedClaim, second: CheckedClaim): ClaimPair | undefined {
  const [a, b] = second.source === "doc" ? [second, first] : [first, second];
  if (claimKey(a) !== claimKey(b) || norm(a.value) === norm(b.value) || b.source === "doc") return undefined;
  if (a.source !== "doc" && a.file === b.file) return undefined;
  return { a, b };
}

/**
 * Docs refuted with a valid citation, each against the verified code that says otherwise (what plain
 * code read, when it did). A refuted code claim is the Mapper's mistake, not a disagreement.
 */
export function crossCheck(claims: readonly CheckedClaim[]): Contradiction[] {
  const code = claims.filter((c) => c.source !== "doc" && c.status === "verified");
  const found = new Map<string, Contradiction>();
  for (const doc of claims.filter((c) => c.source === "doc" && c.cited && c.refuted)) {
    const others = code.filter((other) => paired(doc, other) !== undefined);
    const b = others.find((other) => other.source === "code") ?? others[0];
    if (b !== undefined) found.set(sideKey(doc), { subject: doc.subject, property: doc.property, a: doc, b });
  }
  return [...found.values()];
}

/**
 * Pairs of verified claims in different words, with at least one side among `mine`. Paths, scripts and
 * versions are left out: plain code already held both against the files.
 */
export function conflictPairs(mine: readonly CheckedClaim[], others: readonly CheckedClaim[]): ClaimPair[] {
  const usable = (c: CheckedClaim): boolean => c.status === "verified" && !PLAIN_PROPERTIES.includes(c.property);
  const all = [...mine, ...others].filter(usable);
  const found = new Map<string, ClaimPair>();
  for (const first of mine.filter(usable)) {
    for (const second of all) {
      const pair = paired(first, second);
      if (pair !== undefined && !found.has(pairKey(pair))) found.set(pairKey(pair), pair);
    }
  }
  return [...found.values()];
}
