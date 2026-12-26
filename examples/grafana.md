# Grafana alert investigation

[All examples](README.md) · [简体中文](grafana.zh-CN.md)

## Scenario

When CPU usage hits 95%, the on-call engineer reviews the alert and decides whether to involve an Agent. Alert details must stay off the lock screen.

## Example request

[Caller setup](README.md#connect-a-caller) · [Full response example](README.md#what-the-caller-receives)

1. Use the [alert configuration](callers/grafana.json). Set a [default conversation target](../docs/guide.md#agent-conversations) in the global plugin configuration with a working directory and provider suitable for reviewing monitoring data.
2. In Grafana, go to **Alerting → Contact points** and add a Webhook. Enter the actual value of `NOTIFY_URL`, choose POST, set Authorization Scheme to `Bearer` and put only the raw token in Credentials. Keep the default JSON payload.
3. Select **Test** to check connectivity. Save and select this contact point in the CPU alert rule or route the rule to it through a notification policy. These are the fields the plugin reads from a sample alert. Test messages have different wording.

```json
{"title":"High CPU","message":"CPU usage reached 95%.","status":"firing"}
```

## Test and verify

The plugin returns `201 Created` with `status: accepted`. It maps `firing` to `error` and `resolved` to `info`. The template marks every event as sensitive, so the push reads as follows.

> **Paseo Notify**
>
> Open Paseo to view this notification.

The Inbox list shows **High CPU** and hides the body. Open details to read “CPU usage reached 95%.” Only after you confirm does the Agent start with the server’s instructions to begin with read-only checks. Reopening the event reuses its conversation.
