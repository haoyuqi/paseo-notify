# Code standards

Keep the event store and Unix socket inside a daemon-specific private directory by default. Store only `sha256:` token hashes in `config.json`, never plaintext bearer tokens. Keep bearer tokens, token hashes, unknown keys, raw URLs, and event payloads out of source, logs, command output, and fixtures that resemble configured credentials. Use only synthetic payloads in tests.

Keep submission authorization separate from device access. Enforce least-privilege per-caller policies (`allowedSources`, `allowAttachments`, `maxSeverity`, `requireSensitive`, and `conversation` allowlists) before persistence and again when replaying failed events. Monotonically upgrade `sensitive` when `requireSensitive` is enabled. An authenticated submitter can query its own delivery status via a fixed allowlist DTO. Event details and attachments travel through the authenticated Paseo plugin RPC. Sensitive notifications use a generic title and summary.

Persist event state before calling the notification API. A new submission makes one immediate attempt and records `failed` until Paseo returns `sent` or `deduplicated`. [`server/rate-limiter.ts`](../server/rate-limiter.ts) charges one plugin token and one caller token per distinct send attempt. Expose only the smaller remaining balance with scope `plugin`. Local and Paseo limits return HTTP 429. Transport errors return HTTP 503 with `delivery_failed`. Never schedule retries. A repeated owner and caller key performs an explicit retry only while the original event remains unaccepted.

Fix the push key to the stored event UUID and replay the original event rather than a changed retry payload. Share the in-flight send and acceptance write across concurrent submissions for the same event. Replays of accepted or opened events do not send. Push keys are deduplicated for 60 seconds, so a daemon crash after transport acceptance but before local acceptance persistence can produce a duplicate after that window if the caller retries.

Migrate legacy databases transactionally while preserving accepted and opened timestamps, attachments, click behavior, and conversation associations. Legacy unaccepted `queued` rows become `failed` and receive no startup delivery. Treat an opened row with null `accepted_at` as already delivered enough to suppress replay, and do not fabricate an acceptance time.

Retention deletes only rows with `accepted_at` past the configured cutoff. Keep failed and other unaccepted rows and their attachments until an explicit successful replay or operator cleanup.

Confirm conversation creation in the client. Pass the event as context using the configured provider and workspace. Reuse an existing conversation across devices.

Validate and authorize the full submission before the idempotency lookup. Snapshot the canonical resolved conversation target at submission time, and independently re-verify confirmation, `clickBehavior`, caller enabled state, policy, and canonical directory match before first-time Agent creation (while allowing Paseo users to reopen already-associated conversations). A valid replay keeps the original content and conversation options.

Run the unit and automated end-to-end suites for runtime changes. Use `bash test/run-isolated-daemon.sh` to exercise real Paseo notification and RPC behavior against a temporary daemon. Use paired clients for OS push and navigation acceptance.
