#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF'
Usage:
  health-report.sh --self-test
  health-report.sh --collect [--run-id ID]
  health-report.sh --used-percent N --latency-ms N [--run-id ID]

Collection reads the container root filesystem and cgroup v2 limits/counters.
It does not inspect host identity, mounts, or the Docker socket. Routine reports
are silent; warnings and critical reports push. Critical reports request a
confirmation-gated Paseo conversation; this script never starts one.
EOF
}

fail() {
  printf 'error: %s\n' "$1" >&2
  exit 2
}

severity_for() {
  local used_percent=$((10#$1)) latency_ms=${2:-} memory_percent=${3:-} cpu_percent=${4:-}
  local metric
  local critical=false warning=false
  for metric in "$used_percent" "$memory_percent" "$cpu_percent"; do
    [[ -n $metric ]] || continue
    metric=$((10#$metric))
    (( metric >= 90 )) && critical=true
    (( metric >= 80 )) && warning=true
  done
  if [[ -n $latency_ms ]]; then
    latency_ms=$((10#$latency_ms))
    (( latency_ms >= 1500 )) && critical=true
    (( latency_ms >= 500 )) && warning=true
  fi
  if [[ $critical == true ]]; then
    printf 'critical'
  elif [[ $warning == true ]]; then
    printf 'warning'
  else
    printf 'info'
  fi
}

delivery_for() {
  case "$1" in
    info) printf 'true details\n' ;;
    warning) printf 'false details\n' ;;
    critical) printf 'false conversation\n' ;;
    *) return 2 ;;
  esac
}

self_test() {
  local label used latency expected actual failures=0
  while IFS=' ' read -r label used latency expected; do
    [[ -n "$label" ]] || continue
    actual=$(severity_for "$used" "$latency")
    if [[ "$actual" == "$expected" ]]; then
      printf 'ok %s: %s%% used, %sms -> %s\n' "$label" "$used" "$latency" "$actual"
    else
      printf 'not ok %s: expected %s, got %s\n' "$label" "$expected" "$actual" >&2
      failures=$((failures + 1))
    fi
  done <<'CASES'
below-warning-disk 79 0 info
warning-disk-boundary 80 0 warning
below-critical-disk 89 0 warning
critical-disk-boundary 90 0 critical
below-warning-latency 0 499 info
warning-latency-boundary 0 500 warning
below-critical-latency 0 1499 warning
critical-latency-boundary 0 1500 critical
critical-outranks-warning 80 1500 critical
leading-zero-warning 0080 0 warning
leading-zero-critical 0090 0 critical
CASES
  while IFS='|' read -r label expected; do
    [[ -n "$label" ]] || continue
    actual=$(delivery_for "$label")
    if [[ "$actual" == "$expected" ]]; then
      printf 'ok delivery %s -> %s\n' "$label" "$actual"
    else
      printf 'not ok delivery %s: expected %s, got %s\n' "$label" "$expected" "$actual" >&2
      failures=$((failures + 1))
    fi
  done <<'DELIVERY_CASES'
info|true details
warning|false details
critical|false conversation
DELIVERY_CASES
  (( failures == 0 )) || return 1
  printf '11 threshold and 3 delivery cases passed\n'
}

if [[ ${1:-} == --self-test ]]; then
  [[ $# == 1 ]] || fail '--self-test takes no other arguments'
  self_test
  exit
fi

used_percent=''
latency_ms=''
memory_percent=''
cpu_percent=''
collect=false
run_id="$(date -u +%Y%m%dT%H%M%SZ)-$$"
while (($#)); do
  case "$1" in
    --collect) collect=true; shift ;;
    --used-percent)
      (($# >= 2)) || fail '--used-percent needs a value'
      used_percent=$2; shift 2 ;;
    --latency-ms)
      (($# >= 2)) || fail '--latency-ms needs a value'
      latency_ms=$2; shift 2 ;;
    --run-id)
      (($# >= 2)) || fail '--run-id needs a value'
      run_id=$2; shift 2 ;;
    -h|--help) usage; exit ;;
    *) fail "unknown option: $1" ;;
  esac
done

if [[ $collect == true ]]; then
  [[ -z $used_percent && -z $latency_ms ]] || fail '--collect cannot be combined with synthetic metric inputs'
  used_percent=$(df -P / | awk 'NR == 2 { sub(/%$/, "", $5); print $5 }')
  [[ $used_percent =~ ^[0-9]+$ ]] || fail 'could not collect container root filesystem usage'
  if [[ -r /sys/fs/cgroup/memory.max && -r /sys/fs/cgroup/memory.current ]]; then
    read -r memory_limit < /sys/fs/cgroup/memory.max
    read -r memory_current < /sys/fs/cgroup/memory.current
    if [[ $memory_limit =~ ^[0-9]+$ && $memory_current =~ ^[0-9]+$ ]] && (( 10#$memory_limit > 0 )); then
      memory_percent=$(( (10#$memory_current * 100 + 10#$memory_limit - 1) / 10#$memory_limit ))
      (( memory_percent <= 100 )) || memory_percent=100
    fi
  fi
  if [[ -r /sys/fs/cgroup/cpu.max && -r /sys/fs/cgroup/cpu.stat ]]; then
    read -r cpu_quota cpu_period < /sys/fs/cgroup/cpu.max
    if [[ $cpu_quota =~ ^[0-9]+$ && $cpu_period =~ ^[0-9]+$ ]] && (( 10#$cpu_quota > 0 && 10#$cpu_period > 0 )); then
      cpu_before=$(awk '$1 == "usage_usec" { print $2 }' /sys/fs/cgroup/cpu.stat)
      sleep 1
      cpu_after=$(awk '$1 == "usage_usec" { print $2 }' /sys/fs/cgroup/cpu.stat)
      if [[ $cpu_before =~ ^[0-9]+$ && $cpu_after =~ ^[0-9]+$ ]] && (( 10#$cpu_after >= 10#$cpu_before )); then
        cpu_delta=$((10#$cpu_after - 10#$cpu_before))
        cpu_percent=$(( cpu_delta * 10#$cpu_period * 100 / 1000000 / 10#$cpu_quota ))
        (( cpu_percent <= 100 )) || cpu_percent=100
      fi
    fi
  fi
elif [[ -z $used_percent || -z $latency_ms ]]; then
  fail 'provide both --used-percent and --latency-ms, or use --collect'
fi

[[ $used_percent =~ ^[0-9]{1,10}$ ]] || fail '--used-percent must be an integer from 0 to 100'
(( 10#$used_percent <= 100 )) || fail '--used-percent must be an integer from 0 to 100'
if [[ -n $latency_ms ]]; then
  [[ $latency_ms =~ ^[0-9]{1,10}$ ]] || fail '--latency-ms must be a non-negative integer'
  latency_ms=$((10#$latency_ms))
fi
used_percent=$((10#$used_percent))
[[ $run_id =~ ^[A-Za-z0-9._-]{1,48}$ ]] || fail '--run-id may contain only letters, digits, dot, underscore, and hyphen (1-48 characters)'

severity=$(severity_for "$used_percent" "$latency_ms" "$memory_percent" "$cpu_percent")
read -r silent click_behavior < <(delivery_for "$severity")
title="Shell health report: ${severity}"
latency_display=n/a
memory_display=n/a
cpu_display=n/a
[[ -z $latency_ms ]] || latency_display="$latency_ms ms"
[[ -z $memory_percent ]] || memory_display="$memory_percent%"
[[ -z $cpu_percent ]] || cpu_display="$cpu_percent%"
body=$(printf '# Container health report\n\n| Check | Result |\n| --- | ---: |\n| Root filesystem used | %s%% |\n| Response latency | %s |\n| Cgroup memory used | %s |\n| Cgroup CPU allocation used | %s |\n| Severity | **%s** |\n' \
  "$used_percent" "$latency_display" "$memory_display" "$cpu_display" "$severity")

payload=$(printf '{"eventKey":"shell-health-%s","title":"%s","body":"%s","severity":"%s","silent":%s,"clickBehavior":"%s"}' \
  "$run_id" "$title" "${body//$'\n'/\\n}" "$severity" \
  "$silent" "$click_behavior")

notify_dir=${PASEO_HOME:-$HOME/.paseo}/paseo-notify
curl_config=$notify_dir/shell.curl
notify_url=${PASEO_NOTIFY_URL:-http://127.0.0.1:6766/v1/notifications}
[[ $notify_url == */v1/notifications ]] || fail 'PASEO_NOTIFY_URL must include /v1/notifications'

if command -v curl >/dev/null 2>&1; then
  [[ -r $curl_config ]] || fail "curl credentials config is not readable: $curl_config"
  curl --silent --show-error --fail-with-body --config "$curl_config" \
    --request POST "$notify_url" \
    --header 'Content-Type: application/json' --data-binary "$payload"
  printf '\n'
else
  token_file=$notify_dir/shell.token
  [[ -r $token_file ]] || fail 'curl is unavailable and shell.token is not readable'
  printf '%s' "$payload" | node -e '
    const fs = require("node:fs");
    const [url, tokenPath] = process.argv.slice(1);
    fetch(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${fs.readFileSync(tokenPath, "utf8").trim()}`,
        "content-type": "application/json",
      },
      body: fs.readFileSync(0, "utf8"),
    }).then(async response => {
      process.stdout.write(await response.text() + "\n");
      if (!response.ok) process.exitCode = 1;
    }).catch(error => {
      process.stderr.write(`request failed: ${error.message}\n`);
      process.exitCode = 1;
    });
  ' "$notify_url" "$token_file"
fi
