#!/usr/bin/env bash
# Fake tirion for unit tests: no model calls. FAKE_TIRION_MODE picks the behaviour:
#   success  edit README.md in --cd, print a success result, exit 0
#   conn     print a connection-lost result, exit 75
#   flaky    exit 75 for the first FAKE_TIRION_FAIL_TIMES runs (count in FAKE_TIRION_COUNTER), then succeed
#   failure  print a failure result, exit 1
#   garbage  print non-JSON, exit 0
#   nosession print a success result without session_id, exit 0
#   hang     start a child `sleep` (pid to FAKE_TIRION_CHILD_PID) and wait forever
# FAKE_TIRION_ARGS, when set, receives the arguments one per line.
set -u
if [[ -n "${FAKE_TIRION_ARGS:-}" ]]; then printf '%s\n' "$@" > "$FAKE_TIRION_ARGS"; fi
cd_dir=""
while (($#)); do
  if [[ $1 == --cd ]]; then cd_dir=${2:-}; fi
  shift
done
mode=${FAKE_TIRION_MODE:-success}
if [[ $mode == flaky ]]; then
  n=$(cat "$FAKE_TIRION_COUNTER" 2>/dev/null || echo 0)
  n=$((n + 1))
  echo "$n" > "$FAKE_TIRION_COUNTER"
  if ((n <= ${FAKE_TIRION_FAIL_TIMES:-1})); then mode=conn; else mode=success; fi
fi
case $mode in
  success)
    if [[ -n $cd_dir ]]; then echo "<!-- edited by fake tirion -->" >> "$cd_dir/README.md"; fi
    echo 'progress line that is not JSON'
    echo '{"schema_version":1,"outcome":{"status":"succeeded"},"exit_code":0,"exit_classification":"success","session_id":"sess_fake1234","final_text":"Added a comment."}'
    exit 0 ;;
  conn)
    echo '{"schema_version":1,"outcome":{"status":"failed"},"exit_code":75,"exit_classification":"connection_lost","error":"provider unreachable"}'
    exit 75 ;;
  failure)
    echo '{"schema_version":1,"outcome":{"status":"failed"},"exit_code":1,"exit_classification":"failure","error":"model refused"}'
    exit 1 ;;
  garbage)
    echo 'not json'
    exit 0 ;;
  nosession)
    echo '{"schema_version":1,"exit_code":0,"exit_classification":"success"}'
    exit 0 ;;
  hang)
    sleep 300 &
    echo $! > "$FAKE_TIRION_CHILD_PID"
    wait ;;
esac
