import type { CheckedClaim } from "./claims.js";

export interface Contradiction {
  readonly subject: string;
  readonly property: string;
  /** The doc's side when one side is a doc. */
  readonly a: CheckedClaim;
  readonly b: CheckedClaim;
}

const norm = (text: string): string => text.toLowerCase().replace(/\s+/g, " ").trim();

/** `expects.unit` on a symbol is compared with its `unit`. */
export const claimKey = (claim: Pick<CheckedClaim, "subject" | "property">): string => `${norm(claim.subject)}|${norm(claim.property).replace(/^expects\./, "")}`;

/** A side needs a valid citation; a code side must also not have been disproved. */
const usable = (claim: CheckedClaim): boolean => claim.cited && (claim.source === "doc" || !claim.refuted);

/** Docs that disagree with code, and modules that disagree with each other. */
export function crossCheck(claims: readonly CheckedClaim[]): Contradiction[] {
  const groups = new Map<string, CheckedClaim[]>();
  for (const claim of claims.filter(usable)) groups.set(claimKey(claim), [...(groups.get(claimKey(claim)) ?? []), claim]);
  const found = new Map<string, Contradiction>();
  for (const group of groups.values()) {
    for (const [i, first] of group.entries()) {
      for (const second of group.slice(i + 1)) {
        const [a, b] = second.source === "doc" ? [second, first] : [first, second];
        if (norm(a.value) === norm(b.value) || b.source === "doc") continue;
        if (a.source !== "doc" && a.file === b.file) continue;
        found.set(`${claimKey(a)}|${a.file}:${a.line}|${b.file}:${b.line}`, { subject: a.subject, property: a.property, a, b });
      }
    }
  }
  return [...found.values()];
}
