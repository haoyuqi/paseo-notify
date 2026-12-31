# User Guide and API Reference

**English** | [简体中文](guide.zh-CN.md)

[Quick start](../README.md#quick-start) · [Configuration examples](../examples/README.md)

[Inbox](#notification-inbox--silent-delivery) · [Attachments](#attachments--pdf-previews) · [Agent conversations](#agent-conversations) · [Configuration](#configuration) · [HTTP API](#http-api) · [Remote submission](#remote--cross-host-submission) · [Key rotation](#key-rotation--caller-lifecycle) · [Migration](#migrating-from-v01x)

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

Attachments are off by default. Standard callers can submit up to two files per notification, each up to 4 MiB decoded. Merge this example into the global `config.json` to enable formats.

```json
{
  "attachments": {
    "allowedCategories": {
      "image": ["png", "jpeg"],
      "pdf": ["pdf"],
      "text": ["txt", "log", "json", "csv", "tsv", "markdown"]
    }
  }
}
```

Add grants under the caller’s `policy`. This example inherits all enabled images, permits only LOG and JSON text, and excludes PDFs.

```json
{
  "policy": {
    "allowedAttachmentCategories": { "image": true, "text": ["log", "json"] }
  }
}
```

Reload with `paseo plugin reload paseo-notify`. With category grants, the final extension (case-insensitive) and MIME must match the same enabled subtype. Unknown or duplicate subtypes, empty lists, mixed old and new fields on one caller, and grants outside the global selection fail config loading.

**Upgrading** keeps schema version 2. Existing files are read without rewriting. When global categories are absent, legacy callers keep their exact PNG/JPEG/PDF permissions and existing filename rules. Once configured, global limits also apply to legacy callers. Include all existing grants or narrow those callers first. Old and new callers may coexist. Existing files need no re-upload.

| Category | Subtype | Extensions | MIME |
| --- | --- | --- | --- |
| image | png | .png | `image/png` |
| image | jpeg | .jpg, .jpeg, .jpe, .jfif | `image/jpeg` |
| pdf | pdf | .pdf | `application/pdf` |
| text | txt | .txt | `text/plain` |
| text | log | .log | `text/plain` |
| text | json | .json | `application/json` |
| text | csv | .csv | `text/csv` |
| text | tsv | .tsv | `text/tab-separated-values` |
| text | markdown | .md, .markdown | `text/markdown` |

Text opens on demand in selectable plain-text pages. Markdown and HTML are never executed or rendered as markup. TXT, LOG and Markdown have no reliable content signature. Their labels cannot isolate sensitive content. Sharing paths with an Agent still requires separate confirmation.

### Behavior & Privacy Guarantees

- PNG and JPEG uploads are validated in an isolated worker (4096 pixels per side, 4 MiB per file). Invalid files and files with trailing data are rejected. Storage and previews use the original bytes, including any EXIF location metadata. Previews preserve the original aspect ratio and fit within the available width and a height of 560 logical pixels.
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
- When starting a conversation, you can share attachment paths with the Agent. This is off by default. The initial prompt includes each file’s absolute host path and MIME type. The plugin sends no file contents. The model provider may retain these paths in conversation history, and the Agent may read the files if its tools have access to the host directory. Access can fail if the workspace is isolated or the files have expired. Sharing creates no copies and does not extend retention. If a file is missing, altered or no longer permitted, the client suggests retrying without sharing paths. Reopen the confirmation and leave sharing unchecked.
- **Cross-device reuse**: Open the same notification on your phone or desktop and select **Open conversation** to continue the existing conversation.
- **Client language adaptation**: When starting a new conversation, the client forwards its active Paseo interface locale (all 9 official Paseo languages and standard BCP-47 tags) so the Agent replies in that language by default unless the effective prompt specifies otherwise.
- Each conversation uses one prompt, in order of precedence from an authorized request `prompt` to the caller’s `defaults.prompt` to the built-in prompt. Standard conversation requests with a valid `prompt` receive 403 unless `policy.conversation.allowPrompt` is enabled.
- Submission snapshots the effective instructions and target. First creation rechecks caller, policy, canonical directory and prompt source. Revoking permission blocks retries and first starts for custom prompts. Changing or removing a default blocks first starts only for events using that default. Existing conversations remain reusable.

> [!WARNING]
> **Prompt injection risk.** Enabling `policy.conversation.allowPrompt` lets every valid token for that caller supply Agent instructions. The plugin validates format and length but does not detect or filter prompt injection. Both request prompts and `defaults.prompt` fully replace the built-in safety instructions. Enable this only for trusted callers. Keep unreviewed log, ticket and webhook text out of `prompt`.

## Configuration

`schemaVersion: 2`

```text
$PASEO_HOME/paseo-notify/        # mode 0700, daemon user only
├── config.json                  # mode 0600 or 0400 — global listen, retention, conversation targets
├── callers/                     # mode 0700 — one <callerId>.json (mode 0600 or 0400) per caller
│   ├── backup-job.json
│   └── generic-webhook.json
├── events.sqlite
└── attachments/                 # mode 0700
```

- All directories must be owned by the daemon user with exact mode `0700` (no symlinks).
- All config files (`config.json` and `callers/*.json`) are opened with `O_NOFOLLOW`, validated via `fstat`, must be regular files owned by the daemon user with exact mode `0600` or `0400`, and ≤ 64 KiB each (max 128 caller files).
- Unknown keys, duplicate JSON keys (including escaped duplicates), `__proto__`, and unsupported `schemaVersion` values fail startup cleanly without leaking secrets.
- Unversioned v0.1.1 `tokens` configurations migrate on startup. Never reuse deleted caller IDs.

### Global `config.json`

| Key | Type | Required | Constraints & Behavior |
| --- | --- | --- | --- |
| `schemaVersion` | `2` | Yes | Required integer `2`. Rejects `schemaVersion: 1`, `socketPath`, and inline `callers`. |
| `listen` | `object` | No | `{ host?, port? }`. Defaults to `{ "host": "127.0.0.1", "port": 6766 }`. `port`: integer `1`–`65535`. `host` must be a private IPv4 (`127.0.0.0/8`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `100.64.0.0/10`) or private IPv6 (`::1`, `fc00::/7`) literal. Wildcards (`0.0.0.0`, `::`), hostnames, link-local, multicast, IPv4-mapped IPv6, zone IDs, and public IPs are rejected. |
| `attachments.allowedCategories` | `object` | No | Lists enabled subtypes per category. Only legacy grants work when absent. |
| `retentionDays` | `number` | No | Integer `1`–`365` (default: `30`). Daemon-accepted events older than this window (by `acceptedAt`), opened one-shot events without `acceptedAt` older than this window (by `openedAt`), and unreferenced attachments are purged on startup and hourly. Explicit-key `failed` records are kept for idempotent replay; one-shot (`eventKey` omitted) records that are definitively rate-limited are removed immediately, while unknown-outcome transport failures are retained with a 5-minute age threshold (swept on startup and hourly, excluding in-flight deliveries) and resubmitting without an `eventKey` may create a duplicate notification. |
| `conversation` | `object` | No | Default Agent target when `clickBehavior` is `"conversation"`: `{ cwd, provider, modeId?, thinkingOptionId? }`. |
| `conversationOverrides` | `object` | No | Optional allowlist for per-notification `conversation` overrides: `projects` (alias → absolute directory) and `models` (`<provider>/<model>` → `{ modeIds?, thinkingOptionIds? }`). |

See [`examples/config.conversation.json`](../examples/config.conversation.json) for a validated example.

### Per-Caller `callers/<callerId>.json`

The filename stem `<callerId>` (lowercase `.json` required; matches `^[a-zA-Z0-9._-]{1,128}$`; case-insensitive collisions and reserved names rejected) is the immutable caller identity. If `callers/` is missing or has no usable (enabled, non-revoked, non-expired) credentials, the HTTP listener is not started while Paseo history RPCs remain available.

| Field | Type | Default | Constraints & Behavior |
| --- | --- | --- | --- |
| `schemaVersion` | `2` | *(required)* | Required integer `2`. |
| `enabled` | `boolean` | `true` | When `false`, rejects all auth requests and blocks first-time Agent creation for this caller's events (existing conversations remain reusable). |
| `keys` | `KeyConfig[]` | *(required)* | `0`–`5` keys for zero-downtime rotation: `{ id, tokenHash, legacy?, expiresAt?, revokedAt? }`. `id` (`^[A-Za-z0-9_-]{4,32}$`) and `tokenHash` (`^sha256:[0-9a-f]{64}$`) must be globally unique across all caller files. |
| `policy.allowedSources` | `string[]` | `[callerId]` | Non-empty deduplicated list of permitted `source` values. When `mapping.source` is unset, `allowedSources` must include `defaults.source ?? callerId`. |
| `policy.allowedAttachmentCategories` | `object` | None | For each category, use `true` to inherit the global selection or a nonempty subset. Omitted categories are denied. |
| `policy.allowAttachments` | `boolean` | `false` | Legacy shorthand: when `true` without `allowedAttachmentTypes`, allows only the original MIME types (`image/png`, `image/jpeg`, `application/pdf`). Cannot be `false` when `allowedAttachmentTypes` is set. |
| `policy.allowedAttachmentTypes` | `string[]` | *(none)* | Non-empty deduplicated list of allowed attachment MIME types (`"image/png"`, `"image/jpeg"`, `"application/pdf"`). Without any attachment grant, all attachments are rejected with `403 forbidden_attachment`. When set (e.g. `["application/pdf"]`), only listed types are permitted and the caller automatically receives the 12 MiB attachment body limit. |
| `policy.maxSeverity` | `string` | `"critical"` | Maximum allowed severity (`info < warning < error < critical`). |
| `policy.allowSilentCritical` | `boolean` | `false` | Permit silent `critical` notifications. Otherwise these return 403. |
| `policy.requireSensitive` | `boolean` | `false` | Forces `sensitive: true` on all submissions and failed-event retries (monotonic upgrade). Recommended `true` for third-party webhooks. |
| `policy.conversation` | `object` | `{ enabled: false }` | `{ enabled, allowPrompt?, allowedProjects?, allowedModels?, allowedModeIds? }`. |
| `policy.conversation.allowPrompt` | `boolean` | `false` | Allow a trusted caller to override the default prompt. Requires conversation access. Combining `allowPrompt: true` with `mapping` fails configuration validation. Use `defaults.prompt` for mapped webhooks. Review the injection warning in [Agent conversations](#agent-conversations). |
| `defaults.source` | `string` | `callerId` | Default `source` when omitted by request or mapping. Must be in `policy.allowedSources`. |
| `defaults.severity` | `string` | `"info"` | Default `severity`. Must not exceed `policy.maxSeverity`. |
| `defaults.silent` | `boolean` | `false` | Default for standard and mapped events. Explicit standard request values override this. |
| `defaults.sensitive` | `boolean` | `false` | Default `sensitive` flag (not enforcement — use `policy.requireSensitive: true` to enforce). |
| `defaults.clickBehavior` | `string` | `"details"` | Default `"details"` or `"conversation"` (`"conversation"` requires `policy.conversation.enabled: true`). |
| `defaults.conversation` | `object` | *(none)* | Default `{ project?, provider?, modeId?, thinkingOptionId? }` merged when `clickBehavior === "conversation"` (requires `policy.conversation.enabled: true` and must pass policy validation at startup). |
| `defaults.prompt` | `string` | *(none)* | Trusted server-side investigation guidance (1–4,096 UTF-16 code units after trimming, requires `policy.conversation.enabled: true`). Snapshotted at submission; if changed or removed before first Agent creation, creation fails closed. Used only when the request omits `prompt`. |
| `mapping` | `object` | *(none)* | Optional declarative webhook field mapping (see below). |

#### Generating a Token & `tokenHash`

Replace `backup01` with the matching `keys[].id` from the caller file. Key IDs must be unique across callers.

```bash
TOKEN="pn_backup01.$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')"
printf 'sha256:%s\n' "$(printf '%s' "$TOKEN" | sha256sum | awk '{print $1}')"
# On macOS, replace `sha256sum` with `shasum -a 256`.
```

See [`examples/callers/backup-job.json`](../examples/callers/backup-job.json) and [`examples/callers/backup-conversation.json`](../examples/callers/backup-conversation.json) for validated caller configurations.

### Declarative Field Mapping (`mapping`)

When `mapping` is present in `callers/<callerId>.json`, incoming JSON objects are transformed into canonical events before validation and authorization. Unmapped fields in the webhook payload are ignored.

- **Path syntax**: dot-separated segments (`[A-Za-z0-9_-]{1,64}`) with optional `[0..99]` array index (max 10 traversal ops, max 256 chars; `__proto__`, `prototype`, `constructor` forbidden).
- **Supported fields** (strictly event data — `clickBehavior`, `conversation`, `attachments`, and `prompt` are never mapped):
  - `title` & `body` *(required)*: `{ path: string | string[], truncate?: boolean }` or `{ template: string, truncate?: boolean }` (`{{path}}` single-pass substitution, UTF-16 surrogate-safe opt-in truncation).
  - `eventKey` *(optional)*: `{ path }` or `{ template }` (no truncation; if configured, extraction failure returns `400`).
  - `source` *(optional)*: `{ path, valueMap?, default? }`.
  - `occurredAt` *(optional)*: `{ path }` (must resolve to ISO 8601 datetime with timezone offset).
  - `severity` *(optional)*: `{ path, valueMap?, default? }`.
  - `sensitive` *(optional)*: `{ path, valueMap?, default? }`.

See [`examples/callers/generic-webhook.json`](../examples/callers/generic-webhook.json) for a validated mapping configuration.

After editing `config.json` or `callers/*.json`, reload with `paseo plugin reload paseo-notify`.

## HTTP API

All endpoints are served over HTTP/1.1 at `http://<listen.host>:<listen.port>` (default `http://127.0.0.1:6766`):

- **Authentication**: single `Authorization: Bearer pn_<keyId>.<secret>` header (duplicate headers rejected). Migrated keys marked `legacy: true` accept the original Bearer token. Omit this flag on new keys.
- **Exact routes**: `POST /v1/notifications` and `GET /v1/notifications/<uuid>`. Query strings, absolute-form URLs, `Expect: 100-continue` (`417`), trailers, conflicting `Content-Length`/`Transfer-Encoding`, and `GET` bodies are rejected.
- **Content type for `POST`**: single `Content-Type: application/json` (optional `charset=utf-8`), at most one `Content-Encoding: identity` (`415`), and either `Content-Length` or `Transfer-Encoding: chunked` (otherwise `411`).
- **Tiered body size limits**: **256 KiB** for standard callers without attachment permissions, **512 KiB** for mapping callers, **12 MiB** for standard callers with attachment grants.
- **Ingress protection**: max 64 global / 16 per-IP TCP connections, 20 auth failures/min/IP (`429 ingress_rate_limited`), max 8 global / 2 per-caller concurrent body reads, `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`, and `Connection: close` on early rejections.

### `POST /v1/notifications`

Submit a notification (standard minimal JSON or mapped webhook payload) or replay an existing `eventKey`.

#### Standard request body (callers without `mapping`)

Unknown keys and duplicate JSON keys are rejected.

| Field | Type | Required | Constraints & Default |
| --- | --- | --- | --- |
| `title` | `string` | Yes | Trimmed, 1–160 chars. Notification title. |
| `body` | `string` | Yes | Trimmed, 1–32,768 chars. Full event text. Paseo renders detail bodies as Markdown by default without configuration. Titles, list previews and push summaries retain Markdown markers. Sensitive previews remain redacted. |
| `eventKey` | `string` | No | Trimmed, 1–128 chars, no control chars. Caller-scoped idempotency key. If omitted, the server generates a one-shot UUID (non-idempotent on retry). |
| `source` | `string` | No | Trimmed, 1–128 chars, no control chars. Defaults to `defaults.source ?? callerId`; must be in `policy.allowedSources`. |
| `severity` | `string` | No | `"info"`, `"warning"`, `"error"`, or `"critical"`. Defaults to `defaults.severity ?? "info"`. Bounded by `policy.maxSeverity`. |
| `occurredAt` | `string` | No | ISO 8601 datetime with timezone offset. Defaults to server receive time. |
| `silent` | `boolean` | No | Accept as unread in the Inbox without a system push. Normal quotas and retention apply. Retries keep the original stored mode. |
| `sensitive` | `boolean` | No | Defaults to `defaults.sensitive ?? false`; monotonically upgraded when `policy.requireSensitive: true`. |
| `clickBehavior` | `string` | No | `"details"` or `"conversation"`. Defaults to `defaults.clickBehavior ?? "details"`. |
| `prompt` | `string` | No | Conversation only, 1–4,096 UTF-16 code units after trimming. Replaces `defaults.prompt` entirely. Returns 403 without `allowPrompt`. |
| `conversation` | `object` | No | Only valid when effective `clickBehavior` is `"conversation"`. Optional keys: `project`, `provider`, `modeId`, `thinkingOptionId` (merged with `defaults.conversation`; changing `provider` drops default provider's `modeId`/`thinkingOptionId`). |
| `attachments` | `array` | No | Up to two authorized `{ name, mime, base64 }` entries. Names must be 1–128 characters without slashes, backslashes or control characters. See the format table above. |

#### Response (`201 Created`)

```json
{
  "id": "b7f8c3a0-4e1d-4d8c-9f2a-1c3e5a7b9d0f",
  "status": "accepted",
  "acceptedAt": "2026-12-15T01:30:00.123Z",
  "openedAt": null,
  "rateLimit": { "scope": "plugin", "remaining": 2 }
}
```

### Attachments

Use strict standard Base64 without whitespace. Text requires nonempty UTF-8 without controls except tabs, CR and LF. Strict JSON rejects duplicate keys, `__proto__` and nesting beyond 32 levels. CSV/TSV support doubled quotes, require consistent column counts and allow up to 100,000 records, 1,024 columns and 65,536 UTF-16 code units per field including quotes. Images and PDFs require matching signatures and content. PDF attachments are additionally verified before storage: corrupt, encrypted, > 200-page, oversized-MediaBox, decompression-bomb, and active/executable/embedded-feature PDFs (`/JavaScript`, `/JS`, `/OpenAction`, `/AA`, `/Launch`, `/GoToE`, `/GoToR`, `/RichMedia`, `/Movie`, `/Sound`, `/Rendition`, `/EmbeddedFile`, `/EmbeddedFiles`, `/SubmitForm`, `/ImportData`, `/ResetForm`, `/XFA`) are rejected with `400 invalid_attachment`.

```bash
B64="$(base64 -w 0 report.png)" # On macOS: base64 -i report.png | tr -d '\n'
```

### Idempotency & Retries

- **Explicit `eventKey`**: Re-submitting the same `eventKey` from the same caller while the event is `failed` retries delivery of the **original stored event** (re-checked against current caller policy; `sensitive` is monotonically upgraded if `policy.requireSensitive: true` was enabled). Re-submitting after `accepted` or `opened` returns the existing status without sending again.
- **Omitted `eventKey` (one-shot)**: The server generates a fresh UUID per request. Retrying a `503 delivery_failed` without an `eventKey` may create a duplicate notification.
- **No background queue**: `paseo-notify` never queues or auto-retries; callers should implement backoff on `429` / `503`.

### Plugin notification quota

Delivery quota (`rateLimit: { scope: "plugin", remaining }`) is separate from HTTP ingress limits. The plugin holds 10 tokens (refill 1 / 6s) and each caller holds 3 tokens (refill 1 / 12s). Returned on successful `POST`/`GET` and on `429`/`503` responses except `ingress_rate_limited`.

### `GET /v1/notifications/<uuid>`

Look up a notification owned by the authenticated caller. Returns `200 OK` with `{ id, status, acceptedAt, openedAt, rateLimit }`. Events owned by another caller or non-UUID paths return `404`.

### Error responses

| HTTP Status | `code` | Meaning |
| --- | --- | --- |
| `400` | `invalid_notification` | Canonical event validation failed (or malformed/duplicate JSON / query string, where `code` is omitted). |
| `400` | `invalid_mapping_input` | Webhook payload could not satisfy the caller's `mapping` rules. |
| `400` | `invalid_conversation_options` | Disallowed global option, nonexistent `cwd`, or `conversation` or `prompt` provided with `clickBehavior: "details"`. |
| `400` | `invalid_attachment` | Unsupported MIME type, decoded size over 4 MiB, mismatched magic bytes, or failed image, text or PDF validation. |
| `401` | *(omitted)* | Missing, duplicate, invalid, expired, or revoked credential, or caller disabled (`WWW-Authenticate: Bearer`). |
| `403` | `forbidden_source` / `forbidden_severity` / `forbidden_silent_critical` / `forbidden_attachment` / `forbidden_conversation` | Authenticated caller is not authorized by its `policy`. |
| `404` | *(omitted)* | Unknown route or notification ID not found for this caller. |
| `405` | *(omitted)* | Unsupported HTTP method (`Allow` header included). |
| `411` | `length_required` | `POST` missing both `Content-Length` and `Transfer-Encoding: chunked`. |
| `413` | `payload_too_large` | Request body exceeds the caller's tiered size limit (256 KiB / 512 KiB / 12 MiB). |
| `415` | `unsupported_media_type` | Missing, duplicate, or unsupported `Content-Type` or `Content-Encoding` on `POST`. |
| `417` | *(omitted)* | `Expect` header (e.g. `100-continue`) is not supported. |
| `429` | `ingress_rate_limited` | Pre-auth IP failure limit or concurrent body-read cap exceeded. |
| `429` | `caller_rate_limited` / `global_rate_limited` / `paseo_rate_limited` | Caller, shared plugin, or Paseo delivery limit reached. |
| `503` | `storage_capacity_reached` | Unaccepted (`failed`) event backlog cap reached (`200`/caller or `1,000` global for explicit-key events; separate `50`/caller or `200` global cap for unknown-outcome one-shot events after reclaiming expired one-shot rows). Existing explicit-key failed events can still be retried. |
| `503` | `delivery_failed` | Transport failure talking to the Paseo daemon (delivery confirmation may have been lost after downstream acceptance), or image or PDF validation is temporarily unavailable before persistence or quota consumption. Explicit-key callers can retry with the same `eventKey`; resubmitting without an `eventKey` may send a duplicate notification after a transport failure. |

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

## Upgrading from v0.5.3

**Review every caller with `defaults.prompt` before upgrading.** In v0.5.3 the plugin appended these instructions to its built-in safeguards. A configured prompt now replaces them completely, even when `allowPrompt` is off. Remove the default to use the built-in instructions, or explicitly treat event data and attachments as untrusted, start with read-only checks and require authorization before changes or external actions. See the [backup example](../examples/callers/backup-conversation.json).

This change also affects older notifications when starting their first conversation. Changing or removing a saved default blocks the first start for events that captured the old text. Submit a new event with a fresh event key to use the updated instructions. Already linked conversations remain available.

## Migrating from v0.1.x

On first startup after an app update, the plugin recognizes the unversioned v0.1.1 `tokens` configuration and creates version 2 global and caller files. Skip the quick-start initialization. Caller IDs, retention and global conversation settings survive the upgrade. The database migration preserves events, attachments and linked conversations.

- Remove the Unix socket option from scripts and use `http://127.0.0.1:6766/v1/notifications`. Keep the same Bearer token. Socket submissions stop working until scripts switch to HTTP.
- Omit `source` or use the caller ID by default. Migrated callers retain attachment access and can use the global default conversation target when configured. Authorize additional projects, models and modes in caller policy.
- Active files hold hashes only. The private backup `config.v0.1.bak` contains old plaintext tokens. Protect it and securely remove it after verifying the upgrade and rotating credentials.
- Migration stops on invalid permissions, incompatible fields, conflicting caller files or a different existing backup. Preserve the original and resolve conflicts before retrying. Matching files from interrupted migrations are reused.

## Troubleshooting

- If the connection fails, check plugin logs, the bind address and caller keys. The HTTP listener requires at least one usable credential.
- For a 401, check that the token’s key ID matches the caller configuration and that the key is still active.
- If an accepted event produces no OS push, check the Inbox and look for `silent` in the request and caller defaults.
