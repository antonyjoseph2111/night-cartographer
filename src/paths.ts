import { join } from "node:path";

export const queuePath = (dataDir: string): string => join(dataDir, "queue.jsonl");
export const journalPath = (dataDir: string): string => join(dataDir, "journal.jsonl");
export const defaultEffectLogPath = (dataDir: string): string => join(dataDir, "effects.jsonl");
