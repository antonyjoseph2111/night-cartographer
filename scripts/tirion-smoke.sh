#!/usr/bin/env bash
# Tirion smoke test: one real headless Tirion run, as a journaled saga step, in a throwaway git
# worktree of this repo, with the task "add a comment to README.md". Prints the step result
# (session_id, exit_classification, final_text) and the diff Tirion left. The worktree is removed
# on exit. Needs the `google` provider profile configured in Tirion (this makes a real model call).
set -euo pipefail
cd "$(dirname "$0")/.."

WORK="$(mktemp -d "${TMPDIR:-/tmp}/tirion-smoke.XXXXXX")"
WT="$WORK/worktree"
cleanup() { git worktree remove --force "$WT" >/dev/null 2>&1 || true; }
trap cleanup EXIT

echo "== build"
npm run --silent build

echo "== throwaway worktree at $WT (detached at $(git rev-parse --short HEAD))"
git worktree add --quiet --detach "$WT" HEAD
printf 'add a comment to README.md\n' > "$WORK/task.md"

echo "== tirion run (timeout 1200 s)"
status=0
node dist/tirion-smoke.js --worktree "$WT" --prompt-file "$WORK/task.md" --state "$WORK/state" || status=$?

echo "== diff left in the worktree"
git -C "$WT" status --short
git -C "$WT" --no-pager diff -- README.md

if [[ $status -eq 0 ]]; then echo "SMOKE OK"; else echo "SMOKE FAILED"; fi
exit "$status"
