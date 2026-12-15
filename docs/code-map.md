# Code map

## Entry points

| Path | Responsibility |
| --- | --- |
| `paseo-plugin.json` | Declares the plugin ID, minimum Paseo version (0.20.3), localized descriptions and screenshot paths. |
| `index.server.ts` | Loads config from the daemon home, starts the runtime, and registers the Paseo RPC handlers. |
| `index.client.tsx` | Registers the notification detail screen and the notification-open handler. |
| `shared/rpc.ts` | Defines the typed RPCs for event detail, opening status, conversation creation, and attachment chunks. |

The plugin catalog uses [OVERVIEW.md](../OVERVIEW.md) and [OVERVIEW.zh-CN.md](../OVERVIEW.zh-CN.md) for its English and Simplified Chinese listings. The package includes both files and the screenshots in `assets/`.

## Submitting and delivering notifications

1. [`server/submit-server.ts`](../server/submit-server.ts) serves `POST /v1/notifications` and `GET /v1/notifications/:id` over a Unix socket with explicit HTTP timeouts, duplicate-header rejection, `405`/`415` enforcement, sanitized audit logging, and an explicit `NotificationStatus` allowlist DTO. It delegates credential checks to [`server/auth.ts`](../server/auth.ts) (`pn_<keyId>.<secret>` hashed with SHA-256 and `timingSafeEqual`) and uses [`server/strict-json.ts`](../server/strict-json.ts) to reject duplicate JSON keys.
2. [`server/event-input.ts`](../server/event-input.ts) validates the request. The required fields are `eventKey`, `source`, `title`, and `body`. The defaults are `severity: "info"`, `sensitive: false`, and `clickBehavior: "details"`. The runtime supplies the current time if `occurredAt` is missing.
3. [`server/authorization.ts`](../server/authorization.ts) enforces caller policies in two stages (basic capabilities before resolution, and full `ResolvedConversationTarget` intersection after resolution), re-authorizes stored `failed` events on retry, monotonically upgrades `requireSensitive`, and gates first-time Agent creation.
4. [`server/runtime.ts`](../server/runtime.ts) orchestrates validation, authorization, target snapshotting, persistence, and delivery. [`server/event-store.ts`](../server/event-store.ts) uses one SQLite table, `events`, with a unique key on `(owner_id, idempotency_key)`. It stores the complete event, lifecycle timestamps, click behavior, requested conversation options, canonical `resolved_conversation_target` snapshot, and any associated conversation ID.
5. [`server/rate-limiter.ts`](../server/rate-limiter.ts) manages in-memory token buckets. One shared bucket holds 10 tokens and refills one every 6 seconds. Each caller has a bucket of 3 that refills one every 12 seconds across all its keys. Restarting or reloading the plugin resets all buckets.
6. For a new event, `runtime.ts` calls `limits.check` before writing attachments or the event. For a failed replay, it reauthorizes the stored event. `deliverOnce` skips accepted or opened events and joins any in-flight attempt before calling `limits.take` to charge both buckets once.
7. [`server/delivery.ts`](../server/delivery.ts) sends the original event UUID as the push key. Both `sent` and `deduplicated` count as acceptance. The runtime records daemon acceptance in `acceptedAt` and the first open in `openedAt`. Paseo throttling returns HTTP 429 and transport failures return HTTP 503. Neither schedules a retry.
8. `submit-server.ts` adds [the caller’s current plugin quota](api.md#plugin-notification-quota) to successful POST and GET responses and to application 429 and 503 errors. The response exposes only the smaller balance. SQLite stores event status separately from this live quota.

The runtime also supports attachment storage and retrieval. The server validates PNG, JPEG, and PDF inputs, with a limit of two files and 4 MiB per file. SQLite stores attachment metadata and a SHA-256 reference. Original bytes are kept in the private `attachments/` directory and retrieved through RPC. The client can show images and uses a document frame for PDF on web. Native clients currently show a PDF limitation message.

## Opening notifications and conversations

- [`client/notification-open.ts`](../client/notification-open.ts) records the open and looks up the event. [`client/notification-routing.ts`](../client/notification-routing.ts) chooses the existing Agent or the detail screen.
- [`client/event-detail.tsx`](../client/event-detail.tsx) shows the event, uses [`client/detail-retry.ts`](../client/detail-retry.ts) for reconnects, and records the open if needed. Conversation mode presents confirmation before creation. On failure the user can still view the event.
- [`server/conversations.ts`](../server/conversations.ts) resolves `project`, `provider`, `modeId`, and `thinkingOptionId` against daemon defaults and allowed overrides and canonicalizes directories (`realpathSync`). The runtime authorizes and snapshots the resolved target before persisting a conversation-mode request, and re-verifies caller status, policy, and canonical directory match before creating an Agent. Invalid combinations return HTTP 400 with `invalid_conversation_options`; policy violations return HTTP 403 (`forbidden_*`). Structurally invalid input returns `invalid_notification`. A valid replay keeps the original event and options.
- Agent creation uses an event-specific idempotency key and saves the returned Agent ID. The initial message contains the source, occurrence time, and body. Subsequent conversation-mode taps use the saved ID.

## State and configuration

[`server/config.ts`](../server/config.ts) reads `<daemon-home>/paseo-notify/config.json` with strict duplicate-key rejection and sanitized error codes. The daemon user must own the state directory and config file. Use mode `0700` for directories and `0600` for the file. The default socket and database are `submit.sock` and `events.sqlite` in the same directory.

| Config key | Description |
| --- | --- |
| `schemaVersion` | Required integer `1`. Rejects legacy `tokens` configs and unsupported versions. |
| `callers` | Immutable caller IDs mapped to `{ enabled?, keys[], policy? }`. Each key stores `{ id, tokenHash, expiresAt?, revokedAt? }` with globally unique `id` and `sha256:` `tokenHash`. Default policy allows only `source === callerId`, no attachments, and no conversations. |
| `socketPath` | Optional absolute path for the submission socket. Parent directory must be private (`0700`) and owned by the daemon user, and the path must fit platform limits. |
| `retentionDays` | Optional integer from 1 to 365, default 30. [`server/retention.ts`](../server/retention.ts) sweeps daemon-accepted events at startup and hourly. The cutoff uses the event's first acceptance time. Failed records remain available for explicit replay. |
| `conversation` | Optional default `cwd`, Paseo `provider/model` ID, `modeId`, and `thinkingOptionId`. |
| `conversationOverrides` | Optional project aliases mapped to absolute paths, and allowed model IDs mapped to permitted modes and thinking options. A model change drops the previous model's mode and thinking defaults. |

SQLite migrates legacy unaccepted rows to `failed`. Existing accepted and opened timestamps, event IDs, and conversation associations survive migration. An opened record with no acceptance timestamp keeps that timestamp empty and is treated as opened on replay.

## Verification

- `npm run check`, `npm test`, and `npm run test:e2e` cover typing, unit behavior, and integrated plugin behavior with synthetic inputs.
- `bash test/run-isolated-daemon.sh` installs an unpacked `npm pack` artifact into a temporary daemon without the checkout's `node_modules`. It disables relay and runs `test/live-daemon.integration.mjs` on port 16767. Set `PASEO_NOTIFY_TEST_ENDPOINT` to use another loopback port or `PASEO_NOTIFY_TEST_CLI_VERSION` to test a CLI other than 0.20.3.
- [CI](../.github/workflows/ci.yml) runs on PRs, pushes to `main`, and merge-group events, and is callable by other workflows. The aggregate check is `CI result`. [Daily full test](../.github/workflows/daily-full-test.yml) runs at 17:23 UTC or on demand and adds a check against the latest published Paseo CLI.
- [Release guide](releasing.md) covers GitHub releases, the AI notes API, and npm distribution.
