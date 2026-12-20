import { FileOmegaDurableTaskJournalStore } from "@future-agi/omega-core";
import { join } from "node:path";
import { parseFlags, requireFlag } from "../cli/flags.js";
import { runSaga } from "../saga/saga.js";
import { tirionStep } from "./step.js";

export interface SmokeArgs {
  readonly worktree: string;
  readonly promptFile: string;
  readonly stateDir: string;
  readonly bin?: string;
}

export function parseSmokeArgs(argv: readonly string[]): SmokeArgs {
  const flags = parseFlags(argv, { values: ["worktree", "prompt-file", "state", "bin"] });
  const bin = flags.values.get("bin");
  return {
    worktree: requireFlag(flags, "worktree"),
    promptFile: requireFlag(flags, "prompt-file"),
    stateDir: requireFlag(flags, "state"),
    ...(bin === undefined ? {} : { bin }),
  };
}

/** Runs one tirion step as a journaled saga and returns its step receipt as printable JSON. */
export async function runSmoke(args: SmokeArgs, log: (message: string) => void = console.error): Promise<{ ok: boolean; report: string }> {
  const step = tirionStep({
    stepId: "tirion-smoke",
    worktree: args.worktree,
    promptFile: args.promptFile,
    stateDir: args.stateDir,
    log,
    ...(args.bin === undefined ? {} : { bin: args.bin }),
  });
  const { receipt } = await runSaga({
    taskId: "tirion-smoke",
    epochId: "epoch-1",
    steps: [step],
    journal: new FileOmegaDurableTaskJournalStore(join(args.stateDir, "journal.jsonl")),
  });
  const [only] = receipt.steps;
  return {
    ok: receipt.status === "succeeded",
    report: JSON.stringify({ status: receipt.status, result: only?.result ?? null, error: only?.error ?? null }, null, 2),
  };
}
