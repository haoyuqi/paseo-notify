# User Guide

**English** | [简体中文](guide.zh-CN.md)

This guide covers day-to-day setup and operational workflows for `paseo-notify` (`schemaVersion: 2`). For complete configuration schemas and HTTP contract details, see the [Configuration & API Reference](api.md). For copyable, test-validated JSON files, see [`examples/`](../examples/README.md).

## Notification Inbox & Silent Delivery

Accepted notifications stay browsable inside Paseo through the **Paseo Notify** sidebar entry (with a live unread badge that turns red when an unread `critical` alert exists) and the global desktop Command Center action (`Open Paseo Notify`).

- **Filtering & search**: Narrow the Inbox by read status (`Unread` / `All`), visible `source`, severity (`critical`, `error`, `warning`, `info`), and literal substring search across titles and bodies.
- **Layout and navigation**: On wide screens, select a notification on the left to read it on the right. On narrow screens, choose **Back to list** to return to your previous scroll position.
- **Automatic read status**: The Inbox starts on **Unread**. Opening the list alone leaves notifications unread. Once the details load, the unread dot disappears and the row stays in place. Switching tabs or changing the search, filters or host resets this view. Find previously read notifications under **All**.
- **Offline recovery**: If a push fails to open while offline or reconnecting, the alert stays unread. Paseo retries loading the details when the host reconnects.
- **Sensitive previews**: Notifications with `sensitive: true` always keep their title and hide body previews in the Inbox list; full bodies are shown on the detail screen, while OS pushes use a generic title and summary.
- **Silent (Inbox-only) delivery**: Set `"silent": true` in the request payload (or `defaults.silent: true` in `callers/<callerId>.json`) to record an event directly into the unread Inbox without sending an OS push. Silent submissions still consume the normal delivery quota; silent `critical` events require `policy.allowSilentCritical: true`.
- **Lifecycle and retention**: Inbox read state is separate from the HTTP delivery lifecycle (`status`, `acceptedAt`, `openedAt`). Reading a notification does not extend its retention period (`retentionDays`, 30 days by default).

### Markdown in notification bodies

Use Markdown directly in `body` without adding fields or changing caller settings. The detail view renders both new and existing notifications by default.

```json
{
  "title": "Build complete",
  "body": "**Tests passed**\n\n- Branch: `main`\n- Duration: 36 seconds"
}
```

Titles stay as written. Inbox previews and push summaries for non-sensitive notifications retain markers such as asterisks and backticks. To preserve indentation and literal symbols in logs, wrap them in a code block using triple backticks.

## Attachments & PDF Previews

Attachments are disabled for every caller by default. To let a caller attach PNG, JPEG, or PDF files (up to 2 files per notification, 4 MiB max each):

1. Configure `policy.allowedAttachmentTypes` in `$PASEO_HOME/paseo-notify/callers/<callerId>.json` with only the MIME types that caller needs (for example, `["application/pdf"]` for report jobs).
2. Reload the plugin (`paseo plugin reload paseo-notify`).

### Behavior & Privacy Guarantees

- PNG and JPEG uploads are validated in an isolated worker (4096 pixels per side, 4 MiB per file). Invalid files and files with trailing data are rejected. Storage and previews use the original bytes, including any EXIF location metadata. Previews fit the available width and preserve the original aspect ratio.
- **Per-type enforcement**: Submissions containing disallowed MIME types are rejected (`403 forbidden_attachment`), including when retrying previously failed events.
- **Pre-storage PDF checks**: PDF attachments are validated on the server before being saved or charged against delivery quota; malformed, encrypted, oversized, or active/scripted/embedded-content PDFs are rejected (`400 invalid_attachment`).
- **On-demand multi-platform preview**: On the detail screen, PDF attachments start collapsed so opening a notification does not trigger unnecessary rendering. Select a PDF card to preview pages one at a time with Previous/Next controls, or open the fullscreen multi-page viewer with zoom on desktop, web, iOS, and Android. Raw PDF files stay on your host and are never sent to clients.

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

- **Explicit confirmation**: Open the notification and select **Start conversation** below the message. Review the inline prompt and choose **Confirm and start** to share the event with the selected model provider. **Cancel** keeps the details open without sharing the event.
- When starting a conversation, you can share attachment paths with the Agent. This is off by default. The initial prompt includes each file’s absolute host path and MIME type. The plugin sends no file contents. The model provider may retain these paths in conversation history, and the Agent may read the files if its tools have access to the host directory. Access can fail if the workspace is isolated or the files have expired. Sharing creates no copies and does not extend retention. If a file is missing, altered or no longer permitted, retry without sharing paths.
- **Cross-device reuse**: Open the same notification on your phone or desktop and select **Open conversation** to continue the existing conversation.
- **Client language adaptation**: When starting a new conversation, the client forwards its active Paseo interface locale (all 9 official Paseo languages and standard BCP-47 tags) so the Agent replies in that language by default unless the effective prompt specifies otherwise.
- Each conversation uses one prompt, in order of precedence from an authorized request `prompt` to the caller’s `defaults.prompt` to the built-in prompt. Standard conversation requests with a valid `prompt` receive 403 unless `policy.conversation.allowPrompt` is enabled.
- Submission snapshots the effective instructions and target. First creation rechecks caller, policy, canonical directory and prompt source. Revoking permission blocks retries and first starts for custom prompts. Changing or removing a default blocks first starts only for events using that default. Existing conversations remain reusable.

> [!WARNING]
> **Prompt injection risk.** Enabling `policy.conversation.allowPrompt` lets every valid token for that caller supply Agent instructions. The plugin validates format and length but does not detect or filter prompt injection. Both request prompts and `defaults.prompt` fully replace the built-in safety instructions. Enable this only for trusted callers. Keep unreviewed log, ticket and webhook text out of `prompt`.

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

## Migrating from v0.1.x

On first startup after an app update, the plugin recognizes the unversioned v0.1.1 `tokens` configuration and creates version 2 global and caller files. Skip the quick-start initialization. Caller IDs, retention and global conversation settings survive the upgrade. The database migration preserves events, attachments and linked conversations.

- Remove the Unix socket option from scripts and use `http://127.0.0.1:6766/v1/notifications`. Keep the same Bearer token. Socket submissions stop working until scripts switch to HTTP.
- Omit `source` or use the caller ID by default. Migrated callers retain attachment access and can use the global default conversation target when configured. Authorize additional projects, models and modes in caller policy.
- Active files hold hashes only. The private backup `config.v0.1.bak` contains old plaintext tokens. Protect it and securely remove it after verifying the upgrade and rotating credentials.
- Migration stops on invalid permissions, incompatible fields, conflicting caller files or a different existing backup. Preserve the original and resolve conflicts before retrying. Matching files from interrupted migrations are reused.
