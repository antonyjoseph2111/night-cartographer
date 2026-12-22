# Night Cartographer

Every night, agents re-check your codebase and onboarding docs, catch bugs where modules disagree, and verify every fix with tests and SonarQube — anything they can't verify goes to a human.

## Trust contract

- **Never touches `main` and never merges.** Fixes push branches and open PRs on the configured fork only (`owner/repo === fork` is enforced before every push).
- **Agents can't overrule themselves.** Refuted docs, contradictions, and ambiguous fixes go to **"For you to decide"**, and the fixer can return a structured `needs_human` escalation instead of guessing.
- **Deterministic guardrails before any push.** The change guard rejects diffs that touch protected paths (`issues.exclude`, `.github/`, lockfiles, SonarQube config), add suppressions (`NOSONAR`, `eslint-disable`, `oxlint-disable`, `biome-ignore`, `@ts-ignore`, `@ts-nocheck`, or `@ts-expect-error` outside tests), delete/rename/skip tests, or drop assertions (`expect(...)`, `assert(...)`).
- **Two independent checks on every fix.** Repo-scoped test suites and typechecks verify functional behavior, and the SonarQube Cloud PR Quality Gate enforces the configured code-quality and security profile before a PR stays open.
- **Effectively-once observable side effects.** Omega durable runs, journaled sagas, idempotency keys, and **reconcile-before-retry** (checking for an existing open PR before creating one, and marker-deduping closing comments) prevent duplicate PRs and comments across crashes and restarts.
- **Bounded spend and retries.** Hard caps for Tirion runs, fallback-model runs, map runs, repair rounds, and concurrent in-flight PRs are set before the run in `nightshift.yaml`.
- **Credential isolation.** Service tokens (`GITHUB_TOKEN`, `SONAR_TOKEN`), `DISCORD_WEBHOOK_URL`, `OMEGA_HOME`, and orchestrator config variables are stripped from Tirion's child-process environment via `tirionEnv()`, and each run executes in its own isolated git worktree and process group.
- **Tamper-evident run record & bound report.** Every step, worker event, and startup `run-manifest` (Node version, config SHA-256, Omega version, repo targets, and budgets) is appended to a SHA-256 hash-chained `run-log.jsonl`. Verified across all 6 stores by `nightshift verify-log`, with the final chain hash embedded in `morning-<date>.json` (`runLogHash`).
- **Deterministic morning report.** Metrics, outcomes, restarts, limit waits, and claims are computed deterministically into Markdown and `nightshift.morning-report/v1` JSON ([docs/morning-report-schema.md](docs/morning-report-schema.md)). The optional LLM opener receives only count/outcome summaries.

## Architecture

- **Control plane (`src/worker/`, `src/saga/`, `src/jobs/`):** `@future-agi/omega-core` durable runs (`DurableRunController` + `DurableRunWorker`), persistent JSONL work queue with lease heartbeats and step-progress stall tracking, and journaled saga steps with crash recovery compensation.
- **Sonar-fix gatekeeper (`src/gatekeeper/`, `src/sonar/`, `src/github/`):** Sweeps SonarQube issues, runs Tirion in an isolated git worktree, enforces the change guard (including assertion-retention and locked proof-test helpers), runs package-scoped tests/typechecks, opens or reuses a fork PR, polls the SonarQube PR quality gate, repairs up to `max_repair_rounds`, and closes rejected PRs while keeping the branch for review.
- **Read-only Mapper, Verifier & Cross-checker (`src/map/`):** Periodically inspects configured docs and modules in read-only `--mode ask` worktrees (restoring and discarding any unexpected edits), verifies citations and plain-code facts pinned to the inspected commit `sha`, checks dead doc links, and flags contradictions and opposite precedence.
- **Morning report & verification (`src/report/`, `src/verify/`):** Generates `morning-<date>.md`, `morning-<date>.json` (bound to `runLogHash` and `manifest`), and `onboarding.md`, and verifies hash-chain integrity and all 6 Omega/nightshift stores.

## Verify in 30 seconds (for judges)

| Check | Command / Link |
|---|---|
| **Pull-the-plug crash recovery** | `./scripts/pull-the-plug.sh` — kills the worker mid-job, restarts, asserts `PASS` with zero duplicate side effects |
| **Tamper-evident 6h+ log & Omega stores** | `./scripts/verify-log.sh --data data --run-store .omega/runs.json --min-hours 6` |
| **Single journaled Tirion step** | `./scripts/tirion-smoke.sh` |
| **Deterministic morning report** | `nightshift report --data data` → `morning-<date>.md`, `morning-<date>.json` (linked via `runLogHash`), `onboarding.md` |
| **Built with** | **Tirion** (coding/audit agent) + **Omega** (`@future-agi/omega-core` durable runs, work queue, sagas, subagent supervisor) + **SonarQube Cloud** |

## CLI commands

```bash
nightshift preflight    # Check env vars, Tirion profiles, SonarQube, GitHub, repo tests, OMEGA_HOME, disk
nightshift worker       # Run the durable queue worker (supports --run-hours, --sweep, --report)
nightshift report       # Generate the morning report (Markdown + JSON + onboarding.md)
nightshift verify-log   # Verify hash-chained run log (>= 6h default) and all 6 Omega/nightshift stores
nightshift check-run    # Verify a demo/limited job run
nightshift tirion-smoke # Run one journaled Tirion smoke step
```

## Development

```bash
npm ci
npm run typecheck
npm run build
npm run test:coverage
```

See [AGENTS.md](AGENTS.md) for repository conventions and `.env.example` for environment variables (never commit or print `.env`).

### Operational scripts (Linux/bash)

- `scripts/start-night.sh` — runs preflight, schedules an Omega durable run, and starts the detached worker under `systemd-inhibit`
- `scripts/stop-night.sh` — stops a running worker
- `scripts/pull-the-plug.sh` — kills the worker mid-job and checks recovery and side-effect integrity
- `scripts/verify-log.sh` — verifies `run-log.jsonl` and all Omega/nightshift stores
- `scripts/tirion-smoke.sh` — runs a single journaled Tirion smoke step

## License

MIT
