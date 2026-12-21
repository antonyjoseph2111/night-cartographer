import type { JsonValue } from "@future-agi/omega-core";
import type { RunLogLine } from "../gatekeeper/run-log.js";
import { selectNight } from "../report/facts.js";
import { dropLinkTargets, trimLeadingSlashes, trimTrailingSlashes } from "../sonar/strings.js";
import type { CheckedClaim } from "./claims.js";
import { claimKey, crossCheck, pairKey, sideKey, type Contradiction } from "./crosscheck.js";

/** The claims one finished map job left in the run log. */
export interface ClaimRecord {
  readonly repo: string;
  readonly target: string;
  readonly claims: readonly CheckedClaim[];
}

const isClaim = (value: unknown): value is CheckedClaim => {
  const claim = value as Partial<Record<keyof CheckedClaim, unknown>> | null;
  return (
    typeof claim === "object" &&
    claim !== null &&
    (["subject", "property", "value", "file", "quote", "source", "status", "reason"] as const).every((key) => typeof claim[key] === "string") &&
    typeof claim.line === "number"
  );
};

export function claimRecords(lines: readonly RunLogLine[]): ClaimRecord[] {
  return lines.flatMap((line) => {
    if (line.kind !== "step" || line.step !== "verify") return [];
    const { repo, target, claims } = line.data ?? {};
    if (typeof repo !== "string" || typeof target !== "string" || !Array.isArray(claims)) return [];
    return [{ repo, target, claims: (claims as JsonValue[]).filter((c): c is JsonValue & object => isClaim(c)) as unknown as CheckedClaim[] }];
  });
}

/** The newest map of every doc and module: what is known now. */
function current(records: readonly ClaimRecord[]): ClaimRecord[] {
  return [...new Map(records.map((r) => [`${r.repo}\n${r.target}`, r])).values()];
}

/** What the newest maps of the repo's other targets claim. */
export function otherClaims(records: readonly ClaimRecord[], repo: string, target: string): CheckedClaim[] {
  return current(records).filter((r) => r.repo === repo && r.target !== target).flatMap((r) => r.claims);
}

/** `subject | property` claimed by the repo's other targets. */
export function knownKeys(records: readonly ClaimRecord[], repo: string, target: string, max = 100): string[] {
  const claims = otherClaims(records, repo, target);
  return [...new Set(claims.map((c) => `${c.subject} | ${c.property}`))].slice(0, max);
}

export interface WrongClaim {
  readonly repo: string;
  readonly was: CheckedClaim;
  readonly now: CheckedClaim;
}

export interface RepoContradiction extends Contradiction {
  readonly repo: string;
}

export type RepoClaim = CheckedClaim & { readonly repo: string };

export interface ClaimFacts {
  readonly checked: number;
  readonly verified: number;
  readonly unverified: readonly CheckedClaim[];
  readonly contradictions: readonly RepoContradiction[];
  /** Every doc claim of the newest maps that was refuted. */
  readonly refutedDocs: readonly RepoClaim[];
  readonly wrong: readonly WrongClaim[];
  /** Verified claims of the newest maps, for onboarding.md. */
  readonly onboarding: readonly RepoClaim[];
}

export const NO_CLAIMS: ClaimFacts = { checked: 0, verified: 0, unverified: [], contradictions: [], refutedDocs: [], wrong: [], onboarding: [] };

/** Verified pairs the newest answer calls a conflict, while both sides still stand. */
function conflicts(lines: readonly RunLogLine[], latest: readonly ClaimRecord[]): RepoContradiction[] {
  const answers = new Map<string, { repo: string; a: CheckedClaim; b: CheckedClaim; conflict: boolean }>();
  for (const line of lines) {
    if (line.kind !== "step" || line.step !== "cross-check") continue;
    const { repo, pairs } = line.data ?? {};
    if (typeof repo !== "string" || !Array.isArray(pairs)) continue;
    for (const entry of pairs) {
      const { a, b, conflict } = (entry ?? {}) as { a?: unknown; b?: unknown; conflict?: unknown };
      if (isClaim(a) && isClaim(b)) answers.set(`${repo}\n${pairKey({ a, b })}`, { repo, a, b, conflict: conflict === true });
    }
  }
  const standing = new Map(latest.flatMap((r) => r.claims.filter((c) => c.status === "verified").map((c) => [`${r.repo}\n${sideKey(c)}`, c] as const)));
  return [...answers.values()].flatMap(({ repo, a, b, conflict }) => {
    const first = standing.get(`${repo}\n${sideKey(a)}`);
    const second = standing.get(`${repo}\n${sideKey(b)}`);
    return conflict && first !== undefined && second !== undefined ? [{ repo, subject: first.subject, property: first.property, a: first, b: second }] : [];
  });
}

