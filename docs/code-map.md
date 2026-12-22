# Code map

## Entry points

| Path | Responsibility |
| --- | --- |
| `paseo-plugin.json` | Declares the plugin ID, minimum Paseo version (0.20.3), localized descriptions and screenshot paths. |
| `index.server.ts` | Loads config and per-caller files from the daemon home, starts the runtime, and registers the Paseo RPC handlers. |
| `index.client.tsx` | Registers the `notifications` Inbox screen, the `event-detail` screen, the `Paseo Notify` sidebar header item, the global Command Center action, and the notification-open handler. |
| `shared/rpc.ts` | Defines the typed RPCs and live subscription for Inbox listing (`event.list`), summary (`event.inbox-summary`, `event.inbox-updates`), read-state mutations (`event.set-unread`, `event.mark-matches-read`, legacy `event.mark-all-read` and `event.mark-unread`), versioned event detail/open (`event.detail-v2`, `event.opened-v2`), legacy compatibility (`event.detail`, `event.opened`), conversation creation, and attachment chunks. |

The plugin catalog uses [OVERVIEW.md](../OVERVIEW.md) and localized `OVERVIEW.<locale>.md` files (`ar`, `es`, `fr`, `ja`, `ko`, `pt-BR`, `ru`, `zh-CN`) for its directory listings. The package includes `OVERVIEW.md`, `OVERVIEW.*.md`, and the screenshots in `assets/`.

## Submitting and delivering notifications

