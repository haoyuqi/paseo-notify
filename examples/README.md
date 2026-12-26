# Caller examples

**English** · [简体中文](README.zh-CN.md)

Send JSON to `POST /v1/notifications` with `Authorization: Bearer <token>` from an existing job or webhook. Set `NOTIFY_URL` to the full endpoint. Each example links its caller configuration. Follow the [quick start](../README.md#quick-start) and [generate a token and hash](../docs/guide.md#generating-a-token--tokenhash) using the key ID in that template. Replace the placeholder hash.

**Plugin response**　A successful first submission returns `HTTP 201 Created`. In this sample response, `accepted` confirms acceptance by the plugin. Device delivery is separate.

```json
{
  "id": "b7f8c3a0-4e1d-4d8c-9f2a-1c3e5a7b9d0f",
  "status": "accepted",
  "acceptedAt": "2026-12-15T01:30:00.123Z",
  "openedAt": null,
  "rateLimit": { "scope": "plugin", "remaining": 2 }
}
```

The shell snippets share this function. Set `NOTIFY_CURL` to the current caller’s private curl credentials file. Push examples show the title and summary sent by the plugin. View attachments in Inbox details.

```sh
notify() {
  curl -fsS -K "$NOTIFY_CURL" -H 'Content-Type: application/json' --data-binary @- "$NOTIFY_URL"
}
```

## Airflow daily report

**Call**　At the end of the Python task that writes `report.pdf`, submit the file. Supply `NOTIFY_TOKEN` through a secret store. [Caller config](callers/airflow.json)

```python
import base64, json, os, urllib.request
from pathlib import Path

pdf = base64.b64encode(Path("report.pdf").read_bytes()).decode("ascii")
payload = {"title": "Daily report", "body": "Report ready.", "silent": True,
           "attachments": [{"name": "report.pdf", "mime": "application/pdf", "base64": pdf}]}
req = urllib.request.Request(os.environ["NOTIFY_URL"], json.dumps(payload).encode(),
    headers={"Authorization": "Bearer " + os.environ["NOTIFY_TOKEN"], "Content-Type": "application/json"})
with urllib.request.urlopen(req, timeout=30) as response:
    print(response.status, json.load(response)["status"])
```

**Response**　`201 Created` · `status: accepted`

**System push**　None. Silent delivery.

**Inbox**　An unread **Daily report**. Open it and select `report.pdf` to preview the report.

## Jenkins failure screenshot

**Call**　In the failure step of an existing build, use Node.js to read the test screenshot `failure.png`. [Caller config](callers/jenkins.json)

```sh
node <<'JS' | notify
const base64 = require('node:fs').readFileSync('failure.png', 'base64');
console.log(JSON.stringify({
  title: "Build #" + process.env.BUILD_NUMBER + " failed",
  body: "Browser test failed. See screenshot.",
  attachments: [{name: "failure.png", mime: "image/png", base64}]
}));
JS
```

**Response**　`201 Created` · `status: accepted`

**System push**

> **Build #42 failed**
>
> Browser test failed. See screenshot.

**Inbox**　For build 42, open the `error` notification to view the original screenshot.

## Grafana alert investigation

**Call**　Use POST, Bearer authentication and the default JSON body in the Webhook contact point. Only mapped fields are shown. [Caller config](callers/grafana.json)

```json
{"title":"High CPU","message":"CPU usage reached 95%.","status":"firing"}
```

**Response**　`201 Created` · `status: accepted`

**System push**

> **Paseo Notify**
>
> Open Paseo to view this notification.

**Inbox**　The list shows **High CPU** and hides the body. Details show `CPU usage reached 95%.` With a [default conversation target](../docs/guide.md#agent-conversations), the Agent uses the server’s investigation prompt only after user confirmation.

## Uptime Kuma outage and recovery

**Call**　Attach a Webhook to the monitor with the JSON preset and Bearer header. Key fields during an outage are shown below. [Caller config](callers/uptime-kuma.json)

```json
{
  "monitor": {"id": 7, "name": "Store"},
  "heartbeat": {"status": 0, "time": "2026-12-15 01:30:00"},
  "msg": "Store is down."
}
```

**Response**　`201 Created` · `status: accepted`

**System push**

> **Store**
>
> Store is down.

**Inbox**　The outage appears as `error`. A later heartbeat with `status: 1` creates a separate `info` notification with the new `msg` as its push body.

## restic backup result

**Call**　Send the backup outcome from your script and preserve the failure exit code. [Caller config](callers/restic.json)

```sh
if restic backup "$BACKUP_SOURCE"; then
  echo '{"title":"Backup complete","body":"Snapshot saved.","silent":true,"severity":"info"}' | notify
else
  rc=$?
  echo '{"title":"Backup failed","body":"Check the backup log."}' | notify || true
  exit "$rc"
fi
```

**Response**　`201 Created` · `status: accepted`

**System push**

> **Backup failed**
>
> Check the backup log.

**Inbox**　Failure shows **Backup failed** and the script preserves the backup exit code. Success creates an unread **Backup complete** entry without a system push.

## Custom shell disk usage alert

**Call**　Send a warning when a disk usage reading reaches 80%. This example uses 85%. [Caller config](callers/shell.json)

```sh
used=85
if [ "$used" -ge 80 ]; then
  notify <<JSON
{"title":"Disk usage","body":"Disk is $used% full.","severity":"warning","silent":false}
JSON
fi
```

**Response**　`201 Created` · `status: accepted`

**System push**

> **Disk usage**
>
> Disk is 85% full.

**Inbox**　A new `warning` entry. Below the threshold the script sends no request.

## Other configuration templates

[Global conversations](config.conversation.json) · [Basic backup](callers/backup-job.json) · [Backup investigation](callers/backup-conversation.json) · [Generic webhook](callers/generic-webhook.json)
