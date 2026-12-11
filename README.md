# Paseo Notify

[简体中文](README.zh-CN.md)

Send your own notifications through [Paseo](https://paseo.sh/). Scripts, scheduled jobs, and services submit a title and message through a local API. Paseo delivers the notification to your paired clients.

Tap a notification to read the full message. The caller can also make a notification offer to open an Agent conversation with the event context. You confirm before Paseo starts the conversation.

## First-time setup

Run this once as the daemon user in the shell you will use for the example below. Set `PASEO_HOME` to the intended daemon home. The command creates a private config and fails if the file already exists.

```sh
export PASEO_HOME="${PASEO_HOME:-$HOME/.paseo}"
NOTIFY_TOKEN=$(node -p 'require("node:crypto").randomBytes(32).toString("base64url")')
NOTIFY_TOKEN="$NOTIFY_TOKEN" node --input-type=module <<'JS'
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const dir = join(process.env.PASEO_HOME, 'paseo-notify');
mkdirSync(dir, { recursive: true, mode: 0o700 });
writeFileSync(join(dir, 'config.json'), JSON.stringify({
  tokens: { backup: process.env.NOTIFY_TOKEN }
}), { flag: 'wx', mode: 0o600 });
JS
```

Install the release checkout into the target daemon after enabling plugins:

```sh
paseo plugin install "$PWD" --home "$PASEO_HOME"
```

## Send a notification

### Send your first notification

Run these examples on the Paseo host. Set `NOTIFY_TOKEN` to your caller token. If your daemon uses a custom home or socket path, set `NOTIFY_SOCKET` to that socket.

```sh
NOTIFY_SOCKET="${NOTIFY_SOCKET:-${PASEO_HOME:-$HOME/.paseo}/paseo-notify/submit.sock}"

notify() {
  curl --silent --show-error --fail-with-body --unix-socket "$NOTIFY_SOCKET" \
    --header "Authorization: Bearer $NOTIFY_TOKEN" "$@"
}
NOTIFY_URL=http://localhost/v1/notifications

EVENT_KEY=$(node -p 'require("node:crypto").randomUUID()')
PAYLOAD=$(cat <<JSON
{
  "eventKey": "$EVENT_KEY",
  "source": "backup-script",
  "title": "Backup failed",
  "body": "The nightly database backup exited with status 1.",
  "severity": "error"
}
JSON
)

RESPONSE=$(notify --header 'Content-Type: application/json' --data "$PAYLOAD" "$NOTIFY_URL")
printf '%s\n' "$RESPONSE"
NOTIFICATION_ID=$(printf '%s' "$RESPONSE" | node -p 'JSON.parse(require("node:fs").readFileSync(0, "utf8")).id')
```

### Retry and check status

A successful POST returns HTTP `201` with `id`, `status`, `acceptedAt`, and `openedAt`. Open the notification on your paired device, then query its status. The second command below retries the original submission.

```sh
notify "$NOTIFY_URL/$NOTIFICATION_ID"
printf '\n'
notify --header 'Content-Type: application/json' --data "$PAYLOAD" "$NOTIFY_URL"
printf '\n'
```

Use a stable `eventKey` for one event when integrating a script, such as a backup run ID. If Paseo cannot accept the send request, the POST returns HTTP `503` with `delivery_failed`. Retry from the caller with the same token and `eventKey` to send the original message. If the event was already accepted or opened, the retry returns its existing ID and status. To send a new notification, use a new key. Use the same caller token to look up its status.

| Status | Meaning |
| --- | --- |
| `failed` | An event was saved without confirmed acceptance by the Paseo daemon. |
| `accepted` | The Paseo daemon accepted the send request. Receipt on an individual device is unconfirmed. |
| `opened` | A Paseo client reported opening the event. |

### Request fields and errors

Every submission requires `eventKey`, `source`, `title`, and `body`. Optional fields include `severity` (`info` by default, or `warning`, `error`, `critical`), `occurredAt` (ISO 8601 with a time zone, defaults to server submission time), and `sensitive` (`false` by default). Missing or incorrect tokens return `401`. Looking up an unknown ID or an ID belonging to another caller returns `404`.

### Open an Agent conversation

The default `clickBehavior: "details"` opens the notification details. With `clickBehavior: "conversation"`, tapping shows a confirmation. After confirmation, Paseo starts an Agent conversation using the event source, timestamp, and body. Opening the notification again returns to the associated conversation once it has been created.

For the example below, use a project alias and model allowed by the daemon. If the daemon already has a default project and model, send only `"clickBehavior": "conversation"` and omit the `conversation` object.

Send a backup timeout notification that offers to open a conversation.

```sh
EVENT_KEY=$(node -p 'require("node:crypto").randomUUID()')
notify --header 'Content-Type: application/json' --data-binary @- "$NOTIFY_URL" <<JSON
{
  "eventKey": "$EVENT_KEY",
  "source": "backup-script",
  "title": "Backup timed out",
  "body": "The backup did not finish within 30 minutes.",
  "severity": "warning",
  "clickBehavior": "conversation",
  "conversation": {
    "project": "backups",
    "provider": "codex/gpt-5.5",
    "modeId": "standard",
    "thinkingOptionId": "medium"
  }
}
JSON
```

All four request options are optional. Omit the entire `conversation` object to use the server defaults.

| Option | Default and validation |
| --- | --- |
| `project` | Uses the configured `conversation.cwd`. An explicit value must be an alias in `conversationOverrides.projects`, and the resolved directory must exist on the daemon host. |
| `provider` | Uses the configured `conversation.provider`. An explicit model must match the default or appear in `conversationOverrides.models`. |
| `modeId` | Uses the configured default mode for the default model, if set. Explicit values must match that default or be allowed for the selected model. |
| `thinkingOptionId` | Uses the configured default thinking option for the default model, if set. Explicit values must match that default or be allowed for the selected model. |

If a mode or thinking option is omitted and there is no applicable plugin default, Paseo handles the choice. An unlisted project or model, a disallowed option, a missing resolved directory or model, or conversation options sent with `clickBehavior: "details"` causes HTTP `400` with `invalid_conversation_options`. Malformed fields return `400` with `invalid_notification`. Rejected submissions are neither saved nor sent. These checks cover plugin configuration. Paseo must still be able to start the selected model when you confirm.

To check validation, submit a request with an unconfigured project alias. This returns HTTP `400`.

```sh
EVENT_KEY=$(node -p 'require("node:crypto").randomUUID()')
notify --include --header 'Content-Type: application/json' --data-binary @- "$NOTIFY_URL" <<JSON
{
  "eventKey": "$EVENT_KEY",
  "source": "backup-script",
  "title": "Validation test",
  "body": "This request uses an unconfigured project alias.",
  "clickBehavior": "conversation",
  "conversation": { "project": "unknown-project" }
}
JSON
```

## Data and privacy

- The full text and status are stored in `$PASEO_HOME/paseo-notify/events.sqlite`. A push includes the title, a short text preview, and an event ID. Set `"sensitive": true` to use a generic title and preview.
- Once you confirm a conversation, the event context is sent to the selected model provider.
- The plugin clears events with a recorded acceptance 30 days after first acceptance by default. Set `retentionDays` to an integer from 1 to 365 in the plugin's `config.json` and reload to change this.
- Keep caller tokens private. If the socket is missing, verify the selected daemon home and inspect `paseo plugin logs paseo-notify --home "$PASEO_HOME"`.

[MIT License](LICENSE)
