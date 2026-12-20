#!/usr/bin/env bash
# Stops a detached nightshift worker started by scripts/start-night.sh.
set -euo pipefail
cd "$(dirname "$0")/.."

DATA_DIR="${NIGHTSHIFT_DATA_DIR:-data}"
PID_FILE="${NIGHTSHIFT_PID_FILE:-$DATA_DIR/nightshift.pid}"

if [[ ! -f "$PID_FILE" ]]; then
  echo "nightshift is not running (no pid file at $PID_FILE)"
  exit 0
fi

PID="$(tr -d '[:space:]' < "$PID_FILE")"
if [[ -z "$PID" ]] || ! kill -0 "$PID" 2>/dev/null; then
  echo "stale pid file removed ($PID_FILE)"
  rm -f "$PID_FILE"
  exit 0
fi

echo "stopping nightshift (PID/PGID $PID)"
kill -TERM -- "-$PID" 2>/dev/null || kill -TERM "$PID" 2>/dev/null || true

deadline=$((SECONDS + 15))
while kill -0 "$PID" 2>/dev/null; do
  if (( SECONDS >= deadline )); then
    echo "still running after 15s; sending SIGKILL"
    kill -KILL -- "-$PID" 2>/dev/null || kill -KILL "$PID" 2>/dev/null || true
    break
  fi
  sleep 0.2
done

rm -f "$PID_FILE"
echo "nightshift stopped"
