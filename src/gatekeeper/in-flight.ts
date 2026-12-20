import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { WorkQueue } from "@future-agi/omega-core";

export interface InFlightPrTracker {
  has(repo: string, jobId: string): boolean;
  count(repo: string, queue?: Pick<WorkQueue, "list">): number;
  mark(repo: string, jobId: string): void;
  clear(repo: string, jobId: string): void;
}

type InFlightMap = Record<string, string[]>;

function readMap(filePath: string): InFlightMap {
  if (!existsSync(filePath)) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const out: InFlightMap = {};
    for (const [repo, ids] of Object.entries(parsed)) {
      if (Array.isArray(ids)) out[repo] = ids.filter((id): id is string => typeof id === "string");
    }
    return out;
  } catch {
    return {};
  }
}

function writeMap(filePath: string, map: InFlightMap): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, JSON.stringify(map));
}

/**
 * Tracks jobs that currently have an open PR in flight for each repo, persisted to `filePath` so
 * worker restarts keep enforcing `maxInFlightPrs`. When `queue` is provided, finished/failed jobs
 * are pruned automatically.
 */
export function openInFlightTracker(filePath: string): InFlightPrTracker {
  const prune = (map: InFlightMap, repo: string, queue?: Pick<WorkQueue, "list">): string[] => {
    const list = map[repo] ?? [];
    if (queue === undefined || list.length === 0) return list;
    const states = new Map(queue.list().map((item) => [item.idempotencyKey, item.state]));
    const active = list.filter((id) => {
      const state = states.get(id);
      return state !== "done" && state !== "failed";
    });
    if (active.length !== list.length) {
      if (active.length === 0) delete map[repo];
      else map[repo] = active;
      writeMap(filePath, map);
    }
    return active;
  };

  return {
    has(repo, jobId) {
      const map = readMap(filePath);
      return (map[repo] ?? []).includes(jobId);
    },
    count(repo, queue) {
      const map = readMap(filePath);
      return prune(map, repo, queue).length;
    },
    mark(repo, jobId) {
      const map = readMap(filePath);
      const list = map[repo] ?? [];
      if (list.includes(jobId)) return;
      map[repo] = [...list, jobId];
      writeMap(filePath, map);
    },
    clear(repo, jobId) {
      const map = readMap(filePath);
      const list = map[repo];
      if (list === undefined) return;
      const next = list.filter((id) => id !== jobId);
      if (next.length === 0) delete map[repo];
      else map[repo] = next;
      writeMap(filePath, map);
    },
  };
}
