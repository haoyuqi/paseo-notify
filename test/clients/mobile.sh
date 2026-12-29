#!/usr/bin/env bash
set -euo pipefail

export MAESTRO_CLI_NO_ANALYTICS=1

case "$1" in
  android)
    port="${PASEO_NOTIFY_TEST_ENDPOINT##*:}"
    debug_dir="${PASEO_NOTIFY_MAESTRO_DEBUG_DIR:-${RUNNER_TEMP:-/tmp}/maestro-debug}"
    mkdir -p "$debug_dir"
    maestro_log="$(mktemp "${RUNNER_TEMP:-/tmp}/paseo-notify-maestro.XXXXXX.log")"
    adb reverse "tcp:$port" "tcp:$port"
    cleanup() {
      rm -f -- "$maestro_log"
      adb reverse --remove "tcp:$port" >/dev/null 2>&1 || true
    }
    trap cleanup EXIT
    ;;
  *) exit 2 ;;
esac

prepare_android_screen() {
  adb shell svc power stayon true >/dev/null 2>&1 || true
  adb shell input keyevent KEYCODE_WAKEUP >/dev/null 2>&1 || true
  adb shell wm dismiss-keyguard >/dev/null 2>&1 || true
  adb shell am broadcast -a android.intent.action.CLOSE_SYSTEM_DIALOGS >/dev/null 2>&1 || true
  adb shell input keyevent KEYCODE_HOME >/dev/null 2>&1 || true
}

dump_android_diagnostics() {
  echo "::group::Android diagnostics ($1)"
  adb shell dumpsys window 2>/dev/null | grep -E 'mCurrentFocus|mFocusedApp|mDreamingLockscreen|isStatusBarKeyguard' || true
  adb logcat -d -t 200 2>/dev/null | grep -E 'AndroidRuntime|FATAL EXCEPTION|ReactNativeJS|ANR in |ActivityManager.*sh\.paseo' | tail -n 60 || true
  echo "::endgroup::"
}

run_maestro() {
  local attempt="$1"
  local status=0
  : > "$maestro_log"
  maestro test \
    --debug-output "$debug_dir/attempt-$attempt" \
    -e DAEMON_ENDPOINT="$PASEO_NOTIFY_TEST_ENDPOINT" \
    test/clients/mobile.yaml 2>&1 | tee "$maestro_log" || status=$?
  return "$status"
}

prepare_android_screen
if run_maestro 1; then
  exit 0
fi

dump_android_diagnostics "attempt 1"
if grep -qE 'welcome-connect-manually|welcome-direct-connection' "$maestro_log" && ! grep -q 'direct-host-submit' "$maestro_log"; then
  echo "Retrying Maestro once after pre-connection welcome screen timeout..."
  adb shell am force-stop sh.paseo >/dev/null 2>&1 || true
  prepare_android_screen
  sleep 2
  if run_maestro 2; then
    exit 0
  fi
  dump_android_diagnostics "attempt 2"
fi

exit 1
