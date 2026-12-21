import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  OmegaSpendBudgetExceededError,
  createSpendBudgetLedger,
  type ModelProvider,
  type ModelRequest,
  type OmegaSpendBudgetLedger,
} from "@future-agi/omega-core";

/**
 * The night a moment belongs to: nights run from 12:00 UTC to 12:00 UTC the next day, keyed by the date
 * they start on, so a run from evening to morning stays in one night.
 */
export function nightKey(now: number): string {
  return new Date(now - 12 * 3_600_000).toISOString().slice(0, 10);
}

/** When the night after the one `now` is in starts (the next 12:00 UTC). */
export function nextNightStart(now: number): number {
  const start = Date.parse(`${nightKey(now)}T12:00:00.000Z`);
  return start + 24 * 3_600_000;
}

/**
 * Each Tirion run is one model call of a pseudo provider to the spend ledger: 1 input token plus
 * 1 reserved output token, so a run costs 2 ledger tokens and `maxRunTokens` is twice the run cap.
 */
const TOKENS_PER_RUN = 2;

const TIRION_RUN_PROVIDER: ModelProvider = {
  id: "tirion-run",
  supports: ["text"],
  honorsMaxOutputTokens: true,
  billing: "free",
  hardBudget: { estimateInputTokens: () => 1 },
  generate: () => Promise.reject(new Error("tirion-run is a budget counter, not a model")),
};

const ONE_RUN: ModelRequest = {
  agent: { id: "tirion", name: "tirion", instructions: "", model: TIRION_RUN_PROVIDER.id },
  messages: [],
  tools: [],
  modalities: ["text"],
  maxOutputTokens: 1,
};

const spendOf = (runs: number) => ({ inputTokens: runs, outputTokens: runs, totalTokens: runs * TOKENS_PER_RUN, usd: 0 });

export interface TirionBudget {
  readonly max: number;
  readonly night: string;
  used(): number;
  /** True while at least one more run fits. */
  hasRoom(): boolean;
  /** Takes one run from tonight's budget, recording it durably first; false when none is left. */
  take(label: string): Promise<boolean>;
}

export interface TirionBudgetOptions {
  readonly maxRuns: number;
  /** Where each night's runs are recorded (one JSON line per run), so a restart keeps the count. */
  readonly dir: string;
  readonly now: number;
  /** The night to count against; defaults to the one `now` is in. */
  readonly night?: string;
}

/** Runs already recorded for a night. */
export function recordedRuns(file: string): number {
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter((line) => line.trim() !== "").length : 0;
}

function openRunLedger(options: TirionBudgetOptions & { readonly kind: string }): TirionBudget {
  const night = options.night ?? nightKey(options.now);
  mkdirSync(options.dir, { recursive: true });
  const file = join(options.dir, `${options.kind}-${night}.jsonl`);
  let label = "";
  const ledger: OmegaSpendBudgetLedger = createSpendBudgetLedger({
    id: `${options.kind}-${night}`,
    policy: { maxRunTokens: options.maxRuns * TOKENS_PER_RUN, reserveOutputTokens: 1 },
    initialSpend: spendOf(recordedRuns(file)),
    onSettle: () => appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), label })}\n`),
  });
  const used = (): number => ledger.snapshot().totalTokens / TOKENS_PER_RUN;
  return {
    max: options.maxRuns,
    night,
    used,
    hasRoom: () => used() < options.maxRuns,
    async take(runLabel) {
      label = runLabel;
      try {
        const reservation = await ledger.reserve(TIRION_RUN_PROVIDER, ONE_RUN);
        await ledger.settle(reservation, "completed", { inputTokens: 1, outputTokens: 1, totalTokens: TOKENS_PER_RUN });
        return true;
      } catch (error) {
        if (error instanceof OmegaSpendBudgetExceededError) return false;
        throw error;
      }
    },
  };
}

/** A per-night cap on Tirion runs, enforced by an Omega spend-budget ledger. */
export function openTirionBudget(options: TirionBudgetOptions): TirionBudget {
  return openRunLedger({ ...options, kind: "tirion-runs" });
}

/** A per-repo, per-night cap on map and verify runs, counted apart from fixes. */
export function openMapBudget(options: TirionBudgetOptions & { readonly repo: string }): TirionBudget {
  return openRunLedger({ ...options, kind: `map-runs-${options.repo.replace(/[^A-Za-z0-9._-]/g, "_")}` });
}

/** A per-night cap on Tirion runs executed on the fallback model, persisted alongside `openTirionBudget`. */
export function openFallbackBudget(options: TirionBudgetOptions): TirionBudget {
  return openRunLedger({ ...options, kind: "fallback-runs" });
}
