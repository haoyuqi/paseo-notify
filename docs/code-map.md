# Code map

- `paseo-plugin.json` declares compatibility with Paseo 0.20.3 and later.
- `index.server.ts` registers authenticated Paseo client RPCs and starts the server runtime. `index.client.tsx` contributes the notification click handler and the event screen.
- `server/submit-server.ts` accepts local HTTP requests over a Unix socket. It resolves bearer credentials to caller IDs before reading or writing events.
- `server/runtime.ts` validates submissions, persists events and attachments, and makes one direct delivery attempt per new or failed replay. `server/event-store.ts` holds notification status and conversation associations in SQLite.
- `server/delivery.ts` limits the push payload and calls the official Paseo notification API. `server/conversations.ts` gates one conversation creation per event and reuses the saved ID.
- `shared/rpc.ts` is the client/server wire contract.
- `test/` contains Node test runner fixtures. CI publishes the aggregate check `CI result`.

The server reads `config.json` from the daemon home under `paseo-notify/`. Create that directory with mode `0700` and the config with mode `0600`. The plugin rejects group-accessible state and attachment directories. Use a separate config for each daemon.

| Config key | Description |
| --- | --- |
| `tokens` | Object mapping caller IDs to distinct bearer tokens. Tokens must have 32–128 URL-safe characters. |
| `socketPath` | Optional absolute path. Defaults to `paseo-notify/submit.sock` under the daemon home. Unix sockets have a short platform-dependent path limit. |
| `retentionDays` | Optional integer from 1 to 365. The default is 30. Startup and hourly sweeps permanently remove events with `accepted_at` past the cutoff and unreferenced attachment files. Failed and other unaccepted records are retained for explicit replay. |
| `conversation` | Optional server-selected `cwd`, `provider` in `provider/model` form, and `modeId`. |

Send `POST /v1/notifications` with an `Authorization: Bearer …` header and an `application/json` body. The required fields are `eventKey`, `source`, `title`, and `body`. Optional fields include `severity`, `occurredAt`, `sensitive`, `clickBehavior` (`details` or `conversation`), and `attachments`. Each attachment carries `name`, `mime`, and `base64`.

The server stores a new event as `failed`, then immediately makes one Paseo notification attempt. A `sent` or `deduplicated` transport result records acceptance and returns HTTP 201. A transport rejection, rate limit, or error returns HTTP 503 with the stable `delivery_failed` code, leaves the record at `failed`, and schedules no retry. Concurrent requests for the same owner and `eventKey` share the transport attempt and acceptance write.

After a failure, the caller can explicitly replay the same owner and `eventKey`. The replay uses the original stored event, including its UUID as the stable push key, and makes another single attempt. A replay of an `accepted` or `opened` record returns its existing state without sending again. `GET /v1/notifications/:id` returns `failed`, `accepted`, or `opened` plus lifecycle timestamps to the same caller.

Run `npm run check`, `npm test`, and `npm run test:e2e`. The automated E2E uses a temporary socket and database with a simulated notification transport. It covers failure responses, explicit retry, concurrent idempotence, attachment retention, and restarts with no automatic delivery. To run `npm run test:daemon`, install or reload this plugin in the project’s isolated daemon at `.local/paseo-test/`, make the daemon available on a loopback port, and configure a distinct `fixture` caller token. Run the command on the daemon host so it can reach that loopback listener. `PASEO_NOTIFY_TEST_ENDPOINT` overrides the default `127.0.0.1:16767` endpoint. The integration test sends synthetic text and attachment fixtures, restarts the isolated daemon, and verifies that accepted and opened timestamps and the original notification ID survived. Phone and Mac notification acceptance uses paired clients. The desktop/web client passes a local PDF blob URL to Paseo’s document frame. The native mobile client shows the attachment metadata and a preview limitation message.

The notification detail screen retries when the client connection is still coming up and offers a manual retry if it cannot load. A successful detail load records the open when the notification handler could not record it first.

For `clickBehavior: "conversation"`, an optional `conversation` object accepts `project`, `provider`, `modeId`, and `thinkingOptionId`. `project` is a server-defined alias. The top-level server configuration `conversationOverrides.projects` maps aliases to absolute paths. `conversationOverrides.models` maps provider/model IDs to allowed `modeIds` and `thinkingOptionIds`. The plugin checks overrides both when accepting the event and before creating an Agent. An unknown option, missing effective project or model for a conversation, or a target that is not an existing directory returns HTTP 400 with `invalid_conversation_options`, before storing or sending a notification. Nonempty conversation options also require conversation click behavior. Requests are validated against the current configuration before replay lookup. A valid replay returns the first submission, including its original choices.

For example, a caller can submit `"conversation": {"project":"reports","provider":"codex/codex/gpt-6-luna","thinkingOptionId":"medium"}` if those overrides are approved on the server. With no override, the server's `conversation.cwd` and `conversation.provider` supply the project and model. The server may also set `conversation.modeId` and `conversation.thinkingOptionId`. If omitted, Paseo supplies its normal defaults. When a caller changes the model, mode and thinking defaults for the previous model do not carry over. A new conversation needs an effective project and model. Existing notifications and their saved conversations remain compatible with earlier configuration files.

SQLite startup migration replaces the legacy `queued` status constraint inside an immediate transaction. Legacy `queued` rows with `accepted_at` become `accepted`, rows with `opened_at` become `opened`, and remaining unaccepted rows become `failed`. Accepted and opened timestamps, attachments, click behavior, and conversation associations are copied unchanged. A legacy `opened` row with null `accepted_at` remains opened and is not repushed by replay because the click records that delivery may already have occurred.

CI runs the full suite on PRs, pushes to `main`, and merge-queue checks under the existing `CI result` gate. The daily workflow runs the same suite at 17:23 UTC, checks the latest publicly released Paseo CLI separately, and can also be started manually. The merge gate uses the pinned minimum Paseo version. On a host with npm and an unused local loopback port, `bash test/run-isolated-daemon.sh` starts a temporary Paseo 0.20.3 instance with synthetic credentials and runs the real-daemon tests.
