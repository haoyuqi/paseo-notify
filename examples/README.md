# Caller examples

**English** · [简体中文](README.zh-CN.md)

These examples assume Paseo Notify and your job or monitor are already running. Choose one scenario and configure only its caller.

- [Airflow daily report](#airflow-daily-report)
- [Jenkins failure screenshot](#jenkins-failure-screenshot)
- [Grafana alert investigation](#grafana-alert-investigation)
- [Uptime Kuma outage and recovery](#uptime-kuma-outage-and-recovery)
- [restic backup result](#restic-backup-result)
- [Custom shell disk usage alert](#custom-shell-disk-usage-alert)

## Connect a caller

1. Copy the linked JSON template into `$PASEO_HOME/paseo-notify/callers/` under its original filename with mode `0600`. Use `keys[0].id` to [generate a token and hash](../docs/guide.md#generating-a-token--tokenhash). For example, `airflow.json` uses `airflow01`. Replace only the placeholder `tokenHash` with the hash. Give the original token to that caller alone.
2. Apply any conversation settings in the chosen example, then run `paseo plugin reload paseo-notify`. Set `NOTIFY_URL` to the full `POST /v1/notifications` URL reachable from the worker or webhook sender. In a separate container, loopback points to the sender itself. Use HTTPS across hosts.
3. For Jenkins, restic and shell scripts, follow the [quick start](../README.md#quick-start) to store `header = "Authorization: Bearer <token>"` in a private curl file (mode `0600`). Set `NOTIFY_CURL` to its path on the runner. Paste this function above the example in the same script.

```sh
notify() {
  curl -fsS --max-time 30 -K "$NOTIFY_CURL" -H 'Content-Type: application/json' --data-binary @- "$NOTIFY_URL"
}
```

### What the caller receives

A new submission returns `HTTP 201 Created` with a body like this. The shell function prints the JSON. Webhook senders may only show a success indicator.

```json
{
  "id": "b7f8c3a0-4e1d-4d8c-9f2a-1c3e5a7b9d0f",
  "status": "accepted",
  "acceptedAt": "2026-12-15T01:30:00.123Z",
  "openedAt": null,
  "rateLimit": { "scope": "plugin", "remaining": 2 }
}
```

`accepted` confirms receipt by the plugin. To check for an open, use the same credentials for `GET /v1/notifications/<id>` and inspect `openedAt`. The previews below show what the plugin sends. Device display depends on notification settings.

## Airflow daily report

A scheduled sales report finishes early each morning. The team wants to read the PDF in the Inbox when work starts, without a wake-up alert.

**Connect the caller**

1. Use the [report configuration](callers/airflow.json), which allows only PDF attachments. Supply the original token to the worker as `NOTIFY_TOKEN` through your secret store and set `NOTIFY_URL`.
2. Run this code inside the Python task after it closes the report file. Adjust `report.pdf` to the path for this run. Keeping the upload in that task gives it access to the file and avoids sending during DAG parsing.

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

**Test and verify**

Trigger the DAG manually. Look for `201 accepted` in the task log. Open **Daily report** in the Inbox, check for “Report ready.” and select `report.pdf` to preview today’s data. With `silent: true`, there is no system push.

For `400 invalid_attachment`, check that the PDF is complete, unencrypted and at most 4 MiB. For `403 forbidden_attachment`, check that the caller associated with the token allows PDF files.

## Jenkins failure screenshot

An intermittent browser test fails. The on-call engineer needs the build number in the push and a screenshot of the failing page in the Inbox.

**Connect the caller**

1. Use the [screenshot configuration](callers/jenkins.json). Bind the private curl file as a Jenkins Secret file named `NOTIFY_CURL` and set `NOTIFY_URL`. The build node needs Node.js and curl.
2. Configure the test to save a sanitized `failure.png` in the workspace on failure. Start each build with a clean workspace to avoid sending a stale screenshot.
3. In the Freestyle job’s **Execute shell** step, paste the shared function first. Replace the original test line with this block, substituting your test command for `npm test`. Read the screenshot before workspace cleanup.

```sh
rc=0
npm test || rc=$?
if [ "$rc" -ne 0 ] && [ -s failure.png ]; then
  node <<'JS' | notify || echo "Screenshot notification failed" >&2
const base64 = require('node:fs').readFileSync('failure.png', 'base64');
console.log(JSON.stringify({
  title: "Build #" + process.env.BUILD_NUMBER + " failed",
  body: "Browser test failed. See screenshot.",
  attachments: [{name: "failure.png", mime: "image/png", base64}]
}));
JS
fi
exit "$rc"
```

**Test and verify**

Fail an assertion on a test branch. For build 42, a successful submission returns `201 Created` with `status: accepted`. The build still exits with the test failure code. Expect this push.

> **Build #42 failed**
>
> Browser test failed. See screenshot.

Open **Build #42 failed** to view the original image on the `error` event. A passing test or a missing screenshot skips submission.

## Grafana alert investigation

When CPU usage hits 95%, the on-call engineer reviews the alert and decides whether to involve an Agent. Alert details must stay off the lock screen.

**Connect the caller**

1. Use the [alert configuration](callers/grafana.json). Set a [default conversation target](../docs/guide.md#agent-conversations) in the global plugin configuration with a working directory and provider suitable for reviewing monitoring data.
2. In Grafana, go to **Alerting → Contact points** and add a Webhook. Enter the actual value of `NOTIFY_URL`, choose POST, set Authorization Scheme to `Bearer` and put only the raw token in Credentials. Keep the default JSON payload.
3. Select **Test** to check connectivity. Save and select this contact point in the CPU alert rule or route the rule to it through a notification policy. These are the fields the plugin reads from a sample alert. Test messages have different wording.

```json
{"title":"High CPU","message":"CPU usage reached 95%.","status":"firing"}
```

**Test and verify**

The plugin returns `201 Created` with `status: accepted`. It maps `firing` to `error` and `resolved` to `info`. The template marks every event as sensitive, so the push reads as follows.

> **Paseo Notify**
>
> Open Paseo to view this notification.

The Inbox list shows **High CPU** and hides the body. Open details to read “CPU usage reached 95%.” Only after you confirm does the Agent start with the server’s instructions to begin with read-only checks. Reopening the event reuses its conversation.

## Uptime Kuma outage and recovery

An online store needs one alert when its health check fails and another when it recovers. The two records make it easy to compare the transitions.

**Connect the caller**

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

**Test and verify**

Each new event returns `201 Created` with `status: accepted`. With the sample `msg`, the outage push looks like this.

> **Store**
>
> Store is down.

Recovery sends a new heartbeat with `status: 1` and a new `time`. If `msg` is “Store is up.”, the next push reads **Store** / “Store is up.” The Inbox retains both the outage (`error`) and recovery (`info`).

## restic backup result

A nightly backup should leave a quiet record on success and alert on failure. The scheduler needs the original restic failure code to decide whether to retry.

**Connect the caller**

1. Use the [backup configuration](callers/restic.json) and set `NOTIFY_URL` and `NOTIFY_CURL` as described above. Keep the existing repository and password settings. Set `BACKUP_SOURCE` to the directory to back up.
2. After the shared function, replace the original backup command with this block. Keep your backup flags and run the backup only once.

```sh
if restic backup "$BACKUP_SOURCE"; then
  echo '{"title":"Backup complete","body":"Snapshot saved.","silent":true,"severity":"info"}' | notify
else
  rc=$?
  echo '{"title":"Backup failed","body":"Check the backup log."}' | notify || true
  exit "$rc"
fi
```

**Test and verify**

Run against a temporary repository and test directory. On success, expect `201 Created` with `status: accepted` and a quiet **Backup complete** event reading “Snapshot saved.” Then point the test script at an uninitialized temporary repository to check the failure push.

> **Backup failed**
>
> Check the backup log.

The failure notification can also return `201 Created`. Open **Backup failed** and check the backup log. Even if notification delivery fails, the script returns the backup failure code. On a successful backup, the final exit code reflects the submission result.

## Custom shell disk usage alert

A scheduled health check should warn when the root filesystem reaches 80% usage and stay quiet below that threshold.

**Connect the caller**

1. Use the [script configuration](callers/shell.json) and set `NOTIFY_URL` and `NOTIFY_CURL`. Paste the shared function followed by this code into your health check.
2. The script reads usage from `df -P /` by default. Override the reading with `USED_PERCENT` to exercise the threshold without filling a disk.

```sh
used=${USED_PERCENT:-$(df -P / | awk 'NR == 2 { sub(/%$/, "", $5); print $5 }')}
case "$used" in ''|*[!0-9]*) exit 1 ;; esac
if [ "$used" -ge 80 ]; then
  notify <<JSON
{"title":"Disk usage","body":"Disk is $used% full.","severity":"warning","silent":false}
JSON
fi
```

**Test and verify**

For a script named `disk.sh`, run `USED_PERCENT=79 sh disk.sh` to verify that no request is sent. Run `USED_PERCENT=85 sh disk.sh` to get `201 Created` with `status: accepted` and this push.

> **Disk usage**
>
> Disk is 85% full.

The Inbox gains a `warning` event. The request sets `silent: false` to override the template’s silent default. Leave the override variable unset for scheduled runs. Every run at or above the threshold submits a notification.

## Other configuration templates

[Global conversations](config.conversation.json) · [Basic backup](callers/backup-job.json) · [Backup investigation](callers/backup-conversation.json) · [Generic webhook](callers/generic-webhook.json)
