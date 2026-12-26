# Caller examples

**English** · [简体中文](README.zh-CN.md)

These examples assume Paseo Notify and your job or monitor are already running. Choose one scenario and configure only its caller.

- [Airflow daily report](airflow.md)
- [Jenkins failure screenshot](jenkins.md)
- [Grafana alert investigation](grafana.md)
- [Uptime Kuma outage and recovery](uptime-kuma.md)
- [restic backup result](restic.md)
- [Custom shell disk usage alert](shell.md)

## Connect a caller

1. Copy the linked JSON template into `$PASEO_HOME/paseo-notify/callers/` under its original filename with mode `0600`. Use `keys[0].id` to [generate a token and hash](../docs/guide.md#generating-a-token--tokenhash). For example, `airflow.json` uses `airflow01`. Replace only the placeholder `tokenHash` with the hash. Give the original token to that caller alone.
2. Apply any conversation settings in the chosen example, then run `paseo plugin reload paseo-notify`. Set `NOTIFY_URL` to the full `POST /v1/notifications` URL reachable from the worker or webhook sender. In a separate container, loopback points to the sender itself. Use HTTPS across hosts.
3. For Jenkins, restic and shell scripts, follow the [quick start](../README.md#quick-start) to store `header = "Authorization: Bearer <token>"` in a private curl file (mode `0600`). Set `NOTIFY_CURL` to its path on the runner.

### What the caller receives

A new submission returns `HTTP 201 Created` with a body like this. The example `notify` function prints the JSON. Webhook senders may only show a success indicator.

```json
{
  "id": "b7f8c3a0-4e1d-4d8c-9f2a-1c3e5a7b9d0f",
  "status": "accepted",
  "acceptedAt": "2026-12-15T01:30:00.123Z",
  "openedAt": null,
  "rateLimit": { "scope": "plugin", "remaining": 2 }
}
```

`accepted` confirms receipt by the plugin. To check for an open, use the same credentials for `GET /v1/notifications/<id>` and inspect `openedAt`. The previews in each example show what the plugin sends. Device display depends on notification settings.

## Other configuration templates

[Global conversations](config.conversation.json) · [Basic backup](callers/backup-job.json) · [Backup investigation](callers/backup-conversation.json) · [Generic webhook](callers/generic-webhook.json)
