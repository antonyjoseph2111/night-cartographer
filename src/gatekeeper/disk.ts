import { existsSync, statfsSync } from "node:fs";
import { dirname } from "node:path";

export const GIB = 1024 * 1024 * 1024;

/** A fix job is not started (it is held) while less than this is free where the worktrees are made. */
export const LOW_DISK_BYTES = 10 * GIB;

/** How long a job held for low disk waits before the worker looks at it again. */
export const LOW_DISK_RETRY_MS = 5 * 60_000;

/** Bytes as GiB with two decimals, for messages. */
export const gib = (bytes: number): string => (bytes / GIB).toFixed(2);

/** Free bytes for an unprivileged user on the disk holding `targetPath` (or its nearest existing parent). */
export function freeBytesAt(targetPath: string): number {
  let probe = targetPath;
  while (!existsSync(probe)) {
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  const stats = statfsSync(probe);
  return Number(stats.bavail) * Number(stats.bsize);
}
