import type { EnqueueWorkInput, JsonObject, WorkQueueItem } from "@future-agi/omega-core";

/** One unit of queued work. `step_id` is the job's identity and its queue idempotency key. */
export interface Job {
  readonly type: string;
  readonly repo: string;
  readonly payload: JsonObject;
  readonly step_id: string;
  /** Queue priority; default `normal`. */
  readonly priority?: EnqueueWorkInput["priority"];
}

function isNonBlank(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Throws when a job is missing its type, repo or step_id. */
export function assertJob(job: Job): void {
  for (const field of ["type", "repo", "step_id"] as const) {
    if (!isNonBlank(job[field])) throw new Error(`job.${field} must be a non-blank string`);
  }
  if (!isJsonObject(job.payload)) throw new Error("job.payload must be a JSON object");
}

/** The work-queue submission for a job: idempotency key = step_id, kind = type. */
export function toEnqueueInput(job: Job): EnqueueWorkInput {
  assertJob(job);
  return {
    idempotencyKey: job.step_id,
    kind: job.type,
    ...(job.priority === undefined ? {} : { priority: job.priority }),
    payload: { repo: job.repo, payload: job.payload, step_id: job.step_id },
  };
}

/** Reads a job back from a leased work-queue item. Throws when the item does not hold one. */
export function jobFromItem(item: WorkQueueItem): Job {
  const { repo, payload, step_id } = item.payload;
  if (!isNonBlank(repo) || !isNonBlank(step_id) || !isJsonObject(payload)) {
    throw new Error(`work item ${item.id} does not hold a job`);
  }
  return { type: item.kind, repo, payload, step_id };
}
