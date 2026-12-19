#!/usr/bin/env bash
# Pull-the-plug drill: start the worker with the echo-steps demo job, kill -9 it mid-job,
# restart it, wait for it to finish, then check every step's side effect happened exactly once.
# Prints PASS or FAIL and exits 0 or 1.
set -euo pipefail
cd "$(dirname "$0")/.."

STEP_MS="${STEP_MS:-2000}"
JOB_ID="demo-$(date +%s)"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/pull-the-plug.XXXXXX")"
DATA="$WORK/data"
LOG="$WORK/effects.jsonl"
WORKER=(node dist/worker.js --data "$DATA" --log "$LOG" --step-ms "$STEP_MS" --demo-job "$JOB_ID" --exit-when-idle)

effects() { if [[ -f "$LOG" ]]; then wc -l < "$LOG" | tr -d ' '; else echo 0; fi; }

echo "== build"
npm run --silent build

echo "== start worker 1 (job $JOB_ID, ${STEP_MS}ms per step, data in $WORK)"
"${WORKER[@]}" > "$WORK/worker1.out" 2>&1 &
PID=$!

deadline=$((SECONDS + 60))
until (( $(effects) >= 2 )); do
  if ! kill -0 "$PID" 2>/dev/null; then echo "worker 1 exited before the kill"; cat "$WORK/worker1.out"; echo FAIL; exit 1; fi
  if (( SECONDS > deadline )); then echo "timed out waiting for worker 1"; echo FAIL; exit 1; fi
  sleep 0.1
done
sleep "$(awk "BEGIN { print $STEP_MS / 2000 }")"   # halfway through the next step

kill -9 "$PID"
wait "$PID" 2>/dev/null || true
echo "== kill -9 worker 1 after $(effects) of 5 effects"
sed 's/^/   worker 1: /' "$WORK/worker1.out"

echo "== restart worker"
timeout 120 "${WORKER[@]}" > "$WORK/worker2.out" 2>&1 || { echo "worker 2 failed"; cat "$WORK/worker2.out"; echo FAIL; exit 1; }
sed 's/^/   worker 2: /' "$WORK/worker2.out"

echo "== check"
node dist/check-run.js --data "$DATA" --log "$LOG" --job "$JOB_ID"
