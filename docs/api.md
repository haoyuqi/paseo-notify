# Configuration & API Reference

**English** | [简体中文](api.zh-CN.md)

This document covers the complete `config.json` and `callers/<callerId>.json` schemas (`schemaVersion: 2`), caller authentication and authorization policies, declarative field mappings, HTTP endpoints, conversation override rules, attachment validation, and error codes for `paseo-notify`.

For walkthroughs (Agent conversations, SSH/private-network submission, key rotation, and migrating from v0.1.x), see the [User Guide](guide.md). For validated starter files, see [`examples/`](../examples/README.md).

## Configuration Layout (`schemaVersion: 2`)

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
| `policy.allowAttachments` | `boolean` | `false` | Legacy shorthand: when `true` without `allowedAttachmentTypes`, allows all supported attachment MIME types (`image/png`, `image/jpeg`, `application/pdf`). Cannot be `false` when `allowedAttachmentTypes` is set. |
| `policy.allowedAttachmentTypes` | `string[]` | *(none)* | Non-empty deduplicated list of allowed attachment MIME types (`"image/png"`, `"image/jpeg"`, `"application/pdf"`). When both `allowedAttachmentTypes` and `allowAttachments` are omitted, all attachments are rejected with `403 forbidden_attachment`. When set (e.g. `["application/pdf"]`), only listed types are permitted and the caller automatically receives the 12 MiB attachment body limit. |
| `policy.maxSeverity` | `string` | `"critical"` | Maximum allowed severity (`info < warning < error < critical`). |
| `policy.allowSilentCritical` | `boolean` | `false` | Permit silent `critical` notifications. Otherwise these return 403. |
| `policy.requireSensitive` | `boolean` | `false` | Forces `sensitive: true` on all submissions and failed-event retries (monotonic upgrade). Recommended `true` for third-party webhooks. |
| `policy.conversation` | `object` | `{ enabled: false }` | `{ enabled, allowPrompt?, allowedProjects?, allowedModels?, allowedModeIds? }`. |
| `policy.conversation.allowPrompt` | `boolean` | `false` | Allow a trusted caller to override the default prompt. Requires conversation access. |
| `defaults.source` | `string` | `callerId` | Default `source` when omitted by request or mapping. Must be in `policy.allowedSources`. |
| `defaults.severity` | `string` | `"info"` | Default `severity`. Must not exceed `policy.maxSeverity`. |
| `defaults.silent` | `boolean` | `false` | Default for standard and mapped events. Explicit standard request values override this. |
| `defaults.sensitive` | `boolean` | `false` | Default `sensitive` flag (not enforcement — use `policy.requireSensitive: true` to enforce). |
| `defaults.clickBehavior` | `string` | `"details"` | Default `"details"` or `"conversation"` (`"conversation"` requires `policy.conversation.enabled: true`). |
| `defaults.conversation` | `object` | *(none)* | Default `{ project?, provider?, modeId?, thinkingOptionId? }` merged when `clickBehavior === "conversation"` (requires `policy.conversation.enabled: true` and must pass policy validation at startup). |
| `defaults.prompt` | `string` | *(none)* | Trusted server-side investigation guidance (1–4,096 chars, requires `policy.conversation.enabled: true`). Snapshotted at submission; if changed or removed before first Agent creation, creation fails closed. Used only when the request omits `prompt`. |
| `mapping` | `object` | *(none)* | Optional declarative webhook field mapping (see below). |

Each conversation uses one prompt, in order of precedence from an authorized request `prompt` to the caller’s `defaults.prompt` to the built-in prompt. Standard conversation requests with a valid `prompt` receive 403 unless `policy.conversation.allowPrompt` is enabled.

> [!WARNING]
> **Prompt injection risk.** Enabling `policy.conversation.allowPrompt` lets every valid token for that caller supply Agent instructions. The plugin validates format and length but does not detect or filter prompt injection. Both request prompts and `defaults.prompt` fully replace the built-in safety instructions. Enable this only for trusted callers. Keep unreviewed log, ticket and webhook text out of `prompt`.

#### Generating a Token & `tokenHash`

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
- **Tiered body size limits**: **256 KiB** for standard callers without attachment permissions, **512 KiB** for mapping callers, **12 MiB** for standard callers with `allowedAttachmentTypes` or `allowAttachments: true`.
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
| `attachments` | `array` | No | Requires `policy.allowedAttachmentTypes` containing each attachment's MIME type (or legacy `policy.allowAttachments: true`). Max 2 objects: `{ name, mime, base64 }` (`name`: 1–128 chars without `/`, `\`, or control chars; `mime`: `image/png`, `image/jpeg`, `application/pdf`; ≤ 4 MiB decoded). |

PNG and JPEG uploads are validated in an isolated worker (4096 pixels per side, 4 MiB per file). Invalid files and files with trailing data are rejected. Storage and previews use the original bytes, including any EXIF location metadata. Image validation failures return `400 invalid_attachment`. A full worker queue returns `503 delivery_failed`.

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

Standard callers with `policy.allowedAttachmentTypes` (or legacy `policy.allowAttachments: true`) may include up to 2 items in `attachments` whose `mime` is allowed by policy, each decoded to ≤ 4 MiB with strict standard Base64 (`[A-Za-z0-9+/]+={0,2}`, no whitespace or newlines) and matching magic bytes for `image/png`, `image/jpeg`, or `application/pdf`. PDF attachments are additionally verified before storage: corrupt, encrypted, > 200-page, oversized-MediaBox, decompression-bomb, and active/executable/embedded-feature PDFs (`/JavaScript`, `/JS`, `/OpenAction`, `/AA`, `/Launch`, `/GoToE`, `/GoToR`, `/RichMedia`, `/Movie`, `/Sound`, `/Rendition`, `/EmbeddedFile`, `/EmbeddedFiles`, `/SubmitForm`, `/ImportData`, `/ResetForm`, `/XFA`) are rejected with `400 invalid_attachment`.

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
| `400` | `invalid_attachment` | Unsupported MIME type, decoded size > 4 MiB, or magic bytes mismatch. |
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
| `503` | `delivery_failed` | Transport failure talking to the Paseo daemon (delivery confirmation may have been lost after downstream acceptance), or the PDF validation queue is temporarily busy (`PDF validation temporarily unavailable`, before persistence or quota consumption). Explicit-key callers can retry with the same `eventKey`; resubmitting without an `eventKey` may send a duplicate notification after a transport failure. |

For SSH, Docker, and private-network submission patterns, see [Remote & Cross-Host Submission](guide.md#remote--cross-host-submission).
