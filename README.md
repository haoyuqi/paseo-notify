# paseo-notify

**English** | [简体中文](README.zh-CN.md)

Turn [Paseo](https://paseo.sh) into a notification hub for your own server: route alerts from local services, cron jobs, backup scripts, and monitors straight to your paired Paseo mobile and desktop clients — **no extra push service, no exposed ports, and no automatic Agent triggers**.

Your scripts submit events to a local Unix socket, Paseo delivers the alert, and the full event body and attachments stay on your host. When something needs investigation, tapping the notification can launch a new Agent conversation preloaded with the full event context (after a quick confirmation).

> [!NOTE]
> Built for personal Paseo daemons. Paseo's notification API (`>= 0.20.3`) delivers alerts to paired clients on the daemon without per-user recipient targeting, and any client authorized on that daemon can read event details. Caller tokens isolate local submitters on the HTTP API, not daemon recipients.

## Features

- **Local HTTP-over-Unix-Socket API**: Submit events from `curl`, shell scripts, Python, or Go over an owner-only Unix socket (`submit.sock`) with per-caller hashed keys, key rotation, and least-privilege policies, or invoke it from another machine over SSH.
- **Rate limits and idempotency**: The plugin allows bursts of 10 notifications overall and 3 per caller. `rateLimit.remaining` reports the caller’s available plugin quota only. Paseo limits apply separately. Limits return `429` and transport failures return `503`. The plugin never queues or automatically retries. Callers can resubmit with the same `eventKey`.
- **Per-notification tap behavior**: Choose `details` (default) to open the Notification Details screen, or `conversation` to prompt for confirmation before starting a Paseo Agent seeded with the event's source, timestamp, and body — reusing the same conversation across phone and desktop on subsequent taps.
- **Privacy-first storage & attachments**: Complete event bodies and up to 2 PNG, JPEG, or PDF attachments (4 MiB max each) stay on your server. Mark sensitive events with `sensitive: true` to send a generic push summary.
- **Durable lifecycle & automatic retention**: Tracks `failed`, `accepted`, and `opened` states in SQLite across daemon restarts, and sweeps expired daemon-accepted events and unreferenced attachments automatically (default: 30 days).

## Installation

`paseo-notify` is listed in the official [Paseo Plugin Directory](https://paseo.sh/plugins/haoyuqi/notify) as `haoyuqi/notify`. It requires **Paseo `>= 0.20.3`** and **Node.js `>= 22.18`** (provided by the Paseo runtime).

> Create `$PASEO_HOME/paseo-notify/config.json` with owner-only permissions first (see [Quick Start](#quick-start)), as the plugin validates its configuration on startup.

- **Paseo App (Recommended)**: Open **Settings → Plugins**, find **Paseo Notify** in the official plugin directory (or enter `haoyuqi/notify`), and install.
- **Paseo CLI (Recommended)**:

  ```bash
  paseo plugin add haoyuqi/notify
  ```

- **From Git or a local clone** (for latest `main` or local development):

  ```bash
  paseo plugin add git:haoyuqi/paseo-notify
  # Or from a local clone:
  paseo plugin add /path/to/paseo-notify
  ```

## Screenshots

<table>
  <tr>
    <td align="center" width="50%">
      <img src="assets/notification-details.png" alt="Notification details screen" width="100%" />
      <br /><sub>Notification details</sub>
    </td>
    <td align="center" width="50%">
      <img src="assets/conversation-confirmation.png" alt="Confirmation prompt before starting an Agent conversation" width="100%" />
      <br /><sub>Confirmation-gated Agent launch</sub>
    </td>
  </tr>
</table>

## Quick Start

1. Create the owner-only state directory, generate a structured caller token (`pn_<keyId>.<secret>`), store only its SHA-256 hash in `config.json`, and save the header in a private `curl` credential file (use `$PASEO_HOME/paseo-notify` if you run a custom daemon home):

   ```bash
   umask 077
   mkdir -p -m 700 ~/.paseo/paseo-notify
   TOKEN="pn_backup01.$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')"
   TOKEN_HASH="sha256:$(printf '%s' "$TOKEN" | sha256sum | awk '{print $1}')"
   cat > ~/.paseo/paseo-notify/config.json <<EOF
   {
     "schemaVersion": 1,
     "callers": {
       "backup-job": {
         "keys": [
           { "id": "backup01", "tokenHash": "${TOKEN_HASH}" }
         ]
       }
     }
   }
   EOF
   chmod 600 ~/.paseo/paseo-notify/config.json

   # Store the caller credential in a 0600 file so it never appears in process args:
   printf 'header = "Authorization: Bearer %s"\n' "$TOKEN" > ~/.paseo/paseo-notify/backup-job.curl
   chmod 600 ~/.paseo/paseo-notify/backup-job.curl
   unset TOKEN TOKEN_HASH
   ```

2. Install the plugin (or reload it if already installed) and check logs:

   ```bash
   paseo plugin add haoyuqi/notify
   # If already installed before creating config.json:
   # paseo plugin reload paseo-notify
   paseo plugin logs paseo-notify
   ```

3. Send a notification and query its status:

   ```bash
   curl -sS --unix-socket ~/.paseo/paseo-notify/submit.sock \
     -K ~/.paseo/paseo-notify/backup-job.curl \
     -X POST http://localhost/v1/notifications \
     -H "Content-Type: application/json" \
     -d '{
       "eventKey": "backup-2026-12-13",
       "source": "backup-job",
       "title": "Nightly backup failed",
       "body": "pg_dump exited with code 1 after 120s timeout.",
       "severity": "error"
     }'

   # Check accepted / opened status later:
   curl -sS --unix-socket ~/.paseo/paseo-notify/submit.sock \
     -K ~/.paseo/paseo-notify/backup-job.curl \
     http://localhost/v1/notifications/<id>
   ```

## Agent Conversations

To let a notification open a confirmation-gated Agent conversation, configure `conversation` (and optional `conversationOverrides`) and enable `policy.conversation.enabled: true` for the caller in `config.json`, then submit with `"clickBehavior": "conversation"`:

```json
{
  "eventKey": "backup-alert-2026-12-13",
  "source": "backup-job",
  "title": "Backup volume at 94%",
  "body": "/srv/ops/backups has 3.1 GB free. Nightly pg_dump could not complete.",
  "severity": "critical",
  "sensitive": true,
  "clickBehavior": "conversation",
  "conversation": { "project": "backups" }
}
```

Tapping the notification asks for confirmation before creating an Agent; cancelling leaves the event details readable without starting a session. Once confirmed, tapping the notification again from either mobile or desktop reopens the same conversation.

For full `config.json` options, per-notification overrides, attachment encoding, retry semantics, and HTTP error codes, see the **[Configuration & API Reference](docs/api.md)**.

## Privacy & Data Model

- **Strict host-side storage**: All plugin state lives under an owner-only directory inside `$PASEO_HOME`:

```text
$PASEO_HOME/paseo-notify/   # mode 0700, daemon user only
├── config.json             # mode 0600 — hashed caller keys & policies, retention, conversation targets
├── submit.sock             # mode 0600 — local HTTP-over-Unix-socket submission API
├── events.sqlite           # full event bodies, status timestamps, conversation IDs
└── attachments/            # mode 0700 — content-addressed (SHA-256) PNG/JPEG/PDF files
```

- **Push & model boundaries**: Non-sensitive notifications include `title` and up to the first 120 characters of `body` in push payloads (delivered via Paseo's push path, including Expo on mobile). Setting `sensitive: true` replaces them with `"Paseo Notify"` / `"Open Paseo to view this notification."`. Full details and attachments are fetched over authorized Paseo plugin RPC. Event data is never sent to a model provider until the user explicitly confirms starting a conversation.
- **Attachment previews**: Images preview on all Paseo clients; PDFs preview on web/desktop (mobile displays a limitation notice).

## Documentation

- [Configuration & API Reference](docs/api.md) — `config.json` schema, `POST`/`GET` endpoints, conversation allowlists, attachments, SSH submission, and error codes

## License

MIT License — see [LICENSE](LICENSE).