export function claimFacts(all: readonly RunLogLine[], night?: string): ClaimFacts {
  const records = claimRecords(all);
  const tonight = claimRecords(selectNight(all, night).lines);
  const claims = tonight.flatMap((r) => r.claims).filter((c) => c.source !== "code");
  const latest = current(records);
  const repos = [...new Set(latest.map((r) => r.repo))];

  // An earlier verified claim is wrong when a later check refutes it or verifies another value.
  const believed = new Map<string, CheckedClaim>();
  const wrong: WrongClaim[] = [];
  const earlier = records.length - tonight.length;
  for (const [index, record] of records.entries()) {
    for (const claim of record.claims.filter((c) => c.source !== "code")) {
      const key = `${record.repo}\n${record.target}\n${claimKey(claim)}`;
      const was = believed.get(key);
      const changed = was !== undefined && (claim.refuted || (claim.status === "verified" && claim.value !== was.value));
      if (changed && index >= earlier) wrong.push({ repo: record.repo, was, now: claim });
      if (claim.status === "verified") believed.set(key, claim);
      else if (claim.refuted) believed.delete(key);
    }
  }

  const known = latest.flatMap((r) => r.claims.map((c) => ({ ...c, repo: r.repo })));
  const refuted = known.filter((c) => c.source === "doc" && c.refuted);
  return {
    checked: claims.length,
    verified: claims.filter((c) => c.status === "verified").length,
    unverified: claims.filter((c) => c.status !== "verified"),
    contradictions: [
      ...repos.flatMap((repo) => crossCheck(known.filter((c) => c.repo === repo)).map((c) => ({ ...c, repo }))),
      ...conflicts(all, latest),
    ],
    refutedDocs: [...new Map(refuted.map((c) => [`${c.repo}\n${sideKey(c)}`, c])).values()],
    wrong,
    onboarding: known.filter((c) => c.status === "verified"),
  };
}

const flat = (text: string, max = 120): string => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

const cite = (claim: CheckedClaim): string => `\`${claim.file}:${claim.line}\``;

/** A quote cut to what is needed: no link addresses, and at most `max` characters around `value`. */
export function excerpt(quote: string, value: string, max = 60): string {
  const line = dropLinkTargets(quote).replace(/\s+/g, " ").trim();
  if (line.length <= max) return line;
  const at = Math.max(0, line.toLowerCase().indexOf(value.toLowerCase()));
  const from = Math.max(0, Math.min(at - Math.floor(Math.max(0, max - value.length) / 2), line.length - max));
  return `${from > 0 ? "…" : ""}${line.slice(from, from + max).trim()}${from + max < line.length ? "…" : ""}`;
}

/** `name` of a `<package>#<name>` subject. */
const nameIn = (subject: string): string => flat(subject.slice(subject.lastIndexOf("#") + 1));

const RUNTIMES: Readonly<Record<string, string>> = { node: "Node", yarn: "Yarn", package: "version" };
const versionOf = (claim: CheckedClaim): string => `${RUNTIMES[nameIn(claim.subject)] ?? nameIn(claim.subject)} ${flat(claim.value)}`;

/** "says cart.total unit is", or "expects cart.total unit to be" for what a module relies on. */
const says = ({ subject, property }: CheckedClaim): string =>
  property.startsWith("expects.") ? `expects ${flat(subject)} ${flat(property.slice("expects.".length))} to be` : `says ${flat(subject)} ${flat(property)} is`;

const quoted = (quote: string | undefined, value: string): string => (quote === undefined ? "" : `"${excerpt(quote, value)}"`);

const NO_PR = "I open no PR for this.";

export function contradictionText({ a, b }: Contradiction): string {
  if (a.property === "version" && b.source === "code") {
    const verb = nameIn(a.subject) === "package" ? "says" : "needs";
    return `${cite(a)} says ${versionOf(a)}, but ${cite(b)} ${verb} ${flat(b.value)}. ${NO_PR}`;
  }
  const other = b.property.startsWith("expects.") ? "expects" : "says";
  return `${cite(a)} ${says(a)} ${flat(a.value)} (${quoted(a.quote, a.value)}), but ${cite(b)} ${other} ${flat(b.value)} (${quoted(b.quote, b.value)}). ${NO_PR}`;
}

