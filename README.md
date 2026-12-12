# Paseo Notify

[简体中文](README.zh-CN.md)

Use the local Paseo Notify API to send custom notifications to your paired Paseo devices. Open a notification to read the full message and see its source and event time. You can also let the recipient start an Agent conversation with the notification details.

## Install on the machine running Paseo

You need a running Paseo daemon (0.20.3 or later) with plugins enabled, Node.js 22.18 or later, and curl. Pair a device and allow notifications.

Run the commands below as the daemon user from the root of your Paseo Notify checkout. If your daemon uses a directory other than `~/.paseo`, set `PASEO_HOME` to its absolute path first.

The first run creates a private configuration with a random token for a caller named `backup`. If you already have a configuration, keep it and use your own caller name in the next example.

```sh
export PASEO_HOME="${PASEO_HOME:-$HOME/.paseo}"
node --input-type=module <<'JS'
import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const dir = join(process.env.PASEO_HOME, 'paseo-notify');
mkdirSync(dir, { recursive: true, mode: 0o700 });
const tokens = { backup: randomBytes(32).toString('base64url') };
writeFileSync(join(dir, 'config.json'), JSON.stringify({ tokens }, null, 2), {
  flag: 'wx', mode: 0o600
});
JS

paseo plugin install "$PWD" --home "$PASEO_HOME"
```

## Send a test alert

In the same shell, run the following example. The request travels over a local Unix socket. You can also run it from an SSH session on this machine.

```sh
NOTIFY_DIR="$PASEO_HOME/paseo-notify"
NOTIFY_TOKEN=$(node -p 'require(process.argv[1]).tokens.backup' "$NOTIFY_DIR/config.json")
NOTIFY_URL=http://localhost/v1/notifications

notify() {
  printf 'Authorization: Bearer %s\n' "$NOTIFY_TOKEN" |
    curl --silent --show-error --write-out '\nHTTP %{http_code}\n' --unix-socket "$NOTIFY_DIR/submit.sock" \
      --header @- --header 'Content-Type: application/json' "$@"
}

EVENT_KEY=$(node -p 'require("node:crypto").randomUUID()')
PAYLOAD=$(cat <<JSON
{
  "eventKey": "$EVENT_KEY",
  "source": "backup",
  "title": "Backup failed",
  "body": "The database backup stopped because the disk is full.",
  "severity": "error"
}
JSON
)
notify "$NOTIFY_URL" --data "$PAYLOAD"
```

A successful request returns HTTP `201` with an `id`. Tap the alert on your device, then replace `NOTIFICATION_ID` below with that ID to see when it was opened.

```sh
notify "$NOTIFY_URL/NOTIFICATION_ID"
```

| Status | What happened |
| --- | --- |
| `accepted` | Paseo accepted the request at `acceptedAt`. Device delivery is unconfirmed. |
| `opened` | A client reported the first open at `openedAt`. |
| `failed` | The plugin saved the event and has yet to confirm acceptance. |

### Retry a failed send

If you get `503 delivery_failed` or lose the response, run `notify "$NOTIFY_URL" --data "$PAYLOAD"` again. The plugin retries only when you ask it to. With the same caller and `eventKey`, it sends the original saved message or returns the existing status if already accepted or opened.

In a scheduled job, use the job run ID as `eventKey`. Keep that ID across retries and choose a new one for the next run.

## Choose what happens on tap

By default, tapping shows the message, source, severity and local time. To offer an Agent conversation, merge the following settings into `$PASEO_HOME/paseo-notify/config.json` alongside `tokens`. Use an existing working directory and a model available to your daemon.

```json
{
  "conversation": {
    "cwd": "/srv/backups",
    "provider": "codex/gpt-5.5"
  }
}
```

Reload the plugin after editing the file.

```sh
paseo plugin reload paseo-notify --home "$PASEO_HOME"
```

Add `"clickBehavior": "conversation"` to a **new** notification. Tap **Confirm and start** to share the source, occurrence time and body with the selected model provider. **Cancel** returns to the details. You can choose **Start conversation** later. Once a conversation exists, tapping the notification again opens it.

To select a different workspace or model per event, see the [allowed projects, models and options](docs/code-map.md#state-and-configuration).

## Connect your own script

Send JSON to `POST /v1/notifications` with a bearer token. Use `GET /v1/notifications/{id}` with the same caller to read the status. Give each caller its own token. An invalid token returns `401`. An unknown ID or one belonging to another caller returns `404`.

| Field | What to send |
| --- | --- |
| `eventKey`, `source` | Required. A unique key for the event and the name of the reporting service, up to 128 characters each. |
| `title`, `body` | Required. Up to 160 and 32,768 characters respectively. |
| `severity` | `info` (default), `warning`, `error` or `critical`. |
| `occurredAt` | ISO 8601 timestamp with a time zone. Defaults to submission time. |
| `sensitive` | Set to `true` for a generic push alert. By default the push shows the title and up to 120 characters of the body. |
| `clickBehavior` | `details` (default) or `conversation`. |
| `conversation` | For conversation mode, optional `project`, `provider`, `modeId` and `thinkingOptionId` subject to server settings. |
| `attachments` | Up to two objects with `name`, `mime` and `base64`. PNG, JPEG or PDF, up to 4 MiB each. PDF preview is available on the web only. |

Invalid fields or unavailable conversation settings return `400`. The entire JSON request must fit within 12 MiB (`413` if exceeded).

The daemon stores full messages and attachments in `$PASEO_HOME/paseo-notify/`. Paired clients can read the details of sensitive alerts too. The default retention period is 30 days from first acceptance. Set `retentionDays` to 1–365 in `config.json` to change it. Events awaiting acceptance stay available for retry.
