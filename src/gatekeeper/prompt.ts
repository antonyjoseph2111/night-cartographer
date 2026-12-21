import type { GateCondition, SonarIssue } from "../sonar/types.js";
import { guardRules } from "./change-guard.js";
import { NEEDS_HUMAN_RULES } from "./needs-human.js";

const RULES = [
  "Fix the root cause in the code. Do not suppress or hide the issue: no `NOSONAR`, no linter-disable",
  "comments, no `@SuppressWarnings`, no exclusions in sonar-project.properties or CI config, and never",
  "mark the issue as false positive, won't fix or accepted in SonarQube.",
  "Keep the change as small as the fix allows and do not touch unrelated code.",
].join("\n");

const location = (issue: Pick<SonarIssue, "path" | "component" | "line">): string =>
  `${issue.path ?? issue.component}${issue.line === undefined ? "" : `:${issue.line}`}`;

/** The first-round task for one SonarQube issue. `exclude` holds the repo's protected path globs. */
export function fixPrompt(issue: SonarIssue, testCommand: string, exclude: readonly string[] = []): string {
  return [
    "Fix this SonarQube issue in this repository.",
    "",
    `- Rule: ${issue.rule}`,
    `- Message: ${issue.message}`,
    `- File: ${location(issue)}`,
    ...(issue.impacts.length === 0 ? [] : [`- Impacts: ${issue.impacts.map((i) => `${i.softwareQuality} ${i.severity}`).join(", ")}`]),
    "",
    RULES,
    "",
    guardRules(exclude),
    "",
    NEEDS_HUMAN_RULES,
    "",
    `Keep the tests passing: \`${testCommand}\` must succeed when you are done. Add or update a test when`,
    "the fix changes behaviour. Do not commit or push; that is done for you.",
  ].join("\n");
}

/** What went wrong in the previous round, for a repair round. */
export type RepairFeedback =
  | { readonly kind: "tests"; readonly testCommand: string; readonly exitCode: number; readonly outputTail: string }
  | { readonly kind: "no_change" }
  /** The reply held a `needs-human` block that could not be read. */
  | { readonly kind: "bad_needs_human"; readonly problem: string }
  /** Refused by the change guard before any push; `base` is the commit the diff was taken against. */
  | { readonly kind: "rejected"; readonly reasons: readonly string[]; readonly base: string }
  | {
      readonly kind: "gate";
      readonly conditions: readonly GateCondition[];
      readonly newIssues: readonly Pick<SonarIssue, "rule" | "message" | "path" | "component" | "line">[];
    };

function describeFeedback(feedback: RepairFeedback): string[] {
  switch (feedback.kind) {
    case "tests":
      return [
        `The tests failed: \`${feedback.testCommand}\` exited ${feedback.exitCode}. The end of its output:`,
        "",
        "```",
        feedback.outputTail,
        "```",
      ];
    case "no_change":
      return ["Your last attempt changed no files. The issue is still there; make the fix, or end with a needs-human block."];
    case "bad_needs_human":
      return [`Your needs-human block could not be read: ${feedback.problem}. Send it again in the format below, or make the fix.`];
    case "rejected":
      return [
        "Your change was rejected and not pushed, because its full diff against the base branch breaks the rules:",
        "",
        ...feedback.reasons.map((reason) => `- ${reason}`),
        "",
        `Undo exactly these parts and keep the fix. \`git checkout ${feedback.base} -- <path>\` restores a file as it was;`,
        "delete a file you added. If the issue cannot be fixed within the rules, end with a needs-human block.",
      ];
    case "gate": {
      const failing = feedback.conditions.filter((c) => c.status === "ERROR");
      return [
        "The SonarQube quality gate failed on the pull request.",
        "",
        "Failing conditions:",
        ...(failing.length === 0 ? ["- (none reported)"] : failing.map((c) => `- ${c.metricKey}: ${c.actualValue ?? "?"} (${c.comparator ?? "?"} ${c.errorThreshold ?? "?"})`)),
        "",
        "New issues on the pull request:",
        ...(feedback.newIssues.length === 0 ? ["- (none)"] : feedback.newIssues.map((i) => `- ${i.rule} at ${location(i)}: ${i.message}`)),
      ];
    }
  }
}

/** A repair round's task, sent into the same Tirion session. */
export function repairPrompt(feedback: RepairFeedback, testCommand: string, exclude: readonly string[] = []): string {
  return [
    ...describeFeedback(feedback),
    "",
    "Repair your change so the tests pass and the quality gate passes.",
    "",
    RULES,
    "",
    guardRules(exclude),
    "",
    NEEDS_HUMAN_RULES,
    "",
    `\`${testCommand}\` must succeed when you are done. Do not commit or push; that is done for you.`,
  ].join("\n");
}
