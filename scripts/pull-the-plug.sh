#!/usr/bin/env bash
# Pull-the-plug drill: first queue a tirion job that hits a usage limit (fake tirion), so a limited
# job waits in the queue throughout. Then start the worker with the echo-steps demo job, kill -9 it
# mid-job, restart it, wait for it to finish, then check every step's side effect happened exactly
# once and the limited job is still waiting (queued, no attempt used, not failed).
# Prints PASS or FAIL and exits 0 or 1.
set -euo pipefail
cd "$(dirname "$0")/.."

STEP_MS="${STEP_MS:-2000}"
JOB_ID="demo-$(date +%s)"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/pull-the-plug.XXXXXX")"
DATA="$WORK/data"
LOG="$WORK/effects.jsonl"
LIMITED_ID="limited-$(date +%s)"
LIMITED_JOB="$WORK/limited-job.json"
mkdir -p "$WORK/worktree"
echo "fix it" > "$WORK/task.md"
printf '{"type":"tirion","repo":"demo","step_id":"%s","payload":{"agent":"fixer","worktree":"%s","prompt_file":"%s"}}\n' \
  "$LIMITED_ID" "$WORK/worktree" "$WORK/task.md" > "$LIMITED_JOB"
# Every tirion run in this drill hits a usage limit.
export FAKE_TIRION_MODE=limited
# Omega's durable-run store key lives here, so the drill leaves nothing outside $WORK.
export OMEGA_HOME="${OMEGA_HOME:-$WORK/omega}"
TIRION=(--tirion-bin "$PWD/test/fixtures/fake-tirion.sh")
WORKER=(node dist/worker.js --data "$DATA" --log "$LOG" --step-ms "$STEP_MS" --demo-job "$JOB_ID" --exit-when-idle "${TIRION[@]}")

effects() { if [[ -f "$LOG" ]]; then wc -l < "$LOG" | tr -d ' '; else echo 0; fi; }

echo "== build"
npm run --silent build

echo "== worker 0: tirion job $LIMITED_ID hits a usage limit and goes back to the queue"
timeout 60 node dist/worker.js --data "$DATA" --log "$LOG" --job "$LIMITED_JOB" --exit-when-idle "${TIRION[@]}" > "$WORK/worker0.out" 2>&1 \
  || { echo "worker 0 failed"; cat "$WORK/worker0.out"; echo FAIL; exit 1; }
sed 's/^/   worker 0: /' "$WORK/worker0.out"
grep -q "job $LIMITED_ID limited" "$WORK/worker0.out" || { echo "worker 0 did not report the limit"; echo FAIL; exit 1; }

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
# worker 2 must continue worker 1's Omega durable run, not start a second one
grep -q "recovered stale durable run" "$WORK/worker2.out" || { echo "worker 2 did not recover the durable run"; echo FAIL; exit 1; }

echo "== check"
node dist/check-run.js --data "$DATA" --log "$LOG" --job "$JOB_ID" --limited-job "$LIMITED_ID"
