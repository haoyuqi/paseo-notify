# paseo-notify

**English** | [简体中文](README.zh-CN.md)

Turn [Paseo](https://paseo.sh) into a notification hub for your own server: route alerts from local services, Docker containers, cron jobs, backup scripts, and internal webhooks straight to your paired Paseo mobile and desktop clients — **no extra push service, no public exposure, and no automatic Agent triggers**.

Your scripts and services submit JSON to a private HTTP endpoint (`127.0.0.1:6766` by default, or a configured private/LAN/Tailscale IP), Paseo delivers the alert, and the full event body and attachments stay on your host. Review the alert first. If the event supports Agent conversations, you can then confirm to start an investigation with the event context and optional operator guidance.

Each conversation uses one prompt, in order of precedence from an authorized request `prompt` to the caller’s `defaults.prompt` to the built-in prompt. Standard conversation requests with a valid `prompt` receive 403 unless `policy.conversation.allowPrompt` is enabled.

> [!WARNING]
> **Prompt injection risk.** Enabling `policy.conversation.allowPrompt` lets every valid token for that caller supply Agent instructions. The plugin validates format and length but does not detect or filter prompt injection. Both request prompts and `defaults.prompt` fully replace the built-in safety instructions. Enable this only for trusted callers. Keep unreviewed log, ticket and webhook text out of `prompt`.

> [!NOTE]
> Built for personal Paseo daemons. Paseo's notification API (`>= 0.20.3`) delivers alerts to paired clients on the daemon without per-user recipient targeting, and any client authorized on that daemon can read event details. Caller tokens isolate submitters on the HTTP API, not daemon recipients.
>
> **Transport security**: `paseo-notify` serves plaintext HTTP/1.1 and refuses public or wildcard binds (`0.0.0.0`, `::`). Use loopback (`127.0.0.1:6766`) with SSH forwarding or a TLS reverse proxy, or bind a private interface only on an independently encrypted network (such as Tailscale).

## Features

- **Unified private HTTP entry**: Submit events over HTTP (`127.0.0.1:6766` by default) with per-caller SHA-256 hashed keys (`pn_<keyId>.<secret>`), multi-key rotation, least-privilege policies, ingress throttling, and tiered body limits.
- **Per-caller config, defaults & declarative JSON mapping**: Each caller lives in `$PASEO_HOME/paseo-notify/callers/<callerId>.json`. Send minimal JSON (`{ "title": "...", "body": "..." }`) with server-side defaults, or map non-standard webhook JSON declaratively without custom code.
- **Silent delivery**: Set `silent: true` for Inbox-only notifications with the usual unread badge and quota.
- **Rate limits & idempotent retries**: Separate HTTP ingress limits and notification delivery quotas, bounded storage backlog caps, and caller-scoped `eventKey` idempotency with no background retry queue.
- **Agent conversations**: Every notification opens its details first. For events configured with `clickBehavior: "conversation"`, select **Start conversation** below the message and confirm to share the event and server-side guidance. Choose **Open conversation** to resume the same investigation on another device. You can also share attachment paths with the Agent.
- **Attachments and privacy**: Each notification supports up to two PNG, JPEG, or PDF files (4 MiB each). You can restrict file types per caller. Paseo Notify validates attachments before storage and supports previews across devices. Sensitive notifications use a generic push summary.
- **In-app Inbox**: Open the Inbox from the sidebar or desktop Command Center. Browse the list and details side by side on wide screens or one at a time on mobile. Filter by read status, source or severity, search titles and bodies, view bodies rendered as Markdown by default in Paseo, and preview attachments. Once details load, the alert is marked as read and stays in place in the current Unread view. If a push fails to open while offline, the alert stays unread and reloads on reconnect.
- **Durable SQLite state & automatic retention**: Survives daemon restarts and automatically purges expired daemon-accepted events and unreferenced attachments (default: 30 days).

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

<p align="center">
  <img src="assets/promo-inbox-hero.jpg" alt="Paseo Notify self-hosted notification inbox on desktop and mobile" width="100%" />
</p>

<table>
  <tr>
    <td align="center" width="50%">
      <img src="assets/promo-architecture.jpg" alt="Private HTTP ingestion, host-only SQLite storage, and paired client delivery architecture" width="100%" />
    </td>
    <td align="center" width="50%">
      <img src="assets/promo-mobile-recovery.jpg" alt="Mobile sidebar badge, in-app Inbox, and confirmation-gated notification detail" width="100%" />
    </td>
  </tr>
  <tr>
    <td align="center" width="50%">
      <img src="assets/promo-agent-triage.jpg" alt="Notification details before and after selecting Start conversation, with inline confirmation" width="100%" />
    </td>
    <td align="center" width="50%">
      <img src="assets/promo-inbox-features.jpg" alt="Inbox search and filters, hidden sensitive previews, automatic read marking, and Agent confirmation" width="100%" />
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
   # On macOS, replace `sha256sum` with `shasum -a 256`:
   TOKEN_HASH="sha256:$(printf '%s' "$TOKEN" | sha256sum | awk '{print $1}')"
   cat > ~/.paseo/paseo-notify/callers/backup-job.json <<EOF
   {
     "schemaVersion": 2,
     "keys": [
       { "id": "backup01", "tokenHash": "${TOKEN_HASH}" }
     ],
     "defaults": {
       "severity": "error"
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

## Documentation

- [User Guide](docs/guide.md) — Inbox & silent delivery, attachments & PDF previews, Agent conversations, declarative JSON mapping, SSH & private-network submission, key rotation, and configuration migration
- [Examples](examples/README.md) — test-validated `config.json` and `callers/*.json` starter files
- [Configuration & API Reference](docs/api.md) — complete schemas, `mapping` syntax, HTTP endpoints, attachment encoding, retry semantics, quota, and error codes
- [Security Policy](SECURITY.md) — privacy & push/model boundaries, supported versions, and vulnerability reporting

## License

MIT License — see [LICENSE](LICENSE).
