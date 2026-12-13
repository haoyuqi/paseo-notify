# Configuration & API Reference

**English** | [简体中文](api.zh-CN.md)

This document covers the complete `config.json` schema, HTTP-over-Unix-Socket endpoints, conversation override rules, attachment validation, and error codes for `paseo-notify`.

## Configuration (`config.json`)

Path: `$PASEO_HOME/paseo-notify/config.json` (default: `~/.paseo/paseo-notify/config.json`).

The daemon user must own both the directory and the file, with owner-only permissions (`0700` on the directory, `0600` on `config.json`). Unknown keys are rejected.

### Schema

| Key | Type | Required | Constraints & Behavior |
| --- | --- | --- | --- |
| `tokens` | `Record<string, string>` | Yes | Map of caller IDs (`^[a-zA-Z0-9._-]{1,128}$`) to **distinct** bearer tokens (`^[A-Za-z0-9_-]{32,128}$`). Duplicate tokens across callers are rejected. |
| `socketPath` | `string` | No | Absolute path for the Unix submission socket (must fit platform socket path limits). Default: `$PASEO_HOME/paseo-notify/submit.sock` (mode `0600`). |
| `retentionDays` | `number` | No | Integer `1`–`365` (default: `30`). Daemon-accepted events whose `acceptedAt` is older than this window—along with unreferenced attachment files—are purged on startup and every hour. Failed records are kept for explicit replay. |
| `conversation` | `object` | No | Default Agent target when `clickBehavior` is `"conversation"`: `{ cwd, provider, modeId?, thinkingOptionId? }`. `cwd` must be an absolute path to an existing directory; `provider` must match `<provider>/<model>` (`^[^/\s]+/[^\s]+$`, max 256 chars); `modeId` is a non-empty string; `thinkingOptionId` matches `^[A-Za-z0-9._-]{1,128}$`. |
| `conversationOverrides` | `object` | No | Optional allowlist for per-notification `conversation` overrides: `projects` (alias → absolute directory) and `models` (`<provider>/<model>` → `{ modeIds?, thinkingOptionIds? }`). |

### Full example

