import type { JsonObject } from "@future-agi/omega-core";

/**
 * Detects a Tirion run that stopped on a provider usage or rate limit. Tirion has no dedicated exit
 * code for this (its documented codes are 0, 1, 2, 3, 75, 130, 143), so a non-zero run counts as
 * limited when its result JSON classification names a limit or quota, or when the result's error or
 * stderr says so ("usage limit", "rate limit", "429", "too many requests", "quota", ...).
 * All matching is substring and token based: no regex can backtrack on long provider output.
 */

export interface LimitInfo {
  /** One line saying what limited the run. */
  readonly reason: string;
  /** When the limit resets (epoch ms), if Tirion or the provider said so and it is in the future. */
  readonly resetAt: number | undefined;
}

const CLASSIFICATION_WORDS = ["limit", "quota"];

const LIMIT_PHRASES = [
  "usage limit",
  "rate limit",
  "rate-limit",
  "ratelimit",
  "rate_limit",
  "too many requests",
  "quota",
  "resource_exhausted",
  "resource exhausted",
  "limit reached",
  "limit exceeded",
];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const DIGITS = "0123456789";

/** True when `text` holds `429` not touching other digits or letters (an HTTP status, not part of an id). */
export function mentions429(text: string): boolean {
  for (let at = text.indexOf("429"); at >= 0; at = text.indexOf("429", at + 1)) {
    const before = text[at - 1];
    const after = text[at + 3];
    const isWordChar = (ch: string | undefined) => ch !== undefined && (DIGITS.includes(ch) || ch.toLowerCase() !== ch.toUpperCase() || ch === "_");
    if (!isWordChar(before) && !isWordChar(after)) return true;
  }
  return false;
}

export function mentionsLimit(text: string): boolean {
  const lower = text.toLowerCase();
  return LIMIT_PHRASES.some((phrase) => lower.includes(phrase)) || mentions429(lower);
}

/** Epoch ms from an ISO string, or from epoch seconds or milliseconds. */
export function toEpochMs(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    if (value > 1e12) return value;
    if (value > 1e9) return value * 1000;
    return undefined;
  }
  if (typeof value !== "string" || value.trim() === "") return undefined;
  const asNumber = Number(value);
  if (Number.isFinite(asNumber)) return toEpochMs(asNumber);
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? undefined : parsed;
}

const SECONDS_KEYS = ["retry_after", "retry_after_secs", "retry_after_seconds"];
const AT_KEYS = ["reset_at", "resets_at", "retry_at", "limit_reset_at"];

/** A reset instant from structured fields of the result JSON (top level, `error` or `limit`). */
export function resetFromJson(json: JsonObject | undefined, now: number): number | undefined {
  if (json === undefined) return undefined;
  const scopes = [json, json["error"], json["limit"]].flatMap((scope): Record<string, unknown>[] => (isRecord(scope) ? [scope] : []));
  for (const scope of scopes) {
    for (const key of AT_KEYS) {
      const at = toEpochMs(scope[key]);
      if (at !== undefined) return at;
    }
    const ms = scope["retry_after_ms"];
    if (typeof ms === "number" && Number.isFinite(ms) && ms > 0) return now + ms;
    for (const key of SECONDS_KEYS) {
      const seconds = Number(scope[key]);
      if (scope[key] !== undefined && Number.isFinite(seconds) && seconds > 0) return now + seconds * 1000;
    }
  }
  return undefined;
}

const UNIT_MS: Readonly<Record<string, number>> = {
  s: 1000, sec: 1000, secs: 1000, second: 1000, seconds: 1000,
  m: 60_000, min: 60_000, mins: 60_000, minute: 60_000, minutes: 60_000,
  h: 3_600_000, hr: 3_600_000, hrs: 3_600_000, hour: 3_600_000, hours: 3_600_000,
  d: 86_400_000, day: 86_400_000, days: 86_400_000,
};

const TRAILING_PUNCTUATION = ".,;:)]}\"'";

function stripPunctuation(token: string): string {
  let start = 0;
  let end = token.length;
  while (start < end && "([{\"'".includes(token[start] as string)) start++;
  while (end > start && TRAILING_PUNCTUATION.includes(token[end - 1] as string)) end--;
  return token.slice(start, end);
}

/** The positive number `token` starts with, and what is attached to it. */
function splitAmount(token: string): { amount: number; attached: string } | undefined {
  let split = 0;
  while (split < token.length && (DIGITS.includes(token[split] as string) || token[split] === ".")) split++;
  const amount = Number(token.slice(0, split));
  if (split === 0 || !Number.isFinite(amount) || amount <= 0) return undefined;
  return { amount, attached: token.slice(split) };
}

