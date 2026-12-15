# Configuration & API Reference

**English** | [简体中文](api.zh-CN.md)

This document covers the complete `config.json` schema, caller authentication and authorization policies, HTTP-over-Unix-Socket endpoints, conversation override rules, attachment validation, and error codes for `paseo-notify`.

## Configuration (`config.json`)

Path: `$PASEO_HOME/paseo-notify/config.json` (default: `~/.paseo/paseo-notify/config.json`).

The daemon user must own both the directory and the file, with owner-only permissions (`0700` on the directory, `0600` on `config.json`). Unknown keys and duplicate JSON keys are rejected. Processes running under the same OS UID share the host filesystem trust boundary; caller credentials provide logical isolation and per-caller least-privilege policy enforcement.

### Schema

| Key | Type | Required | Constraints & Behavior |
| --- | --- | --- | --- |
| `schemaVersion` | `1` | Yes | Required integer `1`. Legacy `tokens` configs are rejected. |
| `callers` | `Record<string, CallerConfig>` | Yes | Map of immutable caller IDs (`^[a-zA-Z0-9._-]{1,128}$`) to caller configs. Empty `{}` is allowed (disables submission socket while keeping Paseo history RPCs available). |
| `socketPath` | `string` | No | Absolute path for the Unix submission socket. Its parent directory must be private (`0700`) and owned by the daemon user, and the path must fit platform socket length limits. Default: `$PASEO_HOME/paseo-notify/submit.sock` (mode `0600`). |
| `retentionDays` | `number` | No | Integer `1`–`365` (default: `30`). Daemon-accepted events whose `acceptedAt` is older than this window—along with unreferenced attachment files—are purged on startup and every hour. Failed records are kept for explicit replay. |
| `conversation` | `object` | No | Default Agent target when `clickBehavior` is `"conversation"`: `{ cwd, provider, modeId?, thinkingOptionId? }`. `cwd` must be an absolute path to an existing directory; `provider` must match `<provider>/<model>` (`^[^/\s]+/[^\s]+$`, max 256 chars); `modeId` and `thinkingOptionId` match `^[A-Za-z0-9._-]{1,128}$`. |
| `conversationOverrides` | `object` | No | Optional allowlist for per-notification `conversation` overrides: `projects` (alias → absolute directory) and `models` (`<provider>/<model>` → `{ modeIds?, thinkingOptionIds? }`). |

### Caller & Key Schema

Each entry in `callers.<callerId>`:

| Field | Type | Default | Constraints & Behavior |
| --- | --- | --- | --- |
| `enabled` | `boolean` | `true` | When `false`, rejects all auth requests and blocks first-time Agent creation for this caller's events (existing conversations remain reusable by Paseo users). |
| `keys` | `KeyConfig[]` | *(required)* | `0`–`5` keys for zero-downtime rotation. Each key has `{ id, tokenHash, expiresAt?, revokedAt? }`. `id` (`^[A-Za-z0-9_-]{4,32}$`) and `tokenHash` (`^sha256:[0-9a-f]{64}$`) must be globally unique across all callers. `revokedAt` revokes immediately when set; `expiresAt` is evaluated against server time on every request. |
| `policy.allowedSources` | `string[]` | `[callerId]` | Non-empty deduplicated list of permitted `source` values. |
| `policy.allowAttachments` | `boolean` | `false` | Must be `true` to submit attachments. |
| `policy.maxSeverity` | `string` | `"critical"` | Maximum allowed severity (`info < warning < error < critical`). |
| `policy.requireSensitive` | `boolean` | `false` | When `true`, forces `sensitive: true` on all submissions and failed-event retries (never downgrades; does not return `403`). |
| `policy.conversation` | `object` | `{ enabled: false }` | `{ enabled, allowedProjects?, allowedModels?, allowedModeIds? }`. When `enabled: true` and an allowlist is omitted, only the corresponding global default (`conversation.cwd`, `conversation.provider`, or default `modeId`) is permitted. When `allowedProjects` is set, requests must explicitly specify an allowed project (no fallback to global default `cwd`). |

#### Generating a Token & `tokenHash`

Tokens have the format `pn_<keyId>.<secret>` where `<secret>` is a high-entropy URL-safe random string (32–128 chars; 32 random bytes base64url recommended). `tokenHash` is the SHA-256 of the complete UTF-8 token string without trailing newline:

```bash
TOKEN="pn_backup01.$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')"
printf 'sha256:%s\n' "$(printf '%s' "$TOKEN" | sha256sum | awk '{print $1}')"
```

### Full example

