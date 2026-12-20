import type { WorkQueueItem } from "@future-agi/omega-core";
import { LIMITED_REASON_PREFIX } from "../worker/process.js";

/**
 * Problems with a job that should be waiting on a usage limit: still queued (not failed or dead), no
 * retry used up, a not-before time still ahead, and a limit as the reason it went back.
 */
export function limitedJobProblems(jobId: string, item: WorkQueueItem | undefined, now: number): string[] {
  if (item === undefined) return [`limited job ${jobId} is missing`];
  const problems: string[] = [];
  if (item.state !== "queued") problems.push(`limited job ${jobId} is ${item.state}, expected queued`);
  if (item.attempts !== 0) problems.push(`limited job ${jobId} used ${item.attempts} attempt(s), expected 0`);
  if (item.notBefore === undefined || item.notBefore <= now) problems.push(`limited job ${jobId} has no not-before time ahead`);
  if (!item.lastError?.startsWith(LIMITED_REASON_PREFIX)) problems.push(`limited job ${jobId} was not sent back on a limit`);
  return problems;
}
