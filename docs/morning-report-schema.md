# Morning Report JSON Schema (`nightshift.morning-report/v1`)

Every morning report run writes `<data>/reports/morning-<date>.json` alongside `<data>/reports/morning-<date>.md`.
Both files are generated deterministically from the same `NightFacts` parsed out of `<data>/run-log.jsonl`.

## Top-level object

| Field | Type | Description |
|---|---|---|
| `schema` | `"nightshift.morning-report/v1"` | Constant schema identifier and version. |
| `date` | `string` (`YYYY-MM-DD`) | Morning report date (the day after `facts.night`, else the day of `facts.end`, else `generatedAt` date in `timeZone`). |
| `timeZone` | `string` | IANA time zone configured for the report (e.g. `"UTC"`, `"Europe/London"`). |
| `generatedAt` | `string` (ISO-8601) | Timestamp when the report was generated. |
| `opener` | `string \| null` | Optional one-line AI-written opener if `--ai-opener` was used; `null` otherwise. |
| `runLogHash` | `string \| null` | Final SHA-256 chain hash of `run-log.jsonl` when the report was generated, binding the report to the event ledger. |
| `facts` | `MorningReportFacts` | All deterministic night facts extracted from `run-log.jsonl`. |

## `facts` object

| Field | Type | Description |
|---|---|---|
| `night` | `string \| null` | Night key (`YYYY-MM-DD`, 12:00 UTC to 12:00 UTC), or `null` for an empty/headerless log. |
| `start` | `number \| null` | Epoch ms of the first event in the night, or `null`. |
| `startIso` | `string \| null` | ISO-8601 form of `start`, or `null`. |
| `end` | `number \| null` | Epoch ms of the last event in the night, or `null`. |
| `endIso` | `string \| null` | ISO-8601 form of `end`, or `null`. |
| `durationMs` | `number \| null` | `end - start` in milliseconds (clamped `>= 0`), or `null`. |
| `ending` | `"clean" \| "error" \| "no sign-off" \| "unknown"` | How the last worker in the log ended. |
| `endError` | `string \| null` | Error message when `ending === "error"`, else `null`. |
| `budget` | `{ used: number, max: number } \| null` | Tirion run budget usage from the latest worker event, or `null`. |
| `models` | `string[]` | Unique `profile/model` strings seen on step events. |
| `durableRuns` | `{ runId: string, status: string }[]` | Omega durable runs recorded in the log with their latest status. |
| `sweeps` | `Sweep[]` | Completed SonarQube sweeps. |
| `fixJobs` | `FixJob[]` | All `sonar-fix:*` jobs seen in the night. |
| `forYouToDecide` | `Decision[]` | "For you to decide": `{ jobId, repo, issueKey, rule, file, reason, options, prUrl }` of each fix job left for a human. |
| `restarts` | `Restart[]` | Worker restarts/recoveries detected from `worker-start` events. |
| `limits` | `LimitWait[]` | Usage/rate-limit waits per job. |
| `fallbacks` | `Fallback[]` | Switches to the configured fallback model after exceeding `limits.max_wait_minutes`. |
| `holds` | `Hold[]` | Non-limit holds (e.g. spend budget exhausted). |
| `otherJobs` | `OtherJob[]` | Non-fix jobs (`sonar-sweep:*`, `demo-*`, `map:*`, etc.) that reached a `job-outcome`. |
| `claims` | `ClaimsSummary` | Verified/unverified mapper claims, cross-check contradictions, and earlier claims proved wrong. |
| `manifest` | `{ nodeVersion, configHash, omegaVersion, repos } \| null` | Startup reproducibility manifest from the latest `run-manifest` event, or `null`. |
| `lines` | `number` | Number of valid run-log events read for the night. |
| `unreadable` | `number` | Number of torn or unparseable lines in `run-log.jsonl`. |

### `Sweep`

- `repo`: `string`
- `at`: `number` (epoch ms), `atIso`: `string`
- `openIssues`: `number | null`
- `picked`: `number | null`

### `FixJob`

- `jobId`: `string`
- `repo`: `string`
- `issueKey`: `string`
- `rule`: `string | null`
- `message`: `string | null`
- `file`: `string | null`
- `tried`: `boolean`
- `prNumber`: `number | null`
- `prUrl`: `string | null`
- `rounds`: `number | null`
- `result`: `string | null` (`"passed"`, `"rejected by gate"`, `"change rejected"`, `"needs human"`, `"tests failing"`, `"gate timeout"`, or `null`)
- `decision`: `{ reason: string, options: string[] } | null`, what the fixer left for a human when `result` is `"needs human"`
- `rejection`: `string[] | null`, why the last change was refused before any push (protected path, new suppression, deleted or skipped test) when `result` is `"change rejected"`
- `gates`: `{ at: number, atIso: string, round: number, status: string, failing: string[], newIssues: number }[]`
- `gateStory`: `string | null`, narrative of the gate rejection, subsequent repair rounds, and outcome (even when the job later failed)
- `error`: `string | null`
- `waiting`: `{ kind: "limited" | "held", until: number | null, untilIso: string | null, reason: string } | null`
- `notFinished`: `{ reason: string, until: number | null, untilIso: string | null } | null`, set when the night ended with the job still in the queue (not a failure)

### `Restart`

- `downAt`: `number | null`, `downAtIso`: `string | null`
- `upAt`: `number`, `upAtIso`: `string`
- `jobs`: `{ jobId: string, resumedStep: { step: string, index: number, count: number } | null, compensated: string[], repeated: string[] }[]`

### `LimitWait`

- `jobId`: `string`
- `at`: `number`, `atIso`: `string`
- `times`: `number`
- `model`: `string | null`
- `reason`: `string`
- `until`: `number | null`, `untilIso`: `string | null`
- `resumedAt`: `number | null`, `resumedAtIso`: `string | null`

### `Fallback`

- `jobId`: `string`
- `at`: `number`, `atIso`: `string`
- `model`: `string`
- `limitedForMs`: `number | null`

### `Hold`

- `jobId`: `string`
- `at`: `number`, `atIso`: `string`
- `reason`: `string`
- `until`: `number | null`, `untilIso`: `string | null`

### `OtherJob`

- `jobId`: `string`
- `outcome`: `string`
- `error`: `string | null`

### `ClaimsSummary`

- `checked`: `number`
- `verified`: `number`
- `unverifiedCount`: `number`
- `unverified`: `Claim[]`
- `contradictions`: `{ repo: string, subject: string, property: string, a: Claim, b: Claim }[]`; either `a` is a refuted doc claim and `b` verified code, or the two state opposite orders of precedence, or both are verified and the conflict check called them a conflict
- `brokenLinks`: `{ repo: string, file: string, line: number, link: string, path: string, found: string | null }[]`, the doc links that point to no file
- `wrong`: `{ repo: string, was: Claim, now: Claim }[]`
