# Custom shell disk usage alert

[All examples](README.md) · [简体中文](shell.zh-CN.md)

## Scenario

A scheduled health check should warn when the root filesystem reaches 80% usage and stay quiet below that threshold.

## Example request

[Caller setup](README.md#connect-a-caller) · [Full response example](README.md#what-the-caller-receives)

1. Use the [script configuration](callers/shell.json) and set `NOTIFY_URL` and `NOTIFY_CURL`. Paste this code into your health check.
2. The script reads usage from `df -P /` by default. Override the reading with `USED_PERCENT` to exercise the threshold without filling a disk.

```sh
notify() {
  curl -fsS --max-time 30 -K "$NOTIFY_CURL" -H 'Content-Type: application/json' --data-binary @- "$NOTIFY_URL"
}

used=${USED_PERCENT:-$(df -P / | awk 'NR == 2 { sub(/%$/, "", $5); print $5 }')}
case "$used" in ''|*[!0-9]*) exit 1 ;; esac
if [ "$used" -ge 80 ]; then
  notify <<JSON
{"title":"Disk usage","body":"Disk is $used% full.","severity":"warning","silent":false}
JSON
fi
```

## Test and verify

For a script named `disk.sh`, run `USED_PERCENT=79 sh disk.sh` to verify that no request is sent. Run `USED_PERCENT=85 sh disk.sh` to get `201 Created` with `status: accepted` and this push.

> **Disk usage**
>
> Disk is 85% full.

The Inbox gains a `warning` event. The request sets `silent: false` to override the template’s silent default. Leave the override variable unset for scheduled runs. Every run at or above the threshold submits a notification.
