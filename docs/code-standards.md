# Code standards

## Storage and transport

Keep the event store, attachments, global `config.json`, and `callers/<callerId>.json` inside a daemon-specific private (`0700`) directory by default. Open config files with `O_NOFOLLOW` and `fstatSync` on the descriptor, enforcing daemon ownership and mode `0600` or `0400`. Store only `sha256:` token hashes in caller files, never plaintext bearer tokens. Keep bearer tokens, token hashes, unknown keys, raw URLs, operator prompts, and event payloads out of source, logs, command output, and fixtures that resemble configured credentials. Use only synthetic payloads in tests.

Bind the HTTP submission server strictly to private IPv4 or IPv6 literals (`127.0.0.1:6766` by default); never allow wildcard (`0.0.0.0`, `::`), hostname, link-local, multicast, or public binds. Keep HTTP ingress limits (`server/ingress-limiter.ts`: connection caps, pre-auth failure throttling, concurrent body-read caps, and tiered body sizes) separate from delivery quotas (`server/rate-limiter.ts`). Reject ambiguous HTTP framing, query strings, `Expect: 100-continue`, and duplicate security headers, and close connections on early rejections.

## Caller authorization

Keep submission authorization separate from device access. The bearer token solely determines caller identity, mapping, defaults, policy, and event ownership. Reject `mapping` combined with `policy.conversation.allowPrompt: true`. Compile declarative `mapping` rules at config load, restrict mappings strictly to event data (never `conversation`, `clickBehavior`, `attachments`, or `prompt`), and pass mapped output through the same canonical validation and least-privilege policies (`allowedSources`, `allowedAttachmentCategories` or legacy `allowedAttachmentTypes` / `allowAttachments`, `maxSeverity`, `requireSensitive`, and `conversation` allowlists) before persistence and again when replaying failed events. Monotonically upgrade `sensitive` when `requireSensitive` is enabled. An authenticated submitter can query its own delivery status via a fixed allowlist DTO. Event details, tags, and attachments travel through the authenticated Paseo plugin RPC. Sensitive notifications use a generic title and summary.

## Delivery and retries

Persist event state before calling the notification API, subject to bounded failed-event storage admission (rejecting new events with `503 storage_capacity_reached` when the unaccepted backlog cap is reached, while still permitting explicit retries of stored failed events). A silent submission consumes the same delivery quota and enters the unread Inbox without calling Paseo. Persist its delivery mode for retries and recheck `allowSilentCritical` on failed critical events. A push submission makes one immediate attempt and records `failed` until Paseo returns `sent` or `deduplicated`. [`server/rate-limiter.ts`](../server/rate-limiter.ts) charges one plugin token and one caller token per distinct send attempt. Expose only the smaller remaining balance with scope `plugin` on successful requests and `429`/`503` responses except `ingress_rate_limited`. Local and Paseo limits return HTTP 429. Transport errors return HTTP 503 with `delivery_failed`. Never schedule retries. A repeated owner and caller key performs an explicit retry only while the original event remains unaccepted; omitted `eventKey` generates a one-shot UUID.

Fix the push key to the stored event UUID and replay the original event rather than a changed retry payload. Share the in-flight send and acceptance write across concurrent submissions for the same event. Replays of accepted or opened events do not send. Push keys are deduplicated for 60 seconds, so a daemon crash after transport acceptance but before local acceptance persistence can produce a duplicate after that window if the caller retries.

## Migration, Inbox and retention

Migrate legacy databases transactionally while preserving accepted and opened timestamps, attachments, click behavior, and conversation associations, defaulting `tags` to `[]` and `conversation_prompt` to `null`. Legacy unaccepted `queued` rows become `failed` and receive no startup delivery. Treat an opened row with null `accepted_at` as already delivered enough to suppress replay, and do not fabricate an acceptance time.

Keep Inbox read state (`inbox_unread`, `inbox_version`, `inbox_at`) separate from the delivery lifecycle (`status`, `accepted_at`, `opened_at`) so bulk read and manual mark-unread never mutate HTTP status DTOs, replay suppression, or retention expiry. Restrict Inbox listing and counts to visible (`accepted` and `opened`) rows via partial indexes; `failed` rows remain excluded until accepted or explicitly opened by ID. Defer automatic `opened` marking until detail loads (passing `expectedInboxVersion` so delayed automatic reads never overwrite a newer manual mark-unread). Backfill `inbox_unread` and `inbox_at` once during migration only, never on subsequent restarts.

Retention deletes accepted rows with `accepted_at` past the configured cutoff, opened one-shot rows with null `accepted_at` whose `opened_at` is past the configured cutoff (without fabricating `accepted_at`), plus unaccepted one-shot rows (`explicit_event_key = 0`) past the 5-minute age threshold (always excluding in-flight `deliveryAttempts`). Definitively rate-limited one-shot submissions are removed immediately on rejection, while unknown-outcome transport failures stay briefly openable under a separate bounded one-shot cap (`50`/caller, `200` global) so they cannot block explicit-key retries. Keep explicit-key failed rows and their attachments until an explicit successful replay or operator cleanup.

## Attachments

PDF attachments undergo pre-ingest security validation entirely inside an isolated `worker_threads` worker (fail-closed lexical & `/ObjStm` audit with bounded Flate decompression-bomb protection, encryption/complexity blocking, active/executable/embedded feature rejection, and PDFium structural/page/dimension verification) before touching disk or delivery quotas, never leave the daemon as raw bytes (`event.attachment-chunk` rejects PDFs), and render on demand inside the same isolated PDFium WebAssembly worker with bounded pages, pixel area, image size, queue depth, deadline, and idle shutdown.

Resolve attachment grants to subtypes in memory. Keep the legacy grant fixed to PNG, JPEG and PDF. Check extensions and MIME together for category grants, including retries and path sharing. Validate UTF-8 and structured text before storage. Render text only as selectable plain text through the bounded text-page RPC.

Validate PNG and JPEG uploads in a bounded worker before persistence. Preserve the exact uploaded bytes, size and digest for storage and preview. Require explicit consent before including host attachment paths in the initial Agent prompt. Resolve paths from verified server metadata only. Recheck permissions and fail the whole request if any file cannot be verified. Treat file contents as untrusted. Keep paths out of client responses and logs.

## Agent conversations

Confirm conversation creation in the client. Snapshot both the canonical resolved conversation target and the effective prompt and its origin (standard request `prompt` requires explicit `policy.conversation.allowPrompt` and replaces `defaults.prompt`) at submission time, and independently re-verify confirmation, `clickBehavior`, caller enabled state, policy, canonical directory match, and matching prompt authorization (unchanged snapshotted default or still-enabled custom prompt permission) (fail-closed revocation) before first-time Agent creation. Allow Paseo users to reopen already-associated conversations.

Validate any optional client `locale` strictly as a canonical BCP-47 tag before placing a default reply-language hint in the trusted prompt header (never overriding `Operator instructions:`). Use the built-in safety instructions only when neither request nor default instructions were selected. Do not filter prompt content for injection. Document this risk wherever the permission is explained. Append the optional language hint and frame event fields as JSON under `Untrusted event data:`.

## Verification

Run the unit and automated end-to-end suites for runtime changes. Use `bash test/run-isolated-daemon.sh` to exercise real Paseo notification and RPC behavior against a temporary daemon. Use paired clients for OS push and navigation acceptance.
