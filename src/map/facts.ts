import type { JsonValue } from "@future-agi/omega-core";
import type { RunLogLine } from "../gatekeeper/run-log.js";
import { selectNight } from "../report/facts.js";
import { dropLinkTargets, trimLeadingSlashes, trimTrailingSlashes } from "../sonar/strings.js";
import type { CheckedClaim } from "./claims.js";
import { claimKey, crossCheck, pairKey, sideKey, type Contradiction } from "./crosscheck.js";
import type { BrokenLink } from "./links.js";
import { opposite, precedenceClashes, statedPrecedence } from "./precedence.js";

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
export type RepoLink = BrokenLink & { readonly repo: string };

export interface ClaimFacts {
  readonly checked: number;
  readonly verified: number;
  readonly unverified: readonly CheckedClaim[];
  readonly contradictions: readonly RepoContradiction[];
  /** Every doc claim of the newest maps that was refuted. */
  readonly refutedDocs: readonly RepoClaim[];
  /** The dead links of the newest check of every doc. */
  readonly brokenLinks: readonly RepoLink[];
  readonly wrong: readonly WrongClaim[];
  /** Verified claims of the newest maps, for onboarding.md. */
  readonly onboarding: readonly RepoClaim[];
}

export const NO_CLAIMS: ClaimFacts = { checked: 0, verified: 0, unverified: [], contradictions: [], refutedDocs: [], brokenLinks: [], wrong: [], onboarding: [] };

const isLink = (value: unknown): value is BrokenLink => {
  const link = value as Partial<Record<keyof BrokenLink, unknown>> | null;
  return typeof link === "object" && link !== null && typeof link.file === "string" && typeof link.path === "string" && typeof link.line === "number";
};

