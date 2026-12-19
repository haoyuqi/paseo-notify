#!/usr/bin/env bash
set -euo pipefail

case "$1" in
  android)
    port="${PASEO_NOTIFY_TEST_ENDPOINT##*:}"
    adb reverse "tcp:$port" "tcp:$port"
    trap 'adb reverse --remove "tcp:$port"' EXIT
    ;;
  ios) ;;
  *) exit 2 ;;
esac
maestro test -e DAEMON_ENDPOINT="$PASEO_NOTIFY_TEST_ENDPOINT" test/clients/mobile.yaml