```json
{
  "schemaVersion": 1,
  "retentionDays": 30,
  "callers": {
    "backup-job": {
      "enabled": true,
      "keys": [
        {
          "id": "backup01",
          "tokenHash": "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
          "expiresAt": "2027-12-31T23:59:59Z"
        }
      ],
      "policy": {
        "allowedSources": ["backup-job", "pg-dump"],
        "allowAttachments": true,
        "maxSeverity": "critical",
        "requireSensitive": true,
        "conversation": {
          "enabled": true,
          "allowedProjects": ["backups"],
          "allowedModels": ["openai/gpt-5"],
          "allowedModeIds": ["default"]
        }
      }
    },
    "disk-monitor": {
      "keys": [
        {
          "id": "disk01",
          "tokenHash": "sha256:fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210"
        }
      ]
    }
  },
  "conversation": {
    "cwd": "/srv/ops/default-workspace",
    "provider": "openai/gpt-5",
    "modeId": "default",
    "thinkingOptionId": "medium"
  },
  "conversationOverrides": {
    "projects": {
      "backups": "/srv/ops/backups",
      "web": "/srv/apps/web"
    },
    "models": {
      "anthropic/claude-sonnet": {
        "modeIds": ["default", "plan"],
        "thinkingOptionIds": ["low", "high"]
      }
    }
  }
}
```

After editing `config.json` (write to a `0600` temp file and atomically rename), reload the plugin with `paseo plugin reload paseo-notify`.

### Conversation override & snapshot rules

When a notification sets `clickBehavior: "conversation"`:

1. Both global config (`conversation` / `conversationOverrides`) and `caller.policy.conversation` must authorize the resolved target (`project`, `cwd`, `provider`, `modeId`, `thinkingOptionId`).
2. The resolved target (with canonicalized `cwd`) is snapshotted with the event at submission time.
3. Before creating an Agent for the first time, the server independently verifies user confirmation, `clickBehavior === "conversation"`, caller enabled status, caller policy, global allowlists, and that the project alias still resolves to the exact same canonical directory.
4. Supplying `conversation` (including `{}`) while `clickBehavior` is `"details"` is rejected with `400` (`invalid_conversation_options`).
5. **Migration & legacy events**: Legacy `tokens` configs must be migrated manually to `schemaVersion: 1` (`callers`). Caller IDs are immutable persistent identities—never reassign a deleted caller ID to a different service. Legacy conversation events stored without a target snapshot remain readable in Notification Details, cannot start a new Agent, and any already-associated `conversationId` remains reusable by authorized Paseo users even if the caller is later disabled.

## HTTP API

All endpoints are served over the Unix domain socket (`submit.sock`):

- Authentication: single `Authorization: Bearer pn_<keyId>.<secret>` header (duplicate headers rejected)
- Content type for `POST`: single `Content-Type: application/json` (optional `charset=utf-8`) and at most one `Content-Encoding: identity` header (otherwise `415`)
- Maximum request body: **12 MiB** (`12 * 1024 * 1024` bytes); duplicate JSON keys and `__proto__` keys are rejected (`400`)
- Server timeouts & limits: `headersTimeout: 10s`, `requestTimeout: 30s`, `keepAliveTimeout: 5s`, `maxHeaderSize: 16 KiB`, `maxRequestsPerSocket: 100`
- All responses include `Cache-Control: no-store`

### `POST /v1/notifications`

Submit a notification or replay an existing `eventKey` for the authenticated caller.

#### Request body

Unknown keys and duplicate JSON keys are rejected.

