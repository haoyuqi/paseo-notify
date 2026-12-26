# Uptime Kuma

**English** · [简体中文](README.zh-CN.md)

## Scenario

Send Uptime Kuma HTTP monitor transitions to Paseo Notify. Kuma’s built-in JSON webhook payload maps the monitor name and message, and assigns a stable event key from the monitor ID, heartbeat status, and timestamp.

## Prerequisites

- Uptime Kuma with an HTTP monitor and webhook notifications enabled. Verified with Uptime Kuma 2.5.13.
- Kuma and Paseo Notify must be able to reach each other on a private Docker network. Do not publish the Notify HTTP port to the host for this integration.
- This integration sends text only. It has no attachment permissions.

## Configure Paseo Notify

Read the [shared setup](../README.md#set-up-one-caller). Run these commands once from the repository root on the daemon host.

```sh
node examples/setup.mjs uptime-kuma
paseo plugin reload paseo-notify
```

The setup creates the runtime caller file `callers/uptime-kuma.json`, the raw token at `uptime-kuma.token`, and a curl config at `uptime-kuma.curl` in the Paseo Notify state directory. Keep these owner-only. The checked-in [`caller.json`](caller.json) contains only a placeholder token hash. No `policy.allowedAttachmentTypes` is needed because Kuma sends no attachments.

## Configure the caller

In Uptime Kuma, create a **Webhook** notification:

1. Set the POST URL to `http://notify:6766/v1/notifications`.
2. Select **POST** and the preset **application/json** request body.
3. Add an `Authorization` header with value `Bearer <token>`, using the contents of `uptime-kuma.token`. Do not include the token in a URL or saved example.
4. Attach the notification to the HTTP monitor and enable notifications for both down and recovery transitions.

Use the JSON preset so the payload includes Kuma’s `monitor`, `heartbeat`, and `msg` fields. The caller maps `monitor.name` to the title, `msg` to the body, and `heartbeat.status` as follows:

| Kuma heartbeat status | Paseo Notify severity |
| --- | --- |
| `0` (down) | `error` |
| `1` (up) | `info` |
| Other nonempty value | `warning` |

The event key includes the monitor ID, heartbeat status, and heartbeat time. If you choose a custom request body, preserve these mapped fields or update the caller mapping to match it.

## Verify

Use a disposable test service. Trigger real monitor transitions because the Webhook test message may lack heartbeat fields.

With the monitored HTTP endpoint responding, confirm the monitor is up. Make the endpoint unavailable and wait for Kuma’s next check; Paseo Notify should receive an `error` event. Restore the endpoint and wait for the recovery check; Paseo Notify should receive an `info` event. Check both events in the Paseo Inbox.

## Troubleshooting

- **401 Unauthorized:** confirm the header is `Authorization: Bearer <token>` and that the token belongs to the `uptime-kuma` caller created by the setup command.
- **Connection or timeout errors:** confirm Kuma can resolve `notify` and reach port `6766` on the same private Docker network.
- **400 invalid_mapping_input:** keep the application/json preset, or update the mapping when changing the body. The title, message, monitor ID, status, and heartbeat time must be present.
- **No recovery event:** Kuma sends notifications on state changes. Confirm the notification is attached to the monitor and that its endpoint has returned to an accepted HTTP status.
