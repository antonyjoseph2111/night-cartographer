#!/usr/bin/env bash
# Verifies the hash-chained run-log.jsonl (>= 6h span by default) and every store it relies on:
# Omega durable run store, work queue JSONL, saga journal, omega trace log, and budget ledger.
# Usage: scripts/verify-log.sh [--data <dir>] [--run-store <path>] [--min-hours <n>]
set -euo pipefail
cd "$(dirname "$0")/.."

DATA_DIR="${NIGHTSHIFT_DATA_DIR:-data}"
EXTRA_ARGS=()

if [[ $# -gt 0 && "${1:-}" != --* ]]; then
  DATA_DIR="$1"
  shift
fi

HAS_DATA=0
for arg in "$@"; do
  if [[ "$arg" == "--data" ]]; then HAS_DATA=1; fi
done

if [[ $HAS_DATA -eq 0 ]]; then
  EXTRA_ARGS=(--data "$DATA_DIR" "$@")
else
  EXTRA_ARGS=("$@")
fi

if [[ ! -f dist/verify-log.js ]]; then
  npm run --silent build
fi

node dist/verify-log.js "${EXTRA_ARGS[@]}"
