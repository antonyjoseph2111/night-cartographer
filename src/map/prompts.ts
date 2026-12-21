import { MAX_CLAIMS, MAX_PATH_CLAIMS, type Claim } from "./claims.js";
import type { ClaimPair } from "./crosscheck.js";

const READ_ONLY = "Read only: do not create, edit or delete any file, and do not run commands that write.";

/** `knownKeys` are `subject | property` pairs already claimed elsewhere, without their values. */
export function mapperPrompt(kind: "doc" | "module", path: string, knownKeys: readonly string[] = []): string {
  return [
    `Map this ${kind === "doc" ? "documentation file" : "code module"}: \`${path}\`.`,
    READ_ONLY,
    "",
    kind === "doc" ? "List the checkable facts it states about the code." : "List the facts a newcomer must know: units, nullability, error contracts, ordering, defaults, ports.",
    "Behaviour, defaults, commands, versions and rules come first: what the code does or what a contributor must do.",
    `That a path exists is the least useful fact: at most ${MAX_PATH_CLAIMS} path claims, and first those the file tells the reader to open.`,
    "Plain code checks the links, so make no path claim for a link.",
    "What the module relies on from another symbol is `expects.<property>` on that symbol.",
    "",
    "Each claim has subject, property, value, file (relative to the repository root), line and quote.",
    `\`file\` must be \`${path}\` or inside it. \`quote\` is copied exactly from that one line.`,
    "",
    "Use these forms for paths, package scripts and versions:",
    '- a path: subject = the path from the repository root, property "exists", value "true"',
    '- a package script: subject "<package name or . for the root>#<script>", property "script", value "true"',
    '- a version: subject "<package name or .>#<node, yarn or dependency name>", property "version", value = the range',
    '- which of two sources of a setting wins: property "precedence", value "<the source that wins> overrides <the source that loses>"',
    ...(knownKeys.length === 0 ? [] : ["", "Reuse these `subject | property` keys when you describe the same thing:", ...knownKeys.map((key) => `- ${key}`)]),
    "",
    `At most ${MAX_CLAIMS} claims. Reply with only this JSON:`,
    '{"claims":[{"subject":"","property":"","value":"","file":"","line":1,"quote":""}]}',
  ].join("\n");
}

/** Asks which pairs of verified claims really conflict, as one batch. */
export function conflictPrompt(pairs: readonly ClaimPair[]): string {
  const side = ({ value, file, line, quote }: Claim) => ({ value, file, line, quote });
  return [
    "Each pair below is two claims about the same thing, in different words. Each was checked against the code on its own and held.",
    "Read the code and decide whether the two really conflict.",
    READ_ONLY,
    "",
    "For each id answer:",
    "`same`: both can be true: the same thing in other words, one with more detail, or each about another case.",
    "`conflict`: they cannot both be true.",
    "`unsure`: you cannot tell.",
    "`conflict` needs a citation for side `a` and one for side `b`: file, line and the exact quote on that line.",
    "",
    JSON.stringify(pairs.map(({ a, b }, i) => ({ id: i + 1, subject: a.subject, property: a.property, a: side(a), b: side(b) })), null, 2),
    "",
    "Reply with only this JSON:",
    '{"pairs":[{"id":1,"answer":"unsure","a":{"file":"","line":1,"quote":""},"b":{"file":"","line":1,"quote":""}}]}',
  ].join("\n");
}

/** Carries each claim's six fields and nothing else from the Mapper. */
export function verifierPrompt(claims: readonly Claim[]): string {
  const bare = claims.map(({ subject, property, value, file, line, quote }, i) => ({ id: i + 1, subject, property, value, file, line, quote }));
  return [
    "Try to disprove each claim below by reading the code in this repository.",
    READ_ONLY,
    "",
    "For each id answer `confirmed` (you tried and the code bears it out), `disproved` or `unsure`.",
    "`confirmed` and `disproved` need the code line that shows it: file, line and the exact quote on that line.",
    "When a claim depends on how a library or another file behaves (which source of a setting wins, a default, a fallback, parsing), answer `unsure` unless you have read the code that proves it: the library's own source or that other file.",
    "A library's name, a comment, a doc or what you remember about the library is not proof.",
    "A markdown file is not evidence for a claim a document makes.",
    "",
    JSON.stringify(bare, null, 2),
    "",
    "Reply with only this JSON:",
    '{"verdicts":[{"id":1,"verdict":"unsure","file":"","line":1,"quote":""}]}',
  ].join("\n");
}
