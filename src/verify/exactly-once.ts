import type { EffectLine } from "../jobs/echo-steps.js";

export interface RunCheckInput {
  readonly effects: readonly EffectLine[];
  readonly jobId: string;
  readonly stepIds: readonly string[];
  /** The job's queue state, or undefined when the queue has no such job. */
  readonly jobState: string | undefined;
}

export interface RunCheckResult {
  readonly ok: boolean;
  readonly counts: ReadonlyMap<string, number>;
  readonly problems: readonly string[];
}

/** How many effect lines each step of one job wrote, including steps it should not have. */
export function effectCounts(effects: readonly EffectLine[], jobId: string, stepIds: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>(stepIds.map((stepId) => [stepId, 0]));
  for (const effect of effects) {
    if (effect.jobId === jobId) counts.set(effect.stepId, (counts.get(effect.stepId) ?? 0) + 1);
  }
  return counts;
}

/** Checks that every step's side effect happened exactly once and the job finished. */
export function checkRun(input: RunCheckInput): RunCheckResult {
  const counts = effectCounts(input.effects, input.jobId, input.stepIds);
  const problems: string[] = [];
  for (const [stepId, count] of counts) {
    if (!input.stepIds.includes(stepId)) problems.push(`${stepId}: unexpected step`);
    else if (count !== 1) problems.push(`${stepId}: side effect happened ${count} times, expected 1`);
  }
  if (input.jobState !== "done") problems.push(`job ${input.jobId} is ${input.jobState ?? "missing"}, expected done`);
  return { ok: problems.length === 0, counts, problems };
}

export function formatReport(result: RunCheckResult): string {
  const lines = [...result.counts].map(([stepId, count]) => `  ${stepId}: ${count}`);
  return ["effects per step:", ...lines, ...result.problems.map((p) => `  problem: ${p}`), result.ok ? "PASS" : "FAIL"].join("\n");
}
