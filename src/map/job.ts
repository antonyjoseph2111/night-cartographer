import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { JsonObject, JsonValue, WorkQueueItem } from "@future-agi/omega-core";
import { describeModel, modelFor, repoNamed, type NightshiftConfig, type RepoConfig } from "../config/nightshift.js";
import { nextNightStart, type TirionBudget } from "../gatekeeper/budget.js";
import { ensureClone, git, headSha } from "../gatekeeper/git.js";
import { readRunLog, withRunLog, type RunLogLine } from "../gatekeeper/run-log.js";
import { runLogPath, safeId } from "../gatekeeper/sonar-fix.js";
import type { Job } from "../jobs/job.js";
import { StepParked, type SagaStep, type StepContext } from "../saga/saga.js";
import { trimTrailingSlashes } from "../sonar/strings.js";
import type { TirionRunner } from "../tirion/runner.js";
import { TirionLimited, tirionStep } from "../tirion/step.js";
import { isFixJob, selectNight } from "../report/facts.js";
import { PLAIN_PROPERTIES, checkPlain, citationProblem, isConflict, judge, parseClaims, parseConflicts, parseVerdicts, type CheckedClaim, type Claim, type ConflictAnswer, type Verdict } from "./claims.js";
import { conflictPairs } from "./crosscheck.js";
import { brokenLinks, declaredSlugs, githubSlug, isAboutLink } from "./links.js";
import { conflictPrompt, mapperPrompt, verifierPrompt } from "./prompts.js";
import { claimRecords, knownKeys, otherClaims } from "./facts.js";

export const MAP_JOB_TYPE = "map";
/** How many fix jobs earn one map job, so fixes stay the priority. */
export const FIXES_PER_MAP = 2;
export const MAP_TIMEOUT_SEC = 600;

export interface MapTarget {
  readonly repo: string;
  readonly kind: "doc" | "module";
  readonly path: string;
}

/** Docs first, so modules can reuse the keys the docs claim. */
export function mapTargets(config: NightshiftConfig): MapTarget[] {
  return config.repos.flatMap((repo) => [
    ...(repo.map?.files ?? []).map((path): MapTarget => ({ repo: repo.name, kind: "doc", path })),
    ...(repo.map?.modules ?? []).map((path): MapTarget => ({ repo: repo.name, kind: "module", path })),
  ]);
}

const nightPrefix = (repo: string, night: string): string => `${MAP_JOB_TYPE}:${repo}:${night}:`;

export const mapJob = (target: MapTarget, night: string): Job => ({
  type: MAP_JOB_TYPE,
  repo: target.repo,
  step_id: `${nightPrefix(target.repo, night)}${target.kind}:${target.path}`,
  payload: { kind: target.kind, path: target.path },
  // Ahead of the queued fixes, or its turn would only come after all of them.
  priority: "critical",
});

/** Fix jobs that have run their first fix tonight. */
export function fixJobsRun(lines: readonly RunLogLine[], night: string): number {
  const ran = selectNight(lines, night).lines.flatMap((l) => (l.kind === "step" && isFixJob(l.jobId) && l.step === "fix-0" && l.outcome !== "parked" && l.outcome !== "skipped" ? [l.jobId] : []));
  return new Set(ran).size;
}

export interface MapTurn {
  readonly config: NightshiftConfig;
  readonly night: string;
  readonly items: readonly Pick<WorkQueueItem, "idempotencyKey" | "kind" | "state">[];
  readonly fixJobs: number;
  readonly hasRoom: (repo: string) => boolean;
}

/** The map job to queue now: one at a time, and at most one per `FIXES_PER_MAP` fix jobs tonight. */
export function nextMapJob({ config, night, items, fixJobs, hasRoom }: MapTurn): Job | undefined {
  const maps = items.filter((item) => item.kind === MAP_JOB_TYPE);
  if (maps.some((item) => item.state === "queued" || item.state === "leased")) return undefined;
  const tonight = maps.filter((item) => config.repos.some((repo) => item.idempotencyKey.startsWith(nightPrefix(repo.name, night))));
  if (tonight.length >= Math.floor(fixJobs / FIXES_PER_MAP)) return undefined;
  const taken = new Set(items.map((item) => item.idempotencyKey));
  return mapTargets(config)
    .filter((target) => hasRoom(target.repo))
    .map((target) => mapJob(target, night))
    .find((job) => !taken.has(job.step_id));
}

