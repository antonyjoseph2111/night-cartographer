#!/usr/bin/env bash
# Runs preflight, schedules tonight's durable run with Omega (.omega/runs.json), and starts the
# nightshift worker detached under systemd-inhibit so the laptop stays awake and closing the terminal
# does not stop the run. Writes worker output to a log file and its PID/PGID to a pid file.
set -euo pipefail
cd "$(dirname "$0")/.."

# Load .env silently if present (never print its contents).
if [[ -f .env ]]; then
  set -a
  # shellcheck disable=SC1091
  . ./.env
  set +a
fi

DATA_DIR="${NIGHTSHIFT_DATA_DIR:-data}"
CONFIG_PATH="${NIGHTSHIFT_CONFIG:-nightshift.yaml}"
RUN_STORE="${OMEGA_RUN_STORE:-.omega/runs.json}"
OUTPUT_LOG="${NIGHTSHIFT_OUTPUT_LOG:-$DATA_DIR/worker.out}"
PID_FILE="${NIGHTSHIFT_PID_FILE:-$DATA_DIR/nightshift.pid}"
AGENT_FILE="${NIGHTSHIFT_OMEGA_AGENT:-omega.agent.json}"
# How long the night lasts. Restarting an unfinished night keeps its first deadline ($DATA_DIR/night.json).
RUN_HOURS="${NIGHTSHIFT_RUN_HOURS:-7}"

mkdir -p "$DATA_DIR" "$(dirname "$OUTPUT_LOG")" "$(dirname "$PID_FILE")" "$(dirname "$RUN_STORE")"

if [[ -f "$PID_FILE" ]]; then
  OLD_PID="$(tr -d '[:space:]' < "$PID_FILE")"
  if [[ -n "$OLD_PID" ]] && kill -0 "$OLD_PID" 2>/dev/null; then
    echo "nightshift worker is already running (PID $OLD_PID, pid file $PID_FILE)" >&2
    exit 1
  fi
  rm -f "$PID_FILE"
fi

command -v systemd-inhibit >/dev/null 2>&1 || { echo "systemd-inhibit not found" >&2; exit 1; }
command -v omega >/dev/null 2>&1 || { echo "omega CLI not found" >&2; exit 1; }

npm run --silent build

echo "== preflight"
node dist/preflight.js --config "$CONFIG_PATH" --data "$DATA_DIR"

echo "== registering durable run with Omega ($RUN_STORE)"
HAS_LIVE_RUN=0
if [[ -f "$RUN_STORE" ]]; then
  if omega runs list --run-store "$RUN_STORE" --status queued --json | grep -q '"nightshift-worker"' || \
     omega runs list --run-store "$RUN_STORE" --status running --json | grep -q '"nightshift-worker"'; then
    HAS_LIVE_RUN=1
  fi
fi
if [[ $HAS_LIVE_RUN -eq 0 ]]; then
  omega durable-task due-run \
    --spec "$AGENT_FILE" \
    --schedule-id nightshift-nightly \
    --task-id nightshift-run \
    --cadence daily \
    --run-store "$RUN_STORE" \
    --json >> "$OUTPUT_LOG" 2>&1
fi

echo "== starting detached worker under systemd-inhibit"
setsid nohup systemd-inhibit \
  --what=idle:sleep:handle-lid-switch \
  --who=nightshift \
  --why="Unattended overnight nightshift run" \
  --mode=block \
  node dist/worker.js \
    --data "$DATA_DIR" \
    --config "$CONFIG_PATH" \
    --run-store "$RUN_STORE" \
    --sweep all \
    --report \
    --run-hours "$RUN_HOURS" \
    >> "$OUTPUT_LOG" 2>&1 < /dev/null &
PID=$!
echo "$PID" > "$PID_FILE"

sleep 1
if ! kill -0 "$PID" 2>/dev/null; then
  echo "nightshift worker exited immediately; last lines of $OUTPUT_LOG:" >&2
  tail -n 30 "$OUTPUT_LOG" >&2 || true
  rm -f "$PID_FILE"
  exit 1
fi

echo "nightshift started (PID $PID)"
echo "  pid file:  $PID_FILE"
echo "  output:    $OUTPUT_LOG"
echo "  run store: $RUN_STORE (check with: omega runs list --run-store $RUN_STORE)"