/** A later check of a doc replaces the earlier one, so a mended link goes away. */
function newestLinks(lines: readonly RunLogLine[]): RepoLink[] {
  const byDoc = new Map<string, RepoLink[]>();
  for (const line of lines) {
    if (line.kind !== "step" || line.step !== "links") continue;
    const { repo, target, links } = line.data ?? {};
    if (typeof repo !== "string" || typeof target !== "string" || !Array.isArray(links)) continue;
    byDoc.set(`${repo}\n${target}`, (links as unknown[]).filter(isLink).map((link) => ({ ...link, repo })));
  }
  return [...byDoc.values()].flat();
}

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
  const ofRepo = (repo: string) => known.filter((c) => c.repo === repo);
  const clashes = repos.flatMap((repo) => precedenceClashes(ofRepo(repo)).map((clash) => ({ ...clash, repo })));
  const contested = new Set(clashes.flatMap(({ repo, contested: claims }) => claims.map((c) => `${repo}\n${sideKey(c)}`)));
  const clashed = new Set(clashes.map((c) => `${c.repo}\n${pairKey(c)}`));
  return {
    checked: claims.length,
    verified: claims.filter((c) => c.status === "verified").length,
    unverified: claims.filter((c) => c.status !== "verified"),
    contradictions: [
      ...repos.flatMap((repo) => crossCheck(ofRepo(repo)).map((c) => ({ ...c, repo }))),
      ...clashes.map(({ repo, a, b }) => ({ repo, subject: a.subject, property: a.property, a, b })),
      ...conflicts(all, latest).filter((c) => !clashed.has(`${c.repo}\n${pairKey(c)}`)),
    ],
    refutedDocs: [...new Map(refuted.map((c) => [`${c.repo}\n${sideKey(c)}`, c])).values()],
    brokenLinks: newestLinks(all),
    wrong,
    onboarding: known.filter((c) => c.status === "verified" && !contested.has(`${c.repo}\n${sideKey(c)}`)),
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

/** A subject as a person says it: without the `.#` or `@scope/pkg#` it is filed under. */
function nameIn(subject: string): string {
  const at = subject.lastIndexOf("#");
  const prefix = subject.slice(0, Math.max(0, at));
  // "C# projects" is prose, not a prefix
  const filed = at > 0 && !prefix.includes(" ") && !" ".includes(subject[at + 1] ?? " ");
  return flat(filed ? subject.slice(at + 1) : subject);
}

const RUNTIMES: Readonly<Record<string, string>> = { node: "Node", yarn: "Yarn", package: "version" };
const versionOf = (claim: CheckedClaim): string => `${RUNTIMES[nameIn(claim.subject)] ?? nameIn(claim.subject)} ${flat(claim.value)}`;

/** A claim as a phrase: "port default is 5006". A precedence value is already a sentence. */
function phrase(claim: CheckedClaim): string {
  const { subject, property, value } = claim;
  if (property === "precedence") return flat(value);
  if (property === "version") return versionOf(claim);
  if (property.startsWith("expects.")) return `${nameIn(subject)} ${flat(property.slice("expects.".length))} to be ${flat(value)}`;
  return `${nameIn(subject)} ${flat(property)} is ${flat(value)}`;
}

/** A line of code or doc, as it stands. */
const shown = (quote: string, value: string, max?: number): string => `"${excerpt(quote, value, max)}"`;

/** An order of precedence sits anywhere in its sentence, so that sentence is shown nearly whole. */
const ORDER_QUOTE = 160;

const subjectOf = (claim: CheckedClaim): string => (claim.source === "doc" ? "The docs" : "The code");

/** "The docs say X (file:line)." */
function statement(claim: CheckedClaim, says: string, at = cite(claim)): string {
  const verb = claim.property.startsWith("expects.") ? "expect" : "say";
  return `${subjectOf(claim)} ${verb}${claim.source === "doc" ? "" : "s"} ${says} (${at}).`;
}

export function contradictionText({ a, b }: Contradiction): string {
  // Which side is right is not settled, so neither is put as what the code does
  if (opposite(statedPrecedence(a), statedPrecedence(b))) {
    const second = b.source === "doc" ? `The docs also say ${shown(b.quote, b.value, ORDER_QUOTE)}` : `My reading of the code is "${flat(b.value)}"`;
    return `${statement(a, shown(a.quote, a.value, ORDER_QUOTE))} ${second} (${cite(b)}). These are opposite orders of precedence, so one is wrong.`;
  }
  if (b.source === "code" && a.property === "version") {
    const verb = nameIn(a.subject) === "package" ? "says" : "needs";
    return `${statement(a, versionOf(a))} The code ${verb} ${flat(b.value)} (${cite(b)}).`;
  }
  return `${statement(a, phrase(a))} ${a.source === "doc" ? "The code" : "Elsewhere the code"} does ${shown(b.quote, b.value)} (${cite(b)}).`;
}

/** What is wrong with a refuted doc claim that has no verified claim to set against it. */
function whatIsWrong(claim: CheckedClaim): string {
  const { subject, property, value, evidence } = claim;
  const where = `\`${evidence ?? "package.json"}\``;
  if (property === "exists") {
    const path = `\`${flat(trimLeadingSlashes(trimTrailingSlashes(subject)))}\``;
    if (value === "false") return `${statement(claim, `${path} does not exist`)} The code has it.`;
    const instead = evidence === undefined ? "" : `; it has \`${evidence}\` instead`;
    return `${statement(claim, `${path} exists`)} The code has no such file${instead}.`;
  }
  if (property === "script") {
    const script = `\`${nameIn(subject)}\``;
    if (value === "false") return `${statement(claim, `there is no script ${script}`)} The code has it (${where}).`;
    return `${statement(claim, `there is a script ${script}`)} The code has no such script (${where}).`;
  }
  const said = statement(claim, phrase(claim));
  if (property === "version" || evidence === undefined) return `${said} The code disagrees: ${flat(claim.reason)}.`;
  return claim.evidenceQuote === undefined ? `${said} The code does otherwise (${where}).` : `${said} The code does ${shown(claim.evidenceQuote, value)} (${where}).`;
}

const linkText = ({ file, line, path, found }: BrokenLink): string =>
  `The docs link to \`${path}\` (\`${file}:${line}\`). The code has no such file${found === undefined ? "" : `; it has \`${found}\` instead`}.`;

/** What is left for a human about the claims: every refuted doc claim once, dead links, then other conflicts. */
export function claimDecisions({ contradictions, refutedDocs, brokenLinks }: ClaimFacts): string[] {
  const refuted = contradictions.filter((c) => c.a.refuted);
  const paired = new Set(refuted.map((c) => `${c.repo}\n${sideKey(c.a)}`));
  return [
    ...refuted.map(contradictionText),
    ...refutedDocs.filter((c) => !paired.has(`${c.repo}\n${sideKey(c)}`)).map(whatIsWrong),
    ...brokenLinks.map(linkText),
    ...contradictions.filter((c) => !c.a.refuted).map(contradictionText),
  ];
}

/** A claim in words: "src/a.ts exists", never "exists = true". */
export function factText({ subject, property, value }: CheckedClaim): string {
  const name = nameIn(subject);
  if (property === "exists") return `${name} ${value === "false" ? "is absent" : "exists"}`;
  if (property === "script") return `${name} ${value === "false" ? "is not a script" : "is a script"}`;
  return `${name} · ${flat(property)} = ${flat(value)}`;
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

/** onboarding.md: the claims that passed their check, each with the line it comes from. */
export function onboardingMarkdown(facts: ClaimFacts): string {
  const out = ["# Onboarding", "", "Checked claims only: they were checked by an AI and by plain code, not by a person. Each one cites the line it comes from."];
  for (const repo of [...new Set(facts.onboarding.map((c) => c.repo))]) {
    const claims = facts.onboarding.filter((c) => c.repo === repo);
    for (const file of [...new Set(claims.map((c) => c.file))]) {
      out.push("", `## ${repo}: ${file}`, "");
      const section = claims.filter((x) => x.file === file);
      for (const c of section.filter((x) => !isPlainPath(x))) out.push(`- ${nameIn(c.subject)} · ${flat(c.property)}: ${flat(c.value)} (${cite(c)})`);
      out.push(...plainLine(section.filter(isPlainPath)));
    }
  }
  if (facts.onboarding.length === 0) out.push("", "No checked claims yet.");
  return `${out.join("\n")}\n`;
}