```json
{
  "tokens": {
    "backup-job": "replace-with-a-32-to-128-char-url-safe-token-1",
    "monitor": "replace-with-a-32-to-128-char-url-safe-token-2"
  },
  "retentionDays": 30,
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

After editing `config.json`, reload the plugin with `paseo plugin reload paseo-notify`.

### Conversation override resolution

When a notification sets `clickBehavior: "conversation"`:

1. `project` resolves via `conversationOverrides.projects[project]`, falling back to `conversation.cwd`. The resolved directory must exist on disk at submission time and again when the Agent is created.
2. `provider` falls back to `conversation.provider`. If a different `provider` is requested, it must be listed in `conversationOverrides.models`.
3. `modeId` and `thinkingOptionId` must either match the default model's configured values (when using the default `provider`) or appear in `conversationOverrides.models[provider]`.
4. Switching to a different `provider` drops the default model's `modeId` and `thinkingOptionId` unless explicitly supplied and permitted for the new model.
5. Supplying `conversation` while `clickBehavior` is `"details"` is rejected with `400` (`invalid_conversation_options`).

## HTTP API

All endpoints are served over the Unix domain socket (`submit.sock`):

- Authentication: `Authorization: Bearer <token>` (compared in constant time)
- Content type for `POST`: `Content-Type: application/json`
- Maximum request body: **12 MiB** (`12 * 1024 * 1024` bytes)
- All responses include `Cache-Control: no-store`

### `POST /v1/notifications`

Submit a notification or replay an existing `eventKey` for the authenticated caller.

#### Request body

Unknown keys are rejected.

| Field | Type | Required | Constraints & Default |
| --- | --- | --- | --- |
| `eventKey` | `string` | Yes | Trimmed, 1–128 chars. Caller-scoped idempotency key. |
| `source` | `string` | Yes | Trimmed, 1–128 chars. Originating service or job name. |
| `title` | `string` | Yes | Trimmed, 1–160 chars. Notification title. |
| `body` | `string` | Yes | Trimmed, 1–32,768 chars. Full event text. |
| `severity` | `string` | No | `"info"` (default), `"warning"`, `"error"`, or `"critical"`. |
| `occurredAt` | `string` | No | ISO 8601 datetime with timezone offset (e.g. `2026-12-13T01:30:00Z`). Defaults to server receive time. |
| `sensitive` | `boolean` | No | Default `false`. When `true`, push payloads omit `title` and `body` in favor of a generic summary. |
| `clickBehavior` | `string` | No | `"details"` (default) or `"conversation"`. |
| `conversation` | `object` | No | Only valid when `clickBehavior` is `"conversation"`. Optional keys: `project`, `provider`, `modeId`, `thinkingOptionId`. |
| `attachments` | `array` | No | Max 2 objects: `{ name, mime, base64 }`. `name`: 1–128 chars without `/` `\` or control chars. `mime`: `"image/png"`, `"image/jpeg"`, or `"application/pdf"`. Decoded size ≤ 4 MiB; magic bytes must match `mime`. |

#### Response (`201 Created`)

```json
{
  "id": "b7f8c3a0-4e1d-4d8c-9f2a-1c3e5a7b9d0f",
  "status": "accepted",
  "acceptedAt": "2026-12-13T01:30:00.123Z",
  "openedAt": null
}
```

#### Delivery, idempotency, and retry semantics

- Validation (including conversation options and attachment decoding/magic bytes) runs **before** deduplication or persistence. Invalid requests return `400` and are neither stored nor sent.
- New events receive **one synchronous delivery attempt** through Paseo's notifications API using the event `id` as the push key.
- If Paseo rejects or rate-limits the delivery, `POST /v1/notifications` returns `503` with `code: "delivery_failed"`. There is no background retry queue; callers retry by resending the request with the same `eventKey`.
- Replaying an `eventKey` whose record is still `failed` retries delivery of the **original** stored event with its original push key. Concurrent submissions for the same `eventKey` share one delivery attempt.
- Replaying an `eventKey` that is already `accepted` or `opened` returns `201` with its current status without sending another push.

### `GET /v1/notifications/:id`

Look up a notification owned by the authenticated caller. Returns `200 OK`:

```json
{
  "id": "b7f8c3a0-4e1d-4d8c-9f2a-1c3e5a7b9d0f",
  "status": "opened",
  "acceptedAt": "2026-12-13T01:30:00.123Z",
  "openedAt": "2026-12-13T01:32:10.456Z"
}
```

- `status`: `"failed"` | `"accepted"` | `"opened"`
- `acceptedAt`: ISO 8601 timestamp when the Paseo daemon accepted the notification, or `null`
- `openedAt`: ISO 8601 timestamp when a client first opened the notification, or `null`
- Events owned by another caller return `404`.

### Error responses

Error responses intentionally return a generic message to avoid leaking filesystem paths, credentials, or event content:

```json
{
  "error": "Request could not be completed",
  "code": "invalid_conversation_options"
}
```

| HTTP Status | `code` | Meaning |
| --- | --- | --- |
| `400` | `invalid_notification` | Request body failed schema validation (or invalid JSON / missing `application/json`, where `code` is omitted). |
| `400` | `invalid_conversation_options` | Disallowed `project`/`provider`/`modeId`/`thinkingOptionId`, nonexistent `cwd`, or `conversation` provided with `clickBehavior: "details"`. |
| `400` | `invalid_attachment` | Unsupported MIME type, decoded size > 4 MiB, or file magic bytes do not match `mime`. |
| `401` | *(omitted)* | Missing or invalid bearer token. |
| `404` | *(omitted)* | Unknown route or notification ID not found for this caller. |
| `413` | *(omitted)* | Request body exceeds 12 MiB. |
| `503` | `delivery_failed` | Paseo daemon did not accept the notification; retry with the same `eventKey`. |

## Remote Submission over SSH

Because the API listens on a private Unix socket rather than a TCP port, remote machines (such as a Mac) can submit events over SSH without exposing a network service:

```bash
ssh dev-service 'curl -sS --unix-socket ~/.paseo/paseo-notify/submit.sock \
  -X POST http://localhost/v1/notifications \
  -H "Authorization: Bearer '"${TOKEN}"'" \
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