1. [`server/listen-address.ts`](../server/listen-address.ts) validates `listen.host` strictly as a private IPv4 (`127.0.0.0/8`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `100.64.0.0/10`) or private IPv6 (`::1`, `fc00::/7`) literal, rejecting wildcards, hostnames, link-local, multicast, and public IPs, and normalizes socket `remoteAddress` values.
2. [`server/ingress-limiter.ts`](../server/ingress-limiter.ts) provides independent HTTP admission limits: global (64) and per-IP (16) connection caps, pre-auth failure throttling (20/min/IP with 1,024-IP LRU bound and 5-minute TTL), and concurrent body-read caps (8 global, 2 per caller).
3. [`server/submit-server.ts`](../server/submit-server.ts) serves `POST /v1/notifications` and `GET /v1/notifications/<uuid>` over HTTP/1.1 (`127.0.0.1:6766` by default) with exact route matching, strict framing (`411`/`413`/`415`/`417`), tiered body limits (256 KiB standard, 512 KiB mapping, 12 MiB attachments), `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`, `Connection: close` on early rejections, sanitized audit logging with canonical `remoteAddress`, and bounded graceful shutdown. It delegates credential checks to [`server/auth.ts`](../server/auth.ts) (`pn_<keyId>.<secret>` hashed with SHA-256 and `timingSafeEqual`) and uses [`server/strict-json.ts`](../server/strict-json.ts) to reject duplicate JSON keys and `__proto__`.
4. [`server/event-mapper.ts`](../server/event-mapper.ts) compiles per-caller declarative `mapping` rules at config load into immutable safe path, `{{path}}` template, `valueMap`, and `key-value` tag plans with bounded execution and opt-in UTF-16-safe truncation (`title`/`body` only).
5. [`server/event-input.ts`](../server/event-input.ts) separates wire input (`standardWireEventSchema`, allowing minimal `{ title, body }` payloads) from canonical validation (`eventInputSchema`) via `applyCallerDefaults()` (merging `source`, `severity`, `sensitive`, `silent`, `tags`, `clickBehavior`, and provider-aware `conversation` defaults, generating a UUID `eventKey` if omitted).
6. [`server/authorization.ts`](../server/authorization.ts) enforces caller policies in two stages (basic capabilities before resolution, and full `ResolvedConversationTarget` intersection after resolution), re-authorizes stored `failed` events on retry, monotonically upgrades `requireSensitive`, and gates first-time Agent creation including `conversation_prompt` revocation checks.
7. [`server/runtime.ts`](../server/runtime.ts) starts the HTTP listener only when at least one usable submission credential exists, enforces separate failed-event storage admission caps (`200` per caller / `1,000` global for explicit-key events, and `50` per caller / `200` global for unknown-outcome one-shot events after reclaiming expired 5-minute rows -> HTTP 503 `storage_capacity_reached`), and orchestrates validation, authorization, target and prompt snapshotting, persistence, and delivery. [`server/event-store.ts`](../server/event-store.ts) uses one SQLite table, `events`, with a unique key on `(owner_id, idempotency_key)`, storing `tags`, `resolved_conversation_target`, `conversation_prompt`, and `explicit_event_key`.
8. [`server/rate-limiter.ts`](../server/rate-limiter.ts) manages in-memory delivery token buckets (shared 10 / 6s, per-caller 3 / 12s). [`server/delivery.ts`](../server/delivery.ts) sends the original event UUID as the push key. `submit-server.ts` adds [the caller’s current plugin quota](api.md#plugin-notification-quota) to successful POST/GET responses and `429`/`503` responses except `ingress_rate_limited`.

The runtime also supports attachment storage and retrieval. The server validates PNG, JPEG, and PDF inputs, with a limit of two files and 4 MiB per file. SQLite stores attachment metadata and a SHA-256 reference. Original bytes are kept in the private `attachments/` directory and retrieved through RPC.

## Opening notifications, Inbox, and conversations

- [`server/inbox.ts`](../server/inbox.ts) coordinates runtime `epoch` + `revision` snapshots and non-blocking, coalesced per-subscriber `event.inbox-updates` delivery whenever visible Inbox rows (`accepted` / `opened`) change.
- [`client/notifications-sidebar-item.tsx`](../client/notifications-sidebar-item.tsx) renders the `Paseo Notify` `SidebarRow` with a live unread badge (highlighted red when an unread `critical` event exists) and host-reconnect recovery.
- [`client/notification-list.tsx`](../client/notification-list.tsx) renders the localized (`ar`, `en`, `es`, `fr`, `ja`, `ko`, `pt-BR`, `ru`, `zh-CN` via [`client/translations.ts`](../client/translations.ts)) Inbox screen with `Unread`/`All` toggle, severity and visible-source filters, debounced literal title/body search, time grouping, keyset pagination, inline read toggles guarded by row version, and batch read across all matching pages guarded by the loaded epoch and revision. Live refreshes rebuild the loaded window through its previous tail via [inbox-pages.ts](../client/inbox-pages.ts). Sensitive body previews are masked in SQL and RPC output. Switching filters resets scroll position and discards stale pagination responses.
- [`client/notification-open.ts`](../client/notification-open.ts) performs a bounded `event.detail-v2` routing lookup without prematurely marking `opened`, delegating read-state updates to `EventDetailScreen` (except direct reuse of an existing Agent). [`client/notification-routing.ts`](../client/notification-routing.ts) chooses the existing Agent or the detail screen.
- [`client/event-detail.tsx`](../client/event-detail.tsx) shows the event, plain muted `tags` text joined with `·`, attachments, conversation confirmation, `Mark as unread`, distinct `not_found` vs connection error states, and `useHosts()` auto-retry on reconnect.
- [`server/conversations.ts`](../server/conversations.ts) resolves `project`, `provider`, `modeId`, and `thinkingOptionId` against daemon defaults and allowed overrides and canonicalizes directories (`realpathSync`). Agent creation uses an event-specific idempotency key and formats the initial message with a fixed safety header, an optional validated client language preference (`locale` from `event.start-conversation`), optional snapshotted `Operator instructions:` (`defaults.prompt`), and JSON-serialized `Untrusted event data:`.

## State and configuration

[`server/config.ts`](../server/config.ts) reads `<daemon-home>/paseo-notify/config.json` and `<daemon-home>/paseo-notify/callers/<callerId>.json` using `O_NOFOLLOW` + `fstatSync` with strict duplicate-key rejection and sanitized error codes. Directories must be mode `0700` and config files `0600` or `0400`, owned by the daemon user.

Unversioned v0.1.1 `tokens` files trigger migration in `loadConfig`. It validates the complete replacement, backs up the original as `config.v0.1.bak`, publishes caller files without overwriting and replaces the global config last. Authentication indexes migrated keys by digest and applies the same revocation, expiration and caller checks.

| Config file / key | Description |
| --- | --- |
| `config.json` -> `schemaVersion` | Required integer `2`. Rejects legacy `schemaVersion: 1`, `socketPath`, and inline `callers`. |
| `config.json` -> `listen` | Optional `{ host?, port? }` defaulting to `127.0.0.1:6766`. Strictly private IPv4/IPv6 literals only. |
| `config.json` -> `retentionDays` | Optional integer from 1 to 365, default 30. [`server/retention.ts`](../server/retention.ts) sweeps daemon-accepted events at startup and hourly. |
| `config.json` -> `conversation` / `conversationOverrides` | Optional default Agent target and project/model override allowlists. |
| `callers/<callerId>.json` | Per-caller config (`schemaVersion: 2`, `enabled?`, `keys[]`, `policy?`, `defaults?`, `mapping?`). Filename stem is the immutable `callerId`. Key IDs and `sha256:` token hashes must be globally unique across all caller files. |

SQLite migrates legacy databases transactionally, adding missing columns (`sensitive`, `silent`, `tags`, `click_behavior`, `attachments`, `conversation_options`, `resolved_conversation_target`, `conversation_prompt`, `explicit_event_key`, `inbox_unread`, `inbox_version`, `inbox_at`), rebuilding legacy pre-`failed` tables, backfilling Inbox fields once, and creating partial Inbox indexes while preserving existing timestamps, attachments, and conversation associations.

## Verification

- The required Node checks include the legacy migration fixture pinned to the v0.1.1 commit. To reproduce locally, extract `server` and `shared` from tag `v0.1.1` into a temporary subdirectory of the checkout. Run `node test/upgrade-v011.mjs <extracted-server-directory>` to exercise the old socket runtime, database migration and HTTP restart with isolated state and mock delivery.
- `npm run check`, `npm test`, and `npm run test:e2e` cover typing, unit behavior, and integrated plugin behavior with synthetic inputs.
- `npm run test:coverage` runs the unit and E2E suites together in CI. Node reports coverage for loaded modules in `client`, `server`, `shared`, both entry points and the release notes script. The screen tests use React Test Renderer with simulated host primitives. TSX line counts are approximate because the test loader transpiles these modules. Verify native rendering, navigation and OS push on paired devices.
- `bash test/run-isolated-daemon.sh` installs an unpacked `npm pack` artifact into a temporary daemon without the checkout's `node_modules`. It disables relay and runs `test/live-daemon.integration.mjs` to verify attachments, silent delivery, redacted previews, pagination, scoped reads, and post-restart state persistence, replay, detail lookup, and stale mutation guards.
- [CI](../.github/workflows/ci.yml) runs on PRs, pushes to `main`, and merge-group events, and is callable by other workflows. [Daily full test](../.github/workflows/daily-full-test.yml) adds a check against the latest published Paseo CLI.
- [Release guide](releasing.md) covers GitHub releases, the AI notes API, and npm distribution.

### Client acceptance

The required CI result also waits for [client E2E](../.github/workflows/client-e2e.yml). PRs, merge groups and pushes to `main` run Web and Linux desktop. Daily full tests, manual client runs and release checks on new `v*` tags also run Android. Each job installs the packed plugin into a fresh daemon, submits two synthetic silent events and exercises the real Paseo UI. Playwright drives independent Chromium sessions (including read-state synchronization) and the Linux Electron package. Maestro drives the latest stable Paseo Android APK (with matching CLI version) over a reverse-forwarded loopback connection.

Use the workflow dispatch to rerun all clients. When updating Paseo, update the CLI version, release asset checksums and simulator source revision together. Physical push delivery, cold launches from system notifications and macOS-specific behavior still require device verification.
