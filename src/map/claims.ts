import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { trimLeadingSlashes, trimTrailingSlashes } from "../sonar/strings.js";

/** A claim as the Mapper states it. Nothing else the model says is kept. */
export interface Claim {
  readonly subject: string;
  readonly property: string;
  readonly value: string;
  readonly file: string;
  readonly line: number;
  readonly quote: string;
}

export interface CheckedClaim extends Claim {
  /** `code` is a fact plain code read from a package.json. */
  readonly source: "doc" | "module" | "code";
  /** The configured doc or module that was mapped. */
  readonly target: string;
  readonly status: "verified" | "unverified";
  /** The file and line exist and the quote is on it. */
  readonly cited: boolean;
  /** Something with a valid citation says the claim is wrong. */
  readonly refuted: boolean;
  readonly reason: string;
  /**
   * What shows it: the `file:line` the Verifier or plain code found, or for a missing path the file
   * that is there under another extension.
   */
  readonly evidence?: string;
  /** The line the Verifier disproved it with. */
  readonly evidenceQuote?: string;
  /** Git commit SHA of the checkout the claim was verified against. */
  readonly commit?: string;
}

export type Citation = Pick<Claim, "file" | "line" | "quote">;

/** Claims about these are decided by plain code only. */
export const PLAIN_PROPERTIES: readonly string[] = ["exists", "script", "version"];
export const MAX_CLAIMS = 30;
/** "This path exists" is the dullest fact: only so many per map. */
export const MAX_PATH_CLAIMS = 8;
const MIN_QUOTE = 3;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The JSON object in a model's reply, with or without a code fence or prose around it. */
export function extractJson(text: string | null): unknown {
  const reply = (text ?? "").trim();
  const from = reply.indexOf("{");
  const to = reply.lastIndexOf("}");
  if (from < 0 || to < from) throw new Error("the reply holds no JSON object");
  try {
    return JSON.parse(reply.slice(from, to + 1));
  } catch {
    throw new Error("the reply is not valid JSON");
  }
}

const asText = (value: unknown): string | undefined => {
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
};

