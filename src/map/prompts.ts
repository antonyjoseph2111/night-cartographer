import { MAX_CLAIMS, type Claim } from "./claims.js";

const READ_ONLY = "Read only: do not create, edit or delete any file, and do not run commands that write.";

/** `knownKeys` are `subject | property` pairs already claimed elsewhere, without their values. */
export function mapperPrompt(kind: "doc" | "module", path: string, knownKeys: readonly string[] = []): string {
  return [
    `Map this ${kind === "doc" ? "documentation file" : "code module"}: \`${path}\`.`,
    READ_ONLY,
    "",
    kind === "doc" ? "List the checkable facts it states about the code." : "List the facts a newcomer must know: units, nullability, error contracts, ordering, defaults, ports.",
    "What the module relies on from another symbol is `expects.<property>` on that symbol.",
    "",
    "Each claim has subject, property, value, file (relative to the repository root), line and quote.",
    `\`file\` must be \`${path}\` or inside it. \`quote\` is copied exactly from that one line.`,
    "",
    "Use these forms for paths, package scripts and versions:",
    '- a path: subject = the path from the repository root, property "exists", value "true"',
    '- a package script: subject "<package name or . for the root>#<script>", property "script", value "true"',
    '- a version: subject "<package name or .>#<node, yarn or dependency name>", property "version", value = the range',
    ...(knownKeys.length === 0 ? [] : ["", "Reuse these `subject | property` keys when you describe the same thing:", ...knownKeys.map((key) => `- ${key}`)]),
    "",
    `At most ${MAX_CLAIMS} claims. Reply with only this JSON:`,
    '{"claims":[{"subject":"","property":"","value":"","file":"","line":1,"quote":""}]}',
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
    "A markdown file is not evidence for a claim a document makes.",
    "",
    JSON.stringify(bare, null, 2),
    "",
    "Reply with only this JSON:",
    '{"verdicts":[{"id":1,"verdict":"unsure","file":"","line":1,"quote":""}]}',
  ].join("\n");
}
