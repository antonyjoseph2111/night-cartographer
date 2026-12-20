import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  DurableRunController,
  DurableRunWorker,
  FileDurableRunStore,
  type AgentSpec,
  type DurableRunRecord,
  type DurableRunStore,
  type OmegaRuntime,
  type RunOutput,
  type TraceSink,
} from "@future-agi/omega-core";

/** The agent a nightshift worker run is recorded as. It makes no model calls itself. */
export const WORKER_AGENT: AgentSpec = {
  id: "nightshift-worker",
  name: "nightshift worker",
  instructions: "Drains the nightshift job queue: sonar sweeps, sonar fixes and demo jobs.",
  model: "none",
};

/** Default for re-queueing a durable run whose worker stopped heartbeating: well above the Tirion timeout. */
export const DEFAULT_RECOVER_STALE_AFTER_MS = 30 * 60_000;

export const durableRunsPath = (dataDir: string): string => join(dataDir, "durable-runs.json");

/** Appends Omega's `run.*` trace events to one or more JSONL files. */
export function jsonlTraceSink(...paths: readonly string[]): TraceSink {
  const unique = [...new Set(paths)];
  return {
    record: (event) => {
      const line = `${JSON.stringify(event)}\n`;
      for (const path of unique) {
        mkdirSync(dirname(path), { recursive: true });
        appendFileSync(path, line);
      }
    },
  };
}

const isLive = (record: DurableRunRecord): boolean => record.status === "queued" || record.status === "running";

/**
 * Puts every `running` run back in the queue. Safe only with one worker per data dir (as the job queue
 * already assumes): a run still `running` when a worker starts belongs to a worker that is gone.
 */
export async function recoverOrphanedRuns(store: DurableRunStore & Pick<FileDurableRunStore, "recoverStale">): Promise<string[]> {
  const recovered: string[] = [];
  for (const record of await store.list("running")) {
    const back = await store.recoverStale(
      record.id,
      record.startedAt,
      { status: "queued", reason: "worker restarted; the worker that ran it is gone" },
      { status: "queued" },
    );
    if (back !== undefined) recovered.push(record.id);
  }
  return recovered;
}

function runOutput(agent: AgentSpec, sessionId: string, content: string): RunOutput {
  const id = `nightshift-${Date.now()}`;
  return {
    id,
    agentId: agent.id,
    sessionId,
    content,
    messages: [],
    toolResults: [],
    learningItems: [],
    memoriesWritten: [],
    traceId: id,
  } as unknown as RunOutput;
}

export interface DurableWorkerRunOptions<T> {
  readonly dataDir: string;
  /** Optional Omega durable run store path (defaults to `<dataDir>/durable-runs.json`). */
  readonly runStorePath?: string;
  /** What the run does: drain the job queue. Its return value is handed back from `runDurably`. */
  readonly work: () => Promise<T>;
  /** One line describing the result, stored as the run's output. */
  readonly summarize: (result: T) => string;
  readonly metadata?: Record<string, string>;
  readonly recoverStaleAfterMs?: number;
  readonly workerId?: string;
  readonly log?: (message: string) => void;
  /** Called when a run is recovered (`recovered`), queued (`queued`) and when it ends (its final status). */
  readonly onRun?: (runId: string, status: string) => void;
}

/**
 * Runs `work` as an Omega durable run (`DurableRunController` + `DurableRunWorker`, file store in the
 * data dir). A run a killed worker left `running` is recovered and dispatched again, so the restarted
 * worker continues it instead of starting a second one.
 */
export async function runDurably<T>(options: DurableWorkerRunOptions<T>): Promise<{ result: T | undefined; runs: readonly DurableRunRecord[] }> {
  const log = options.log ?? (() => undefined);
  const storePath = options.runStorePath ?? durableRunsPath(options.dataDir);
  const store = new FileDurableRunStore(storePath);
  const tracePaths = [join(options.dataDir, "omega-trace.jsonl")];
  const storeDir = dirname(storePath);
  if (storeDir !== options.dataDir) tracePaths.push(join(storeDir, "omega-trace.jsonl"));
  const onRun = options.onRun ?? (() => undefined);
  for (const id of await recoverOrphanedRuns(store)) {
    log(`recovered stale durable run ${id}`);
    onRun(id, "recovered");
  }
  let result: T | undefined;
  const runtime = {
    run: async (agent: AgentSpec, input: { sessionId?: string }) => {
      result = await options.work();
      return runOutput(agent, input.sessionId ?? "", options.summarize(result));
    },
  } as unknown as OmegaRuntime;
  const controller = new DurableRunController({ runtime, store, trace: jsonlTraceSink(...tracePaths) });
  const submitted = await controller.submitIfAbsent(WORKER_AGENT, { input: "drain the nightshift job queue" }, (records) => records.some((record) => isLive(record)), {
    reason: "worker started",
    ...(options.metadata === undefined ? {} : { metadata: options.metadata }),
  });
  if (submitted !== undefined) {
    log(`durable run ${submitted.id} queued`);
    onRun(submitted.id, "queued");
  }
  const worker = new DurableRunWorker({
    controller,
    recoverStaleAfterMs: options.recoverStaleAfterMs ?? DEFAULT_RECOVER_STALE_AFTER_MS,
    ...(options.workerId === undefined ? {} : { workerId: options.workerId }),
  });
  const { runs } = await worker.run();
  for (const run of runs) onRun(run.id, run.status);
  const failed = runs.find((run) => run.status === "failed");
  if (failed !== undefined) throw new Error(`durable run ${failed.id} failed: ${failed.error ?? "unknown error"}`);
  for (const run of runs) log(`durable run ${run.id} ${run.status}`);
  return { result, runs };
}