| Field | Type | Required | Constraints & Default |
| --- | --- | --- | --- |
| `eventKey` | `string` | Yes | Trimmed, 1–128 chars. Caller-scoped idempotency key. |
| `source` | `string` | Yes | Trimmed, 1–128 chars, no control chars. Must be in `caller.policy.allowedSources` (default `[callerId]`). |
| `title` | `string` | Yes | Trimmed, 1–160 chars. Notification title. |
| `body` | `string` | Yes | Trimmed, 1–32,768 chars. Full event text. |
| `severity` | `string` | No | `"info"` (default), `"warning"`, `"error"`, or `"critical"`. Bounded by `caller.policy.maxSeverity`. |
| `occurredAt` | `string` | No | ISO 8601 / RFC 3339 datetime with timezone offset (e.g. `2026-12-13T01:30:00Z`). Historical timestamps are permitted. Defaults to server receive time. |
| `sensitive` | `boolean` | No | Default `false`. Automatically upgraded to `true` when `caller.policy.requireSensitive` is `true`. |
| `clickBehavior` | `string` | No | `"details"` (default) or `"conversation"`. |
| `conversation` | `object` | No | Only valid when `clickBehavior` is `"conversation"`. Optional keys: `project`, `provider`, `modeId`, `thinkingOptionId`. |
| `attachments` | `array` | No | Requires `caller.policy.allowAttachments: true`. Max 2 objects: `{ name, mime, base64 }`. `name`: 1–128 chars without `/` `\` or control chars. `mime`: `"image/png"`, `"image/jpeg"`, or `"application/pdf"`. Decoded size ≤ 4 MiB; magic bytes must match `mime`. |

#### Response (`201 Created`)

```json
{
  "id": "b7f8c3a0-4e1d-4d8c-9f2a-1c3e5a7b9d0f",
  "status": "accepted",
  "acceptedAt": "2026-12-13T01:30:00.123Z",
  "openedAt": null,
  "rateLimit": { "scope": "plugin", "remaining": 2 }
}
```

#### Delivery, idempotency, and retry semantics

- Validation and caller authorization run **before** deduplication or persistence. Unauthorized (`403`) or invalid (`400`) requests are neither stored nor sent.
- New events receive **one synchronous delivery attempt** through Paseo's notifications API using the event `id` as the push key.
- Limits return `429` and delivery transport failures return `503 delivery_failed`. The plugin does not queue or automatically retry. If submitting again, reuse the original `eventKey`.
- Replaying an `eventKey` whose record is still `failed` **re-authorizes the stored original event** against the caller's current policy (upgrading `sensitive` monotonically if `requireSensitive` was enabled) before retrying delivery with its original push key. Concurrent submissions for the same `eventKey` share one delivery attempt.
- Replaying an `eventKey` that is already `accepted` or `opened` returns `201` with its current status without sending another push.

### Plugin notification quota

Successful POST and GET responses, application 429 responses and delivery failures include `rateLimit`. Its `scope` is always `plugin`. **`remaining` counts whole notifications available to this caller inside the plugin only.** It is the smaller of the caller and shared plugin balances. Paseo enforces its own limits and can return `paseo_rate_limited` even with a positive plugin balance.

Both buckets start full on startup or reload. The plugin holds 10 tokens and replenishes one every 6 seconds. Each `callerId` holds 3 and replenishes one every 12 seconds across all its keys. Each Paseo send attempt spends one from each bucket, including failed, rate-limited and deduplicated attempts. Lookups, accepted or opened replays and requests joining an in-flight attempt spend no extra tokens. Local limits reject new events before storing events or attachments.

In this HTTP 429 example, Paseo declined delivery while the caller still has two plugin tokens available. The plugin keeps the event as `failed`. The response omits both the `retryAfter` field and the `Retry-After` header.

```json
{
  "error": "Request could not be completed",
  "code": "paseo_rate_limited",
  "rateLimit": {
    "scope": "plugin",
    "remaining": 2
  }
}
```

### `GET /v1/notifications/:id`

Look up a notification owned by the authenticated caller. Returns `200 OK` with `{ id, status, acceptedAt, openedAt, rateLimit }`. Events owned by another caller return `404`.

### Error responses

Error responses intentionally return a generic message to avoid leaking filesystem paths, credentials, or event content:

```json
{
  "error": "Request could not be completed",
  "code": "forbidden_source"
}
```

| HTTP Status | `code` | Meaning |
| --- | --- | --- |
| `400` | `invalid_notification` | Request body failed schema validation (or invalid/duplicate-key JSON, where `code` is omitted). |
| `400` | `invalid_conversation_options` | Disallowed global option, nonexistent `cwd`, or `conversation` provided with `clickBehavior: "details"`. |
| `400` | `invalid_attachment` | Unsupported MIME type, decoded size > 4 MiB, or file magic bytes do not match `mime`. |
| `401` | *(omitted)* | Missing, duplicate, invalid, expired, or revoked credential, or caller disabled (`WWW-Authenticate: Bearer`). |
| `403` | `forbidden_source` / `forbidden_severity` / `forbidden_attachment` / `forbidden_conversation` | Authenticated caller is not authorized by its `policy`. |
| `404` | *(omitted)* | Unknown route or notification ID not found for this caller. |
| `405` | *(omitted)* | Unsupported HTTP method on a known route (`Allow` header included). |
| `413` | *(omitted)* | Request body exceeds 12 MiB. |
| `415` | *(omitted)* | Missing, duplicate, or unsupported `Content-Type` or `Content-Encoding` on `POST`. |
| `429` | `caller_rate_limited` / `global_rate_limited` / `paseo_rate_limited` | Caller, shared plugin or Paseo notification limit reached. |
| `503` | `delivery_failed` | Paseo daemon did not accept the notification; retry with the same `eventKey`. |

## Remote Submission over SSH

Keep credentials in a `0600` `curl` config file on the host (`header = "Authorization: Bearer pn_..."`) and reference it with `-K` rather than interpolating tokens into SSH command strings or process arguments:

```bash
ssh dev-service 'curl -sS --unix-socket ~/.paseo/paseo-notify/submit.sock \
  -K ~/.paseo/paseo-notify/mac-backup.curl \
  -X POST http://localhost/v1/notifications \
  -H "Content-Type: application/json" \
  -d @-' <<'EOF'
{
  "eventKey": "mac-sync-2026-12-13",
  "source": "mac-backup",
  "title": "Local archive finished",
  "body": "Uploaded 420 MB in 18s."
}
EOF
```