function toClaim(value: unknown): Claim | undefined {
  if (!isRecord(value)) return undefined;
  const subject = asText(value["subject"]);
  const property = asText(value["property"]);
  const claimed = asText(value["value"]);
  const file = asText(value["file"]);
  const quote = asText(value["quote"]);
  const line = value["line"];
  if (!subject || !property || !claimed || !file || !quote || typeof line !== "number" || !Number.isInteger(line) || line < 1) return undefined;
  return { subject, property, value: claimed, file: file.replace(/^\.\//, ""), line, quote };
}

/** The Mapper's claims. Throws when the reply is not `{"claims": [...]}`; malformed entries are only counted. */
export function parseClaims(text: string | null): { claims: Claim[]; dropped: number } {
  const json = extractJson(text);
  const list = isRecord(json) ? json["claims"] : undefined;
  if (!Array.isArray(list)) throw new Error('the reply has no "claims" list');
  let paths = 0;
  const claims = list
    .map(toClaim)
    .filter((c): c is Claim => c !== undefined && (c.property !== "exists" || ++paths <= MAX_PATH_CLAIMS))
    .slice(0, MAX_CLAIMS);
  return { claims, dropped: list.length - claims.length };
}

/** `path` under `root`, or undefined when it (or a symlink in it) leads outside. */
export function inside(root: string, path: string): string | undefined {
  const full = resolve(root, path);
  if (!existsSync(full)) return undefined;
  const rel = relative(realpathSync(root), realpathSync(full));
  return rel === ".." || rel.startsWith(`..${sep}`) ? undefined : full;
}

const squash = (text: string): string => text.replace(/\s+/g, " ").trim();

/** Why a citation is invalid, or undefined when the file and line exist and the quote is on that line. */
export function citationProblem(root: string, { file, line, quote }: Citation): string | undefined {
  const full = inside(root, file);
  if (full === undefined || !statSync(full).isFile()) return `no such file: ${file}`;
  const text = readFileSync(full, "utf8").split("\n")[line - 1];
  if (text === undefined) return `${file} has no line ${line}`;
  const wanted = squash(quote);
  if (wanted.length < MIN_QUOTE || !squash(text).includes(wanted)) return `the quote is not on ${file}:${line}`;
  return undefined;
}

export interface PlainCheck {
  readonly verdict: "verified" | "refuted" | "unknown";
  readonly reason: string;
  /** What package.json really says, with its own citation. */
  readonly counter?: Claim;
  /** As `CheckedClaim.evidence`, for a refuted claim. */
  readonly evidence?: string;
}

const unknown = (reason: string): PlainCheck => ({ verdict: "unknown", reason });
const refuted = (reason: string, shown: Pick<PlainCheck, "counter" | "evidence"> = {}): PlainCheck => ({ verdict: "refuted", reason, ...shown });
const verified = (reason: string): PlainCheck => ({ verdict: "verified", reason });

function readPackage(dir: string): Record<string, unknown> | undefined {
  try {
    const json: unknown = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    return isRecord(json) ? json : undefined;
  } catch {
    return undefined;
  }
}

/** `workspaces`, written as a list or as `{ "packages": [...] }`. */
function workspacePatterns(top: Record<string, unknown> | undefined): string[] {
  const workspaces = top?.["workspaces"];
  const listed = isRecord(workspaces) ? workspaces["packages"] : workspaces;
  return Array.isArray(listed) ? listed.filter((p): p is string => typeof p === "string") : [];
}

/** The directory of a package given as `.`, a directory or a workspace name. */
function packageDir(root: string, name: string): string | undefined {
  if (name === ".") return root;
  const direct = inside(root, name);
  if (direct !== undefined && existsSync(join(direct, "package.json"))) return direct;
  const top = readPackage(root);
  const patterns = workspacePatterns(top);
  const dirs = patterns.flatMap((pattern) => {
    if (!pattern.endsWith("/*")) return [join(root, pattern)];
    const parent = join(root, pattern.slice(0, -2));
    return existsSync(parent) ? readdirSync(parent).map((entry) => join(parent, entry)) : [];
  });
  if (top?.["name"] === name) return root;
  return dirs.find((dir) => readPackage(dir)?.["name"] === name);
}

/** The line of `"key":` in a package.json, inside `section` when one is given. */
function packageLine(root: string, dir: string, section: string | undefined, key: string): Citation | undefined {
  const file = relative(root, join(dir, "package.json"));
  const lines = readFileSync(join(root, file), "utf8").split("\n");
  const from = section === undefined ? 0 : lines.findIndex((l) => l.includes(`"${section}"`));
  const at = lines.findIndex((l, i) => i >= from && l.includes(`"${key}":`));
  return from < 0 || at < 0 ? undefined : { file, line: at + 1, quote: (lines[at] ?? "").trim() };
}

const VERSION_SECTIONS = ["engines", "dependencies", "devDependencies", "peerDependencies"] as const;
const range = (text: string): string => text.replace(/\s+/g, "").replace(/^v/, "");

function declaredVersion(root: string, dir: string, name: string): (Citation & { value: string }) | undefined {
  const json = readPackage(dir);
  if (json === undefined) return undefined;
  const cite = (value: unknown, section: string | undefined, key: string) => {
    const found = typeof value === "string" ? packageLine(root, dir, section, key) : undefined;
    return found === undefined ? undefined : { ...found, value: value as string };
  };
  if (name === "package") return cite(json["version"], undefined, "version");
  for (const section of VERSION_SECTIONS) {
    const entries = json[section];
    if (isRecord(entries) && typeof entries[name] === "string") return cite(entries[name], section, name);
  }
  const manager = json["packageManager"];
  if (typeof manager !== "string" || !manager.startsWith(`${name}@`)) return undefined;
  const found = cite(manager, undefined, "packageManager");
  return found === undefined ? undefined : { ...found, value: manager.slice(name.length + 1) };
}

/** Files beside a missing `path` with its name and another extension. */
export function otherExtensions(root: string, path: string): string[] {
  const extension = extname(path);
  const dir = inside(root, dirname(path));
  if (extension === "" || dir === undefined || !statSync(dir).isDirectory()) return [];
  const name = basename(path, extension);
  return readdirSync(dir)
    .filter((entry) => basename(entry, extname(entry)) === name && extname(entry) !== "")
    .sort((a, b) => a.localeCompare(b))
    .map((entry) => join(dirname(path), entry));
}

function checkPath(root: string, claim: Claim): PlainCheck {
  // a leading slash in a doc's link means the repository root
  const path = trimLeadingSlashes(trimTrailingSlashes(claim.subject));
  if (path.includes("*")) return unknown("a path pattern cannot be checked");
  if (!claim.quote.includes(basename(path))) return unknown("the quote does not name the path");
  const exists = inside(root, path) !== undefined;
  if (exists === (claim.value !== "false")) return verified(`${path} ${exists ? "exists" : "is absent"}`);
  if (exists) return refuted(`${path} exists`);
  const found = otherExtensions(root, path).join(", ");
  return found === "" ? refuted(`${path} does not exist`) : refuted(`${path} does not exist (there is ${found})`, { evidence: found });
}

/** `script` and `version` claims have the subject `<package>#<name>`. */
function checkPackage(root: string, claim: Claim): PlainCheck {
  const at = claim.subject.lastIndexOf("#");
  const name = claim.subject.slice(at + 1);
  if (at < 1 || name === "") return unknown("the subject is not <package>#<name>");
  const dir = packageDir(root, claim.subject.slice(0, at));
  if (dir === undefined) return unknown(`no package ${claim.subject.slice(0, at)}`);
  if (claim.property === "script") {
    if (!claim.quote.includes(name)) return unknown("the quote does not name the script");
    const scripts = readPackage(dir)?.["scripts"];
    const exists = isRecord(scripts) && typeof scripts[name] === "string";
    const reason = `package.json ${exists ? "has" : "has no"} script ${name}`;
    if (exists === (claim.value !== "false")) return verified(reason);
    const at = packageLine(root, dir, undefined, exists ? name : "scripts");
    return refuted(reason, { evidence: at === undefined ? relative(root, join(dir, "package.json")) : `${at.file}:${at.line}` });
  }
  const digits = /\d+(?:\.\d+)*/.exec(claim.value)?.[0];
  if (digits === undefined || !claim.quote.includes(digits)) return unknown("the quote does not state the version");
  const declared = declaredVersion(root, dir, name);
  if (declared === undefined) return unknown(`package.json declares no version for ${name}`);
  if (range(declared.value) === range(claim.value)) return verified(`package.json says ${declared.value}`);
  const { value, ...citation } = declared;
  return refuted(`package.json says ${value}`, { counter: { subject: claim.subject, property: "version", value, ...citation }, evidence: `${citation.file}:${citation.line}` });
}

/** Checks a `path exists`, package script or version claim against the files. */
export function checkPlain(root: string, claim: Claim): PlainCheck {
  return claim.property === "exists" ? checkPath(root, claim) : checkPackage(root, claim);
}

export interface Verdict {
  readonly id: number;
  readonly verdict: "confirmed" | "disproved" | "unsure";
  readonly citation: Citation | undefined;
}

/** A `file`, `line` and `quote` the model gave, or undefined when one is missing. */
function toCitation(value: unknown): Citation | undefined {
  if (!isRecord(value)) return undefined;
  const file = asText(value["file"]);
  const quote = asText(value["quote"]);
  const line = value["line"];
  return file && quote && typeof line === "number" && Number.isInteger(line) && line > 0 ? { file: file.replace(/^\.\//, ""), line, quote } : undefined;
}

/** The Verifier's verdicts. Throws when the reply is not `{"verdicts": [...]}`. */
export function parseVerdicts(text: string | null): Verdict[] {
  const json = extractJson(text);
  const list = isRecord(json) ? json["verdicts"] : undefined;
  if (!Array.isArray(list)) throw new Error('the reply has no "verdicts" list');
  return list.filter(isRecord).flatMap((entry): Verdict[] => {
    const { id, verdict } = entry;
    if (typeof id !== "number" || (verdict !== "confirmed" && verdict !== "disproved" && verdict !== "unsure")) return [];
    return [{ id, verdict, citation: toCitation(entry) }];
  });
}

/** One answer of the check for conflicts between two verified claims, with a citation for each side. */
export interface ConflictAnswer {
  readonly id: number;
  readonly answer: "conflict" | "same" | "unsure";
  readonly a: Citation | undefined;
  readonly b: Citation | undefined;
}

/** Throws when the reply is not `{"pairs": [...]}`. */
export function parseConflicts(text: string | null): ConflictAnswer[] {
  const json = extractJson(text);
  const list = isRecord(json) ? json["pairs"] : undefined;
  if (!Array.isArray(list)) throw new Error('the reply has no "pairs" list');
  return list.filter(isRecord).flatMap((entry): ConflictAnswer[] => {
    const { id, answer } = entry;
    if (typeof id !== "number" || (answer !== "conflict" && answer !== "same" && answer !== "unsure")) return [];
    return [{ id, answer, a: toCitation(entry["a"]), b: toCitation(entry["b"]) }];
  });
}

/** True only for `conflict` with a citation that holds on both sides. */
export function isConflict(root: string, answer: ConflictAnswer | undefined): boolean {
  return answer?.answer === "conflict" && [answer.a, answer.b].every((citation) => citation !== undefined && citationProblem(root, citation) === undefined);
}

type Judged = Pick<CheckedClaim, "status" | "refuted" | "reason" | "evidence">;

/** What a verdict is worth: only one with a citation that holds changes anything. */
export function judge(root: string, claim: Pick<CheckedClaim, "source">, verdict: Verdict | undefined): Judged {
  const unconfirmed = (reason: string): Judged => ({ status: "unverified", refuted: false, reason });
  if (verdict === undefined) return unconfirmed("the verifier gave no verdict");
  if (verdict.verdict === "unsure") return unconfirmed("the verifier was unsure");
  const { citation } = verdict;
  if (citation === undefined) return unconfirmed("the verifier cited no file:line");
  const problem = citationProblem(root, citation);
  if (problem !== undefined) return unconfirmed(`the verifier's citation is invalid: ${problem}`);
  // A doc cannot prove a doc.
  if (claim.source === "doc" && /\.mdx?$/i.test(citation.file)) return unconfirmed("the verifier cited a doc, not code");
  const evidence = `${citation.file}:${citation.line}`;
  return verdict.verdict === "confirmed"
    ? { status: "verified", refuted: false, reason: "the verifier could not disprove it", evidence }
    : { status: "unverified", refuted: true, reason: `the verifier disproved it at ${evidence}`, evidence };
}
