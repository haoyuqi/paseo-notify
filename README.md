# paseo-notify

**English** | [简体中文](README.zh-CN.md)

Turn [Paseo](https://paseo.sh) into a notification hub for your own server: route alerts from local services, Docker containers, cron jobs, backup scripts, and third-party monitors straight to your paired Paseo mobile and desktop clients — **no extra push service, no public exposure, and no automatic Agent triggers**.

Your scripts and monitoring tools submit JSON to a private HTTP endpoint (`127.0.0.1:6766` by default, or a configured private/LAN/Tailscale IP), Paseo delivers the alert, and the full event body, tags, and attachments stay on your host. When something needs investigation, tapping the notification can launch a new Agent conversation preloaded with the event context and optional operator-configured guidance (after a quick confirmation).

> [!NOTE]
> Built for personal Paseo daemons. Paseo's notification API (`>= 0.20.3`) delivers alerts to paired clients on the daemon without per-user recipient targeting, and any client authorized on that daemon can read event details. Caller tokens isolate submitters on the HTTP API, not daemon recipients.
>
> **Transport security**: `paseo-notify` serves plaintext HTTP/1.1 and refuses public or wildcard binds (`0.0.0.0`, `::`). Use loopback (`127.0.0.1:6766`) with SSH forwarding or a TLS reverse proxy, or bind a private interface only on an independently encrypted network (such as Tailscale).

## Features

- **Unified private HTTP single entry**: Submit events from `curl`, shell scripts, Docker containers, or internal monitors over HTTP (`127.0.0.1:6766` by default) with per-caller hashed keys (`pn_<keyId>.<secret>`), key rotation, least-privilege policies, connection/pre-auth throttling, and tiered body limits.
- **Per-caller config files, defaults & declarative mapping**: Each caller lives in `$PASEO_HOME/paseo-notify/callers/<callerId>.json`. First-party scripts can send minimal JSON (`{ "title": "...", "body": "..." }`) with server-side defaults (`source`, `severity`, `sensitive`, `tags`, `clickBehavior`, `conversation`, `prompt`), while third-party webhooks (Alertmanager, Grafana, Uptime Kuma, Gatus) map fields declaratively without hardcoded adapters.
- **Rate limits, storage cap, and idempotency**: Delivery bursts allow 10 notifications overall and 3 per caller (`rateLimit.remaining` reports plugin quota only), independent from HTTP ingress limits. Limits return `429` and transport or storage-backlog failures return `503`. The plugin never queues or automatically retries; supply a stable `eventKey` to make retries idempotent.
- **Per-notification tap behavior**: Choose `details` (default) to open the Notification Details screen (with passive `tags` chips and attachments), or `conversation` to prompt for confirmation before starting a Paseo Agent seeded with operator instructions and JSON-framed untrusted event data — reusing the same conversation across phone and desktop.
- **Privacy-first storage & attachments**: Complete event bodies and up to 2 PNG, JPEG, or PDF attachments (4 MiB max each) stay on your server. Set `sensitive: true` (or enforce `policy.requireSensitive: true`) to send a generic push summary.
- **Durable lifecycle & automatic retention**: Tracks `failed`, `accepted`, and `opened` states in SQLite across daemon restarts, and sweeps expired daemon-accepted events and unreferenced attachments automatically (default: 30 days).

## Installation

`paseo-notify` is listed in the official [Paseo Plugin Directory](https://paseo.sh/plugins/haoyuqi/notify) as `haoyuqi/notify`. It requires **Paseo `>= 0.20.3`** and **Node.js `>= 22.18`** (provided by the Paseo runtime).

> Create `$PASEO_HOME/paseo-notify/config.json` and caller files under `$PASEO_HOME/paseo-notify/callers/` with owner-only permissions first (see [Quick Start](#quick-start)), as the plugin validates its configuration on startup.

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

1. Create the owner-only state directory and `callers/` directory, write `config.json` (`schemaVersion: 2`), generate a structured caller token (`pn_<keyId>.<secret>`), and store only its SHA-256 hash in `callers/backup-job.json`:

   ```bash
   umask 077
   mkdir -p -m 700 ~/.paseo/paseo-notify/callers
   cat > ~/.paseo/paseo-notify/config.json <<'EOF'
   {
     "schemaVersion": 2,
     "listen": {
       "host": "127.0.0.1",
       "port": 6766
     }
   }
   EOF
   chmod 600 ~/.paseo/paseo-notify/config.json

   TOKEN="pn_backup01.$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')"
   TOKEN_HASH="sha256:$(printf '%s' "$TOKEN" | sha256sum | awk '{print $1}')"
   cat > ~/.paseo/paseo-notify/callers/backup-job.json <<EOF
   {
     "schemaVersion": 2,
     "keys": [
       { "id": "backup01", "tokenHash": "${TOKEN_HASH}" }
     ],
     "defaults": {
       "severity": "error",
       "tags": ["backup", "prod"]
     }
   }
   EOF
   chmod 600 ~/.paseo/paseo-notify/callers/backup-job.json

   # Store the caller credential in a 0600 file so it never appears in process args:
   printf 'header = "Authorization: Bearer %s"\n' "$TOKEN" > ~/.paseo/paseo-notify/backup-job.curl
   chmod 600 ~/.paseo/paseo-notify/backup-job.curl
   unset TOKEN TOKEN_HASH
   ```

2. Install the plugin (or reload it if already installed) and check logs:

   ```bash
   paseo plugin add haoyuqi/notify
   # If already installed before editing config:
   # paseo plugin reload paseo-notify
   paseo plugin logs paseo-notify
   ```

3. Send a minimal notification and query its status:

   ```bash
   curl -sS -K ~/.paseo/paseo-notify/backup-job.curl \
     -X POST http://127.0.0.1:6766/v1/notifications \
     -H "Content-Type: application/json" \
     -d '{
       "eventKey": "backup-2026-12-15",
       "title": "Nightly backup failed",
       "body": "pg_dump exited with code 1 after 120s timeout."
     }'

   # Check accepted / opened status later:
   curl -sS -K ~/.paseo/paseo-notify/backup-job.curl \
     http://127.0.0.1:6766/v1/notifications/<id>
   ```

   `source` defaults to `defaults.source` or the caller filename (`backup-job`). `eventKey` may also be omitted for one-shot notifications (the server generates a UUID, without retry idempotency).

## Agent Conversations

To let a notification open a confirmation-gated Agent conversation, configure `conversation` (and optional `conversationOverrides`) in `config.json`, enable `policy.conversation.enabled: true` (and optional `defaults.conversation` / `defaults.prompt`) in `callers/<callerId>.json`, and set `"clickBehavior": "conversation"` either in `defaults` or the request:

```json
{
  "eventKey": "backup-alert-2026-12-15",
  "title": "Backup volume at 94%",
  "body": "/srv/ops/backups has 3.1 GB free. Nightly pg_dump could not complete.",
  "severity": "critical",
  "sensitive": true,
  "clickBehavior": "conversation",
  "conversation": { "project": "backups" }
}
```

Tapping the notification asks for confirmation before creating an Agent; cancelling leaves the event details readable without starting a session. Once confirmed, tapping the notification again from either mobile or desktop reopens the same conversation.

For full `config.json` and `callers/*.json` schemas, declarative webhook mapping examples (Alertmanager, Grafana, Uptime Kuma, Gatus), attachment encoding, retry semantics, and HTTP error codes, see the **[Configuration & API Reference](docs/api.md)**.

## Privacy & Data Model

- **Strict host-side storage**: All plugin state lives under an owner-only directory inside `$PASEO_HOME`:

```text
$PASEO_HOME/paseo-notify/     # mode 0700, daemon user only
├── config.json               # mode 0600/0400 — listen address, retention, conversation targets
├── callers/                  # mode 0700 — per-caller configs (<callerId>.json, mode 0600/0400)
├── events.sqlite             # full event bodies, tags, status timestamps, conversation IDs & snapshots
└── attachments/              # mode 0700 — content-addressed (SHA-256) PNG/JPEG/PDF files
```

- **Push & model boundaries**: Non-sensitive notifications include `title` and up to the first 120 characters of `body` in push payloads (delivered via Paseo's push path, including Expo on mobile). Setting `sensitive: true` (or `policy.requireSensitive: true`) replaces them with `"Paseo Notify"` / `"Open Paseo to view this notification."`. Full details, tags, and attachments are fetched over authorized Paseo plugin RPC. Event data is never sent to a model provider until the user explicitly confirms starting a conversation.
- **Attachment previews**: Images preview on all Paseo clients; PDFs preview on web/desktop (mobile displays a limitation notice).

## Documentation

- [Configuration & API Reference](docs/api.md) — `config.json` & `callers/*.json` schemas, declarative webhook mappings, `POST`/`GET` endpoints, conversation allowlists, attachments, SSH/private-network submission, and error codes

## License

MIT License — see [LICENSE](LICENSE).