/** `30`, `30s`, `15m`, `2h`, `1.5h` plus an optional unit in the next token → milliseconds. */
function durationMs(token: string, nextToken: string | undefined): number | undefined {
  const part = splitAmount(token);
  if (part === undefined) return undefined;
  const { amount, attached } = part;
  const unit = attached !== "" ? attached : nextToken;
  const factor = unit === undefined ? undefined : UNIT_MS[unit];
  if (factor !== undefined) return amount * factor;
  // a bare number with no unit we know: seconds, as in a Retry-After header
  return attached === "" ? amount * 1000 : undefined;
}

/** A span of one or more parts with units, "3h 29m" or "2 hours 5 minutes", from `tokens[from]`. */
function spanAt(tokens: readonly string[], from: number): { ms: number; end: number } | undefined {
  let ms = 0;
  let end = from;
  for (;;) {
    const part = splitAmount(tokens[end] ?? "");
    const factor = part === undefined ? undefined : UNIT_MS[part.attached || (tokens[end + 1] ?? "")];
    if (part === undefined || factor === undefined) break;
    ms += part.amount * factor;
    end += part.attached === "" ? 2 : 1;
  }
  return ms > 0 ? { ms, end } : undefined;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^\d{2}:\d{2}(?::\d{2})?$/;

/** Epoch ms of a date and a time of day in this machine's time zone. */
function localDateTime(date = "", time = ""): number | undefined {
  return DATE.test(date) && TIME.test(time) ? toEpochMs(`${date}t${time}`.toUpperCase()) : undefined;
}

/**
 * The reset after "resets in", as in "3h 29m (2026-12-21 15:40)": the local date and time when one
 * follows and is ahead, else the span from now.
 */
function resetsIn(tokens: readonly string[], from: number, now: number): number | undefined {
  const span = spanAt(tokens, from);
  if (span === undefined) return undefined;
  const at = localDateTime(tokens[span.end], tokens[span.end + 1]);
  return at !== undefined && at > now ? at : now + span.ms;
}

/** The reset instant announced by the words at `tokens[i]`, if they announce one. */
function resetPhraseAt(tokens: readonly string[], original: readonly string[], i: number, now: number): number | undefined {
  const token = tokens[i];
  const next = tokens[i + 1];
  if (token === "resets" || token === "reset") {
    if (next === "at" || next === "on") return toEpochMs(original[i + 2]);
    return next === "in" ? resetsIn(tokens, i + 2, now) : undefined;
  }
  let ms: number | undefined;
  if ((token === "again" || token === "retry") && (next === "in" || next === "after")) ms = durationMs(tokens[i + 2] ?? "", tokens[i + 3]);
  else if (token === "retry-after") ms = durationMs(next ?? "", undefined);
  return ms === undefined ? undefined : now + ms;
}

/**
 * A reset instant from free text: "resets at 2026-12-20T05:00:00Z", "resets in 3h 29m (2026-12-21
 * 15:40)", "try again in 30 minutes", "retry after 120s", "Retry-After: 120".
 */
export function resetFromText(text: string, now: number): number | undefined {
  const tokens = text.toLowerCase().split(/\s+/).map((t) => stripPunctuation(t)).filter((t) => t !== "");
  const original = text.split(/\s+/).map((t) => stripPunctuation(t)).filter((t) => t !== "");
  for (let i = 0; i < tokens.length; i++) {
    const at = resetPhraseAt(tokens, original, i, now);
    if (at !== undefined) return at;
  }
  return undefined;
}

function errorText(json: JsonObject | undefined): string {
  if (json === undefined) return "";
  const error = json["error"];
  if (typeof error === "string") return error;
  if (isRecord(error)) return typeof error["message"] === "string" ? error["message"] : JSON.stringify(error);
  return typeof json["message"] === "string" ? json["message"] : "";
}

const firstLine = (text: string): string => (text.split("\n").find((line) => line.trim() !== "") ?? "").trim().slice(0, 200);

export interface LimitInput {
  readonly exitCode: number | null;
  readonly json: JsonObject | undefined;
  readonly stderr: string;
}

/** Limit details when a finished, non-zero Tirion run was stopped by a usage or rate limit. */
export function detectLimit(input: LimitInput, now: number): LimitInfo | undefined {
  if (input.exitCode === 0 || input.exitCode === null) return undefined;
  const classification = typeof input.json?.["exit_classification"] === "string" ? input.json["exit_classification"].toLowerCase() : "";
  const error = errorText(input.json);
  const byClassification = CLASSIFICATION_WORDS.some((word) => classification.includes(word));
  const source = [error, input.stderr].find((text) => mentionsLimit(text));
  if (!byClassification && source === undefined) return undefined;
  const reason = firstLine(source ?? error) || `exit classification ${classification}`;
  const reset = resetFromJson(input.json, now) ?? resetFromText(`${error}\n${input.stderr}`, now);
  return { reason, resetAt: reset !== undefined && reset > now ? reset : undefined };
}
