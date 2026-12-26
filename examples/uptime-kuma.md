# Uptime Kuma outage and recovery

[All examples](README.md) · [简体中文](uptime-kuma.zh-CN.md)

## Scenario

An online store needs one alert when its health check fails and another when it recovers. The two records make it easy to compare the transitions.

## Example request

[Caller setup](README.md#connect-a-caller) · [Full response example](README.md#what-the-caller-receives)

1. Use the [monitor configuration](callers/uptime-kuma.json). Under **Settings → Notifications**, add a Webhook. Enter the actual value of `NOTIFY_URL` and select the **JSON** body preset.
2. Enter `{"Authorization":"Bearer <token>"}` in Additional Headers with the monitor’s raw token. Save, edit the **Store** monitor, enable this notification and save the monitor.
3. Simulate an outage and recovery on a test monitor. Keep the default payload so the plugin can distinguish events by monitor ID, heartbeat status and time. Here are the relevant fields during an outage.

```json
{
  "monitor": {"id": 7, "name": "Store"},
  "heartbeat": {"status": 0, "time": "2026-12-15 01:30:00"},
  "msg": "Store is down."
}
```

## Test and verify

Each new event returns `201 Created` with `status: accepted`. With the sample `msg`, the outage push looks like this.

> **Store**
>
> Store is down.

Recovery sends a new heartbeat with `status: 1` and a new `time`. If `msg` is “Store is up.”, the next push reads **Store** / “Store is up.” The Inbox retains both the outage (`error`) and recovery (`info`).
