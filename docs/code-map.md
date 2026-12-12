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

1. [`server/submit-server.ts`](../server/submit-server.ts) serves `POST /v1/notifications` and `GET /v1/notifications/:id` over a Unix socket. It resolves bearer credentials to caller IDs. The GET response contains `id`, `status`, `acceptedAt`, and `openedAt`, and is scoped to the submitting caller.
2. [`server/event-input.ts`](../server/event-input.ts) validates the request. The required fields are `eventKey`, `source`, `title`, and `body`. The defaults are `severity: "info"`, `sensitive: false`, and `clickBehavior: "details"`. The runtime supplies the current time if `occurredAt` is missing.
3. [`server/runtime.ts`](../server/runtime.ts) checks conversation options before deduplication, saves the event, and attempts delivery. [`server/event-store.ts`](../server/event-store.ts) uses one SQLite table, `events`, with a unique key on `(owner_id, idempotency_key)`. It stores the complete event, lifecycle timestamps, click behavior, requested conversation options, and any associated conversation ID.
4. [`server/delivery.ts`](../server/delivery.ts) sends through the Paseo notifications API using the event ID as the push key. A new event gets one immediate delivery attempt. A rate limit or transport error returns HTTP 503 with `delivery_failed`. A caller can retry with the same `eventKey` to resend the original event, using the original push key. Concurrent submissions share one attempt and acceptance write. A replay of an accepted or opened event returns its current status. The `acceptedAt` timestamp reflects daemon acceptance. `openedAt` reflects the first recorded open.

The runtime also supports attachment storage and retrieval. The server validates PNG, JPEG, and PDF inputs, with a limit of two files and 4 MiB per file. SQLite stores attachment metadata and a SHA-256 reference. Original bytes are kept in the private `attachments/` directory and retrieved through RPC. The client can show images and uses a document frame for PDF on web. Native clients currently show a PDF limitation message.

## Opening notifications and conversations

- [`client/notification-open.ts`](../client/notification-open.ts) records the open and looks up the event. [`client/notification-routing.ts`](../client/notification-routing.ts) chooses the existing Agent or the detail screen.
- [`client/event-detail.tsx`](../client/event-detail.tsx) shows the event, uses [`client/detail-retry.ts`](../client/detail-retry.ts) for reconnects, and records the open if needed. Conversation mode presents confirmation before creation. On failure the user can still view the event.
- [`server/conversations.ts`](../server/conversations.ts) resolves `project`, `provider`, `modeId`, and `thinkingOptionId` against daemon defaults and allowed overrides. The runtime requires a valid directory and an effective model before persisting a conversation-mode request. It checks the directory and policy again before creating an Agent. Invalid combinations return HTTP 400 with `invalid_conversation_options`. Structurally invalid input returns `invalid_notification`. A valid replay keeps the original event and options.
- Agent creation uses an event-specific idempotency key and saves the returned Agent ID. The initial message contains the source, occurrence time, and body. Subsequent conversation-mode taps use the saved ID.

## State and configuration

[`server/config.ts`](../server/config.ts) reads `<daemon-home>/paseo-notify/config.json`. The daemon user must own the state directory and config file. Use mode `0700` for directories and `0600` for the file. The default socket and database are `submit.sock` and `events.sqlite` in the same directory.

| Config key | Description |
| --- | --- |
| `tokens` | Caller IDs mapped to distinct bearer tokens, each 32–128 URL-safe characters. |
| `socketPath` | Optional absolute path for the submission socket. Keep it short enough for the platform. |
| `retentionDays` | Optional integer from 1 to 365, default 30. [`server/retention.ts`](../server/retention.ts) sweeps daemon-accepted events at startup and hourly. The cutoff uses the event's first acceptance time. Failed records remain available for explicit replay. |
| `conversation` | Optional default `cwd`, Paseo `provider/model` ID, `modeId`, and `thinkingOptionId`. |
| `conversationOverrides` | Optional project aliases mapped to absolute paths, and allowed model IDs mapped to permitted modes and thinking options. A model change drops the previous model's mode and thinking defaults. |

SQLite migrates legacy unaccepted rows to `failed`. Existing accepted and opened timestamps, event IDs, and conversation associations survive migration. An opened record with no acceptance timestamp keeps that timestamp empty and is treated as opened on replay.

## Verification

- `npm run check`, `npm test`, and `npm run test:e2e` cover typing, unit behavior, and integrated plugin behavior with synthetic inputs.
- `bash test/run-isolated-daemon.sh` installs an unpacked `npm pack` artifact into a temporary daemon without the checkout's `node_modules`. It disables relay and runs `test/live-daemon.integration.mjs` on port 16767. Set `PASEO_NOTIFY_TEST_ENDPOINT` to use another loopback port or `PASEO_NOTIFY_TEST_CLI_VERSION` to test a CLI other than 0.20.3.
- [CI](../.github/workflows/ci.yml) runs on PRs, pushes to `main`, and merge-group events, and is callable by other workflows. The aggregate check is `CI result`. [Daily full test](../.github/workflows/daily-full-test.yml) runs at 17:23 UTC or on demand and adds a check against the latest published Paseo CLI.
- [Release guide](releasing.md) covers GitHub releases, the AI notes API, and npm distribution.