/** What is wrong with a refuted doc claim that has no verified claim to set against it. */
function whatIsWrong(claim: CheckedClaim): string {
  const { subject, property, value, evidence } = claim;
  const at = cite(claim);
  if (property === "exists") {
    const path = `\`${flat(trimLeadingSlashes(trimTrailingSlashes(subject)))}\``;
    if (value === "false") return `${at} says ${path} does not exist, but it does.`;
    return `${at} points to ${path}, which does not exist${evidence === undefined ? "" : `; there is \`${evidence}\` instead`}.`;
  }
  if (property === "script") {
    const where = `\`${evidence ?? "package.json"}\``;
    const script = `\`${nameIn(subject)}\``;
    return value === "false" ? `${at} says there is no script ${script}, but ${where} has it.` : `${at} names the script ${script}, but ${where} has no such script.`;
  }
  const said = `${at} ${says(claim)} ${flat(value)} (${quoted(claim.quote, value)})`;
  if (property === "version" || evidence === undefined) return `${said}, but ${flat(claim.reason)}.`;
  const shown = claim.evidenceQuote === undefined ? "" : `: ${quoted(claim.evidenceQuote, value)}`;
  return `${said}, but \`${evidence}\` shows otherwise${shown}.`;
}

/** What is left for a human about the claims: every refuted doc claim once, then the other conflicts. */
export function claimDecisions({ contradictions, refutedDocs }: ClaimFacts): string[] {
  const refuted = contradictions.filter((c) => c.a.refuted);
  const paired = new Set(refuted.map((c) => `${c.repo}\n${sideKey(c.a)}`));
  return [
    ...refuted.map(contradictionText),
    ...refutedDocs.filter((c) => !paired.has(`${c.repo}\n${sideKey(c)}`)).map((c) => `${whatIsWrong(c)} ${NO_PR}`),
    ...contradictions.filter((c) => !c.a.refuted).map(contradictionText),
  ];
}

/** A claim in words: "src/a.ts exists", never "exists = true". */
export function factText({ subject, property, value }: CheckedClaim): string {
  if (property === "exists") return `${flat(subject)} ${value === "false" ? "is absent" : "exists"}`;
  if (property === "script") return `${flat(subject)} ${value === "false" ? "is not a script" : "is a script"}`;
  return `${flat(subject)} · ${flat(property)} = ${flat(value)}`;
}

export const wrongClaimText = ({ was, now }: WrongClaim): string =>
  `I had verified ${factText(was)} (${cite(was)}); ${now.refuted ? flat(now.reason) : `it is now ${flat(now.value)}`}.`;

const PLAIN_GROUPS = ["exists", "absent", "scripts", "no script"] as const;

function plainEntry({ subject, property, value, line }: CheckedClaim): { group: (typeof PLAIN_GROUPS)[number]; text: string } {
  const no = value === "false";
  if (property === "exists") return { group: no ? "absent" : "exists", text: `\`${flat(subject)}\` (:${line})` };
  const root = subject.lastIndexOf("#");
  const where = root < 1 || subject.slice(0, root) === "." ? "" : ` in ${flat(subject.slice(0, root))}`;
  return { group: no ? "no script" : "scripts", text: `\`${nameIn(subject)}\`${where} (:${line})` };
}

/** A section's plain `exists` and `script` claims as one bullet. */
function plainLine(claims: readonly CheckedClaim[]): string[] {
  const entries = claims.map(plainEntry);
  const groups = PLAIN_GROUPS.flatMap((group) => {
    const texts = entries.filter((e) => e.group === group).map((e) => e.text);
    return texts.length === 0 ? [] : [`${group}: ${texts.join(", ")}`];
  });
  return groups.length === 0 ? [] : [`- ${groups.join("; ")}`];
}

const isPlainPath = (claim: CheckedClaim): boolean => claim.property === "exists" || claim.property === "script";

/** onboarding.md: verified claims only, each with the line it comes from. */
export function onboardingMarkdown(facts: ClaimFacts): string {
  const out = ["# Onboarding", "", "Verified claims only. Each one cites the line it comes from."];
  for (const repo of [...new Set(facts.onboarding.map((c) => c.repo))]) {
    const claims = facts.onboarding.filter((c) => c.repo === repo);
    for (const file of [...new Set(claims.map((c) => c.file))]) {
      out.push("", `## ${repo}: ${file}`, "");
      const section = claims.filter((x) => x.file === file);
      for (const c of section.filter((x) => !isPlainPath(x))) out.push(`- ${flat(c.subject)} · ${flat(c.property)}: ${flat(c.value)} (${cite(c)})`);
      out.push(...plainLine(section.filter(isPlainPath)));
    }
  }
  if (facts.onboarding.length === 0) out.push("", "Nothing verified yet.");
  return `${out.join("\n")}\n`;
}
