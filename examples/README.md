# Examples

**English** | [简体中文](README.zh-CN.md)

Validated configuration examples for `paseo-notify` (`schemaVersion: 2`). Every JSON file in this directory is validated by automated tests against `loadConfig`.

## Available Examples

| File | Purpose |
| --- | --- |
| [`config.conversation.json`](config.conversation.json) | Global `config.json` with `listen`, `retentionDays`, default `conversation`, and `conversationOverrides` allowlists. |
| [`callers/backup-job.json`](callers/backup-job.json) | Minimal first-party script caller with default `severity: "error"`. |
| [`callers/backup-conversation.json`](callers/backup-conversation.json) | Caller authorized for confirmation-gated Agent conversations, per-type attachments (`allowedAttachmentTypes`), `requireSensitive`, and a server-side `defaults.prompt`. |
| [`callers/generic-webhook.json`](callers/generic-webhook.json) | Generic declarative JSON `mapping` caller (synthetic payload format) demonstrating `path` fallbacks, `truncate`, `eventKey`, `occurredAt`, and `severity` `valueMap`. |

## How to Use an Example

1. Copy the desired file into `$PASEO_HOME/paseo-notify/` (or `$PASEO_HOME/paseo-notify/callers/<callerId>.json`) with owner-only permissions (`0600`).
2. Replace the placeholder `tokenHash` with a newly generated structured token hash:

   ```bash
   TOKEN="pn_backup01.$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')"
   # On macOS, replace `sha256sum` with `shasum -a 256`:
   printf 'sha256:%s\n' "$(printf '%s' "$TOKEN" | sha256sum | awk '{print $1}')"
   ```

   Also update paths (such as `cwd` / `projects`) to existing absolute directories on your host.
3. Reload the plugin:

   ```bash
   paseo plugin reload paseo-notify
   ```

> Verified third-party integration examples will be added under `examples/callers/` as they are tested end to end.
