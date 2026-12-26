#!/bin/sh
set -eu

if [ "$#" -eq 0 ]; then
  echo "usage: paseo-notify-restic <restic backup arguments...>" >&2
  exit 2
fi

run_key=${RESTIC_RUN_KEY:-restic-$(date +%s)-$$}
case "$run_key" in
  ''|*[!A-Za-z0-9._-]*)
    echo "RESTIC_RUN_KEY may contain only letters, digits, dot, underscore, and hyphen" >&2
    exit 2
    ;;
esac
if [ "${#run_key}" -gt 112 ]; then
  echo "RESTIC_RUN_KEY must be at most 112 characters" >&2
  exit 2
fi

notify_url=${PASEO_NOTIFY_URL:-http://notify:6766/v1/notifications}
curl_config=${PASEO_NOTIFY_CURL_CONFIG:-/run/secrets/restic.curl}
if restic backup "$@" >/dev/null 2>&1; then
  backup_status=0
  event_key="restic-$run_key-success"
  payload=$(printf '{"eventKey":"%s","title":"Restic backup completed","body":"**Backup succeeded**\\n\\n- Run key: `%s`","silent":true,"severity":"info"}' "$event_key" "$run_key")
else
  backup_status=$?
  event_key="restic-$run_key-failure"
  payload=$(printf '{"eventKey":"%s","title":"Restic backup failed","body":"**Backup failed**\\n\\n- Run key: `%s`\\n- Exit status: `%s`","severity":"error"}' "$event_key" "$run_key" "$backup_status")
fi

if curl --silent --show-error --fail-with-body \
  --config "$curl_config" \
  --header 'Content-Type: application/json' \
  --data-binary "$payload" \
  "$notify_url"; then
  notify_status=0
  printf '\nPaseo Notify accepted eventKey=%s\n' "$event_key"
else
  notify_status=$?
fi
if [ "$backup_status" -ne 0 ]; then
  exit "$backup_status"
fi
if [ "$notify_status" -ne 0 ]; then
  exit "$notify_status"
fi
exit "$backup_status"
