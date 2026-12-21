import type { JsonValue } from "@future-agi/omega-core";
import type { RunLogLine } from "../gatekeeper/run-log.js";
import { selectNight } from "../report/facts.js";
import type { CheckedClaim } from "./claims.js";
import { claimKey, crossCheck, type Contradiction } from "./crosscheck.js";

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

/** `subject | property` claimed by the repo's other targets. */
export function knownKeys(records: readonly ClaimRecord[], repo: string, target: string, max = 100): string[] {
  const claims = current(records).filter((r) => r.repo === repo && r.target !== target).flatMap((r) => r.claims);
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

export interface ClaimFacts {
  readonly checked: number;
  readonly verified: number;
  readonly unverified: readonly CheckedClaim[];
  readonly contradictions: readonly RepoContradiction[];
  readonly wrong: readonly WrongClaim[];
  /** Verified claims of the newest maps, for onboarding.md. */
  readonly onboarding: readonly (CheckedClaim & { readonly repo: string })[];
}

export const NO_CLAIMS: ClaimFacts = { checked: 0, verified: 0, unverified: [], contradictions: [], wrong: [], onboarding: [] };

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

  return {
    checked: claims.length,
    verified: claims.filter((c) => c.status === "verified").length,
    unverified: claims.filter((c) => c.status !== "verified"),
    contradictions: repos.flatMap((repo) => crossCheck(latest.filter((r) => r.repo === repo).flatMap((r) => r.claims)).map((c) => ({ ...c, repo }))),
    wrong,
    onboarding: latest.flatMap((r) => r.claims.filter((c) => c.status === "verified").map((c) => ({ ...c, repo: r.repo }))),
  };
}

const flat = (text: string, max = 120): string => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

const cite = (claim: CheckedClaim): string => `\`${claim.file}:${claim.line}\``;

export const contradictionText = ({ subject, property, a, b }: Contradiction): string =>
  `**${flat(subject)} · ${flat(property)}**: ${cite(a)} says ${flat(a.value)} ("${flat(a.quote)}"), but ${cite(b)} says ${flat(b.value)} ("${flat(b.quote)}"). I open no PR for this.`;

export const wrongClaimText = ({ was, now }: WrongClaim): string =>
  `I had verified ${flat(was.subject)} · ${flat(was.property)} = ${flat(was.value)} (${cite(was)}); ${now.refuted ? flat(now.reason) : `it is now ${flat(now.value)}`}.`;

/** onboarding.md: verified claims only, each with its file:line. */
export function onboardingMarkdown(facts: ClaimFacts): string {
  const out = ["# Onboarding", "", "Verified claims only. Each one cites the line it comes from."];
  for (const repo of [...new Set(facts.onboarding.map((c) => c.repo))]) {
    const claims = facts.onboarding.filter((c) => c.repo === repo);
    for (const file of [...new Set(claims.map((c) => c.file))]) {
      out.push("", `## ${repo}: ${file}`, "");
      for (const c of claims.filter((x) => x.file === file)) out.push(`- ${flat(c.subject)} · ${flat(c.property)}: ${flat(c.value)} (${cite(c)})`);
    }
  }
  if (facts.onboarding.length === 0) out.push("", "Nothing verified yet.");
  return `${out.join("\n")}\n`;
}
