# paseo-notify

**English** | [简体中文](README.zh-CN.md)

Send alerts from scheduled jobs, backup scripts and internal webhooks to [Paseo](https://paseo.sh). Review them on your phone or desktop and decide when to start an Agent investigation.

[Quick start](#quick-start) · [User guide](docs/guide.md) · [HTTP API](docs/guide.md#http-api)

## Screenshots

<p align="center">
  <img src="assets/promo-inbox-hero.jpg" alt="Paseo Notify self-hosted notification inbox on desktop and mobile" width="100%" />
</p>

<table>
  <tr>
    <td align="center" width="33%">
      <img src="assets/promo-mobile-recovery.jpg" alt="Mobile sidebar badge, in-app Inbox, and confirmation-gated notification detail" width="100%" />
    </td>
    <td align="center" width="33%">
      <img src="assets/promo-agent-triage.jpg" alt="Notification details before and after selecting Start conversation, with inline confirmation" width="100%" />
    </td>
    <td align="center" width="33%">
      <img src="assets/promo-inbox-features.jpg" alt="Inbox search and filters, hidden sensitive previews, automatic read marking, and Agent confirmation" width="100%" />
    </td>
  </tr>
</table>

## Features

- **Connect existing services.** Send a title and body over private HTTP or map incoming webhook fields per caller. Reuse an `eventKey` for idempotent retries.
- **Find the alert you need.** Filter by read status, source or severity, search titles and bodies, and preview images, PDFs and text files. [Attachment policies](docs/guide.md#attachments--pdf-previews) let you grant individual formats to each caller.
- **Choose when to get interrupted.** Send routine reports silently to the Inbox. Sensitive alerts use generic push text and hide body previews in the list while keeping titles visible.
- **Investigate across devices.** For eligible alerts, confirm before sharing event context with an Agent. Optionally share attachment paths and resume the same conversation on another device.

## Installation

`paseo-notify` is listed in the official [Paseo Plugin Directory](https://paseo.sh/plugins/haoyuqi/notify) as `haoyuqi/notify`. It requires **Paseo `>= 0.20.3`** and **Node.js `>= 22.18`** (provided by the Paseo runtime).

> Create `$PASEO_HOME/paseo-notify/config.json` and caller files under `$PASEO_HOME/paseo-notify/callers/` with owner-only permissions first (see [Quick Start](#quick-start)), as the plugin validates its configuration on startup.

- **Paseo App (Recommended)**: Open **Settings → Plugins**, find **Paseo Notify** in the official plugin directory (or enter `haoyuqi/notify`), and install.

- **From Git or a local clone** (for latest `main` or local development):

  ```bash
  paseo plugin add git:haoyuqi/paseo-notify
  # Or from a local clone:
  paseo plugin add /path/to/paseo-notify
  ```

## Quick Start

Run these commands in one shell for a fresh installation. Keep existing configuration when upgrading. Review [changes to default prompts since v0.5.3](docs/guide.md#upgrading-from-v053) or the [v0.1.x migration guide](docs/guide.md#migrating-from-v01x).

1. Create the owner-only state directory and `callers/` directory, write `config.json` (`schemaVersion: 2`), generate a structured caller token (`pn_<keyId>.<secret>`), and store only its SHA-256 hash in `callers/backup-job.json`:

   ```bash
   umask 077
   notify_dir="${PASEO_HOME:-$HOME/.paseo}/paseo-notify"
   mkdir -p -m 700 "$notify_dir"/callers
   cat > "$notify_dir"/config.json <<'EOF'
   {
     "schemaVersion": 2,
     "listen": {
       "host": "127.0.0.1",
       "port": 6766
     }
   }
   EOF
   chmod 600 "$notify_dir"/config.json

   TOKEN="pn_backup01.$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')"
   # On macOS, replace `sha256sum` with `shasum -a 256`:
   TOKEN_HASH="sha256:$(printf '%s' "$TOKEN" | sha256sum | awk '{print $1}')"
   cat > "$notify_dir"/callers/backup-job.json <<EOF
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
   chmod 600 "$notify_dir"/callers/backup-job.json

   # Store the caller credential in a 0600 file so it never appears in process args:
   printf 'header = "Authorization: Bearer %s"\n' "$TOKEN" > "$notify_dir"/backup-job.curl
   chmod 600 "$notify_dir"/backup-job.curl
   unset TOKEN TOKEN_HASH
   ```

2. Install via the [app](#installation) or run the first command below. For an existing installation, use the commented reload command instead.

   ```bash
   paseo plugin add haoyuqi/notify
   # If already installed before editing config:
   # paseo plugin reload paseo-notify
   paseo plugin logs paseo-notify
   ```

3. Send a minimal notification and query its status:

   ```bash
   curl -sS -K "$notify_dir"/backup-job.curl \
     -X POST http://127.0.0.1:6766/v1/notifications \
     -H "Content-Type: application/json" \
     -d '{
       "eventKey": "backup-2026-12-15",
       "title": "Nightly backup failed",
       "body": "pg_dump exited with code 1 after 120s timeout."
     }'

   # Paste the id from the POST response at the prompt
   printf "\nNotification ID: "
   read -r notification_id
   curl -sS -K "$notify_dir"/backup-job.curl \
     "http://127.0.0.1:6766/v1/notifications/$notification_id"
   ```

   `source` defaults to `defaults.source` or the caller filename (`backup-job`). `eventKey` may also be omitted for one-shot notifications (the server generates a UUID, without retry idempotency).

## Security and privacy

> [!NOTE]
> Built for personal Paseo daemons. Paseo's notification API (`>= 0.20.3`) delivers alerts to paired clients on the daemon without per-user recipient targeting, and any client authorized on that daemon can read event details. Caller tokens isolate submitters on the HTTP API, not daemon recipients.
>
> **Transport security**: `paseo-notify` serves plaintext HTTP/1.1 and refuses public or wildcard binds (`0.0.0.0`, `::`). Use loopback (`127.0.0.1:6766`) with SSH forwarding or a TLS reverse proxy, or bind a private interface only on an independently encrypted network (such as Tailscale).

Standard pushes include the title and up to 120 characters of the body. Confirming an Agent conversation shares event context with the model provider. Review the [prompt injection warning](docs/guide.md#agent-conversations) before enabling custom prompts.

## Documentation

- [User guide and API reference](docs/guide.md) · [Configuration](docs/guide.md#configuration) · [Errors](docs/guide.md#error-responses)
- [Caller integrations](examples/README.md) — five open-source tools, a custom Shell script and standalone configuration templates
- [Security Policy](SECURITY.md) — privacy & push/model boundaries, supported versions, and vulnerability reporting

## License

MIT License — see [LICENSE](LICENSE).