export interface MapDeps {
  readonly config: NightshiftConfig;
  readonly dataDir: string;
  readonly budget: (repo: RepoConfig) => TirionBudget;
  readonly githubToken: () => string | undefined;
  readonly tirionBin?: string;
  readonly tirionRunner?: TirionRunner;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
  readonly log?: (message: string) => void;
}

const snapshot = async (worktree: string): Promise<string> =>
  `${await git(worktree, ["rev-parse", "HEAD"])}\n${await git(worktree, ["status", "--porcelain", "--ignored", "--untracked-files=all"])}`;

async function restore(worktree: string, ref: string): Promise<void> {
  await git(worktree, ["reset", "--hard", "--quiet", ref]);
  await git(worktree, ["clean", "-fdxq"]);
}

/**
 * What a failed read-only run throws: a usage limit parks the job until it resets, and any other
 * error stays, with a note when the run also changed the worktree.
 */
function askFailure(error: unknown, run: { stepId: string; agent: string; model: string; changed: boolean }): unknown {
  if (error instanceof TirionLimited) {
    return Object.assign(
      new StepParked(`${run.stepId}: usage limit on ${run.model}: ${error.reason}`, error.resumeAt, "usage limit; no paid fallback for map jobs", false),
      error.model === undefined ? {} : { model: error.model },
    );
  }
  if (!run.changed) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new Error(`${message}; the ${run.agent} also changed the read-only worktree, which was restored`, { cause: error });
}

const obj = (value: JsonValue | undefined): JsonObject => (typeof value === "object" && value !== null && !Array.isArray(value) ? value : {});

/**
 * The saga of a map job: a read-only checkout, the Mapper, then the checks and the Verifier, then one
 * check for conflicts with what is already verified. Only the configured models are ever used: on a usage limit the job waits, it never takes the paid fallback.
 */
