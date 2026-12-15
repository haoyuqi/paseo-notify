# User Guide

**English** | [简体中文](guide.zh-CN.md)

This guide covers day-to-day setup and operational workflows for `paseo-notify` (`schemaVersion: 2`). For complete configuration schemas and HTTP contract details, see the [Configuration & API Reference](api.md). For copyable, test-validated JSON files, see [`examples/`](../examples/README.md).

## Agent Conversations

Notifications open the **Notification Details** screen by default (`clickBehavior: "details"`). To let a notification launch a confirmation-gated Agent conversation:

1. Configure a default `conversation` target (and optional `conversationOverrides` allowlists for `projects` and `models`) in `$PASEO_HOME/paseo-notify/config.json`. See [`examples/config.conversation.json`](../examples/config.conversation.json).
2. In `$PASEO_HOME/paseo-notify/callers/<callerId>.json`, enable `policy.conversation.enabled: true` (optionally restricting `allowedProjects`, `allowedModels`, and `allowedModeIds`), and optionally set `defaults.clickBehavior`, `defaults.conversation`, and server-side `defaults.prompt`. See [`examples/callers/backup-conversation.json`](../examples/callers/backup-conversation.json).
3. Reload the plugin (`paseo plugin reload paseo-notify`) and submit a notification with `"clickBehavior": "conversation"` (or inherit it from `defaults.clickBehavior`):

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

### Safety & Reuse Guarantees

- **Explicit confirmation**: Tapping the notification asks for confirmation before creating an Agent. Cancelling leaves the notification details readable without sending data to a model provider.
- **Cross-device reuse**: Once confirmed, tapping the notification again from either mobile or desktop reopens the same Agent conversation.
- **Prompt isolation & fail-closed checks**: `defaults.prompt` is server-side only (never accepted from request payloads) and is framed separately from JSON-serialized `Untrusted event data:`. Both the resolved conversation target and `defaults.prompt` are snapshotted at submission; before first-time Agent creation, the server re-verifies caller `enabled` state, policy, canonical directory (`realpathSync`), and that `defaults.prompt` has not been modified or removed. Already-associated conversations remain reusable.

## Declarative JSON Mapping

Callers that submit non-standard JSON payloads can configure a `mapping` block in `callers/<callerId>.json` to extract `title`, `body`, and optional `eventKey`, `source`, `occurredAt`, `severity`, and `sensitive` fields before standard validation and policy enforcement.

- Unmapped fields are ignored.
- `clickBehavior`, `conversation`, `attachments`, and `prompt` are never mapped from incoming payloads.
- See [`examples/callers/generic-webhook.json`](../examples/callers/generic-webhook.json) for a validated generic example and [Declarative Field Mapping](api.md#declarative-field-mapping-mapping) for the complete syntax.

## Remote & Cross-Host Submission

`paseo-notify` serves plaintext HTTP/1.1 and refuses public or wildcard binds (`0.0.0.0`, `::`).

### Over SSH (loopback default)

Keep `listen.host` as `127.0.0.1` (default) and submit over SSH:

```bash
ssh user@your-host 'curl -sS -K ~/.paseo/paseo-notify/mac-backup.curl \
  -X POST http://127.0.0.1:6766/v1/notifications \
  -H "Content-Type: application/json" \
  -d @-' <<'EOF'
{
  "eventKey": "mac-sync-2026-12-15",
  "title": "Local archive finished",
  "body": "Uploaded 420 MB in 18s."
}
EOF
```

### Over Docker / Tailscale / Private Network

Set `listen.host` in `config.json` to a specific private IPv4 (`127.0.0.0/8`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `100.64.0.0/10`) or private IPv6 (`::1`, `fc00::/7`) interface IP, and reload the plugin. Because the endpoint is plaintext HTTP/1.1, prefer an independently encrypted transport (Tailscale, WireGuard, SSH forwarding, or a local TLS reverse proxy) rather than an unencrypted shared LAN.

## Key Rotation & Caller Lifecycle

Each caller file supports `0`–`5` entries in `keys[]`, with optional `expiresAt` and `revokedAt` (ISO 8601 timestamps with timezone offset).

### Zero-downtime rotation

1. Generate a new structured token (`pn_<newKeyId>.<secret>`) and compute its `sha256:` hash.
2. Append the new key to `keys[]` in `callers/<callerId>.json` (keep the old key active).
3. Run `paseo plugin reload paseo-notify`.
4. Update the submitting script or service to use the new token.
5. Mark the old key with `"revokedAt"` (or remove it from `keys[]`) and reload the plugin again.

### Disabling or retiring a caller

- Set `"enabled": false` in `callers/<callerId>.json` and reload to immediately reject all HTTP auth requests and block first-time Agent creation for that caller's events (existing conversations remain openable).
- `<callerId>` (the filename stem) is the persistent event ownership identity in SQLite. Never recycle a deleted `<callerId>` for a different service.

## Migrating from `schemaVersion: 1` (v0.1.x)

`schemaVersion: 2` replaces the Unix socket and inline `callers` in `config.json` with the private HTTP listener and per-caller files:

1. Update `$PASEO_HOME/paseo-notify/config.json` (`0600` or `0400`):
   - Set `"schemaVersion": 2`.
   - Remove `socketPath` and inline `callers`.
   - Optionally add `"listen": { "host": "127.0.0.1", "port": 6766 }` (default if omitted).
2. Create `$PASEO_HOME/paseo-notify/callers/` with mode `0700`, and move each caller into `callers/<callerId>.json` (`0600` or `0400`) with `"schemaVersion": 2`. Preserve the exact `<callerId>` filename stem so existing event ownership is retained.
3. Replace legacy plaintext tokens with structured tokens (`pn_<keyId>.<secret>`) and store only their `sha256:` hashes in `keys[]`.
4. Update callers from `curl --unix-socket ...` to `http://127.0.0.1:6766/v1/notifications` (or your configured private `listen` address).
5. Reload the plugin (`paseo plugin reload paseo-notify`). Existing `events.sqlite` databases migrate transactionally on startup while preserving timestamps, attachments, and conversation associations.