export function mapJobSteps(job: Job, deps: MapDeps): SagaStep[] {
  const repo = repoNamed(deps.config, job.repo);
  const { kind: rawKind, path } = job.payload;
  if ((rawKind !== "doc" && rawKind !== "module") || typeof path !== "string") throw new Error(`map job ${job.step_id}: payload needs kind and path`);
  const kind: "doc" | "module" = rawKind;
  const now = deps.now ?? Date.now;
  const log = deps.log ?? (() => undefined);
  const clonePath = join(deps.dataDir, "repos", safeId(repo.name));
  const worktree = join(deps.dataDir, "map", safeId(repo.name));
  const stateDir = join(deps.dataDir, "tirion");
  const runLog = runLogPath(deps.dataDir);

  /** One read-only Tirion run; returns its final text. */
  const ask = async (agent: "mapper" | "verifier", prompt: string, context: StepContext): Promise<string | null> => {
    const budget = deps.budget(repo);
    mkdirSync(stateDir, { recursive: true });
    // Taken once per step, even if it waits on a limit or is re-run after a restart.
    const taken = join(stateDir, `${safeId(context.idempotencyKey)}.map-budget`);
    if (!existsSync(taken)) {
      if (!(await budget.take(`${job.step_id} ${context.stepId}`))) {
        throw new StepParked(`${context.stepId}: map run cap reached (${budget.used()}/${budget.max} tonight)`, nextNightStart(now()), "map run cap reached", false);
      }
      writeFileSync(taken, "");
    }
    const promptFile = join(deps.dataDir, "prompts", `${safeId(job.step_id)}-${context.stepId}.md`);
    mkdirSync(join(deps.dataDir, "prompts"), { recursive: true });
    writeFileSync(promptFile, `${prompt}\n`);
    const model = modelFor(deps.config, agent);
    const step = tirionStep({
      stepId: context.stepId,
      worktree,
      promptFile,
      stateDir,
      mode: "ask",
      timeoutSec: MAP_TIMEOUT_SEC,
      providerProfile: model.profile,
      baseModel: model.model,
      defaultLimitWaitMs: deps.config.limits.defaultWaitMs,
      now,
      log,
      ...(deps.tirionBin === undefined ? {} : { bin: deps.tirionBin }),
      ...(deps.tirionRunner === undefined ? {} : { runner: deps.tirionRunner }),
      ...(deps.sleep === undefined ? {} : { sleep: deps.sleep }),
    });
    const before = await snapshot(worktree);
    // the error is held, not thrown: the worktree is checked and restored before the run's outcome counts
    let result: JsonValue = null;
    let failure: { readonly error: unknown } | undefined;
    try {
      result = await step.run(context);
    } catch (error) {
      failure = { error };
    }
    const changed = (await snapshot(worktree)) !== before;
    if (changed) {
      // back to the commit the run started from, in case it committed
      await restore(worktree, before.split("\n", 1)[0] as string);
      log(`job ${job.step_id}: the ${agent} changed the read-only worktree; restored it`);
    }
    if (failure !== undefined) throw askFailure(failure.error, { stepId: context.stepId, agent, model: describeModel(model), changed });
    if (changed) throw new Error(`${context.stepId}: the ${agent} changed the read-only worktree; its answer was discarded`);
    rmSync(taken, { force: true });
    const text = obj(result)["final_text"];
    return typeof text === "string" ? text : null;
  };

  const compensate = async ({ idempotencyKey, stepId, afterWait }: StepContext): Promise<void> => {
    if (!existsSync(join(worktree, ".git"))) return;
    await tirionStep({ stepId, worktree, promptFile: "", stateDir }).compensate({ stepId, idempotencyKey, ...(afterWait ? { afterWait } : {}) });
  };

  const checkout: SagaStep = {
    stepId: "checkout",
    run: async () => {
      const remoteUrl = repo.cloneUrl;
      await ensureClone(clonePath, repo.defaultBranch, { remoteUrl, token: deps.githubToken(), cloneTimeoutMs: repo.cloneTimeoutMs });
      const ref = `origin/${repo.defaultBranch}`;
      if (existsSync(join(worktree, ".git"))) await restore(worktree, ref);
      else {
        await git(clonePath, ["worktree", "prune"]);
        await git(clonePath, ["worktree", "add", "--quiet", "--detach", worktree, ref]);
      }
      if (!existsSync(join(worktree, path))) throw new Error(`${repo.name}: configured ${kind} path does not exist: ${path}`);
      return { repo: repo.name, target: path, commit: await headSha(worktree) };
    },
    compensate: () => undefined,
  };

  /** Plain code, before any model run: a doc's dead links are found whatever the models do. */
  const links: SagaStep = {
    stepId: "links",
    run: () => {
      const slugs = [repo.fork, githubSlug(repo.cloneUrl), ...declaredSlugs(worktree)].filter((s): s is string => s !== undefined);
      const found = brokenLinks(worktree, path, { slugs, branch: repo.defaultBranch });
      return Promise.resolve({ repo: repo.name, target: path, links: found.map((link) => ({ ...link })) });
    },
    compensate: () => undefined,
  };

  const map: SagaStep = {
    stepId: "map",
    run: async (context) => {
      const keys = knownKeys(claimRecords(readRunLog(runLog).lines), repo.name, path);
      const { claims, dropped } = parseClaims(await ask("mapper", mapperPrompt(kind, path, keys), context));
      return { model: describeModel(modelFor(deps.config, "mapper")), candidates: claims.map((c) => ({ ...c })), dropped };
    },
    compensate,
  };

  const verify: SagaStep = {
    stepId: "verify",
    run: async (context) => {
      const candidates = (obj(context.priorResults?.["map"])["candidates"] ?? []) as unknown as Claim[];
      const rawCommit = obj(context.priorResults?.["checkout"])["commit"];
      const commitField = typeof rawCommit === "string" && rawCommit !== "" ? { commit: rawCommit } : {};
      const checked: CheckedClaim[] = [];
      const open: { claim: Claim; index: number }[] = [];
      for (const claim of candidates) {
        if (kind === "doc" && claim.property === "exists" && isAboutLink(worktree, claim)) continue;
        const base = { ...claim, source: kind, target: path, status: "unverified" as const, cited: false, refuted: false, ...commitField };
        const outside = claim.file !== path && !claim.file.startsWith(`${trimTrailingSlashes(path)}/`);
        const problem = outside ? `cites ${claim.file}, outside ${path}` : citationProblem(worktree, claim);
        if (problem !== undefined) checked.push({ ...base, reason: problem });
        else if (PLAIN_PROPERTIES.includes(claim.property)) {
          const { verdict, reason, counter, evidence } = checkPlain(worktree, claim);
          checked.push({ ...base, cited: true, status: verdict === "verified" ? "verified" : "unverified", refuted: verdict === "refuted", reason, ...(evidence === undefined ? {} : { evidence }) });
          if (counter !== undefined) checked.push({ ...counter, source: "code", target: path, status: "verified", cited: true, refuted: false, reason: "read from package.json", ...commitField });
        } else {
          open.push({ claim, index: checked.length });
          checked.push({ ...base, cited: true, reason: "not checked" });
        }
      }
      if (open.length > 0) {
        let verdicts: Verdict[] = [];
        let failure: string | undefined;
        try {
          verdicts = parseVerdicts(await ask("verifier", verifierPrompt(open.map((o) => o.claim)), context));
        } catch (error) {
          if (error instanceof StepParked) throw error;
          failure = `the verifier failed: ${error instanceof Error ? error.message : String(error)}`;
          log(`job ${job.step_id}: ${failure}`);
        }
        for (const [i, { index }] of open.entries()) {
          const claim = checked[index] as CheckedClaim;
          const verdict = verdicts.find((v) => v.id === i + 1);
          const judged = judge(worktree, claim, verdict);
          const shown = judged.refuted && verdict?.citation !== undefined ? { evidenceQuote: verdict.citation.quote } : {};
          checked[index] = { ...claim, ...judged, ...shown, ...(failure === undefined ? {} : { reason: failure }) };
        }
      }
      log(`job ${job.step_id}: ${checked.filter((c) => c.status === "verified").length} of ${checked.length} claim(s) verified`);
      return { repo: repo.name, target: path, claims: checked.map((c) => ({ ...c })) };
    },
    compensate,
  };

  /** One batched run over the verified pairs worded differently; only a cited `conflict` is kept as one. */
  const compare: SagaStep = {
    stepId: "cross-check",
    run: async (context) => {
      const mine = (obj(context.priorResults?.["verify"])["claims"] ?? []) as unknown as CheckedClaim[];
      const pairs = conflictPairs(mine, otherClaims(claimRecords(readRunLog(runLog).lines), repo.name, path));
      let answers: ConflictAnswer[] = [];
      if (pairs.length > 0) {
        try {
          answers = parseConflicts(await ask("verifier", conflictPrompt(pairs), context));
        } catch (error) {
          if (error instanceof StepParked) throw error;
          log(`job ${job.step_id}: the conflict check failed, so nothing is reported from it: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      // every pair asked is recorded, so this answer replaces an earlier one
      const compared = pairs.map(({ a, b }, i) => ({ a: { ...a }, b: { ...b }, conflict: isConflict(worktree, answers.find((x) => x.id === i + 1)) }));
      return { repo: repo.name, target: path, pairs: compared };
    },
    compensate,
  };

  const steps = [checkout, ...(kind === "doc" ? [links] : []), map, verify, compare];
  return withRunLog(steps, { jobId: job.step_id, path: runLog, now });
}
