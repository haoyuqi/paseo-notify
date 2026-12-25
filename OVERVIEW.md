Turn Paseo into a private push channel and AI triage entry point for your servers — **no third-party push service, no public ports, and no automatic Agent triggers**.

- **Push from any server task or service over one private HTTP endpoint**: Route alerts from cron jobs, backup scripts, Docker containers, CI pipelines, and internal webhooks straight to your paired phone and desktop with a single JSON request.
- **Start an Agent with the alert context**: For alerts that support Agent conversations, select **Start conversation** below the message and confirm to share the event and any configured investigation guidance. Later, choose **Open conversation** in the details on your phone or desktop to resume the same investigation.

## Key capabilities

- **Synced in-app Inbox**: Access **Paseo Notify** from the sidebar (with a live unread badge that turns red for unread `critical` alerts) or the desktop Command Center. Filter by read status (`Unread` / `All`), source, severity (`critical`, `error`, `warning`, `info`), and title/body search. View the list and details side by side on wide screens or one at a time on mobile. Once details load, the alert is marked as read and stays in place while you browse Unread. If tapping an OS push fails while offline or reconnecting, the alert stays unread in the Inbox and reloads automatically once back online. Paseo renders the notification body as Markdown by default in the detail view.
- **Three delivery modes**: Standard push (title + 120-character summary), sensitive mode (`sensitive: true`, generic OS push preview and hidden Inbox body previews; open the detail screen to read the full body), and silent mode (`silent: true`, Inbox-only delivery without waking your phone).
- **Minimal JSON or zero-code webhook mapping**: Send `{ "title": "...", "body": "..." }` with server-side defaults, or declaratively map third-party webhook payloads (such as Alertmanager, Grafana, or Uptime Kuma) per caller without glue code.
- **Host-side attachments**: Attach up to 2 PNG, JPEG, or PDF files (4 MiB each), gated per caller by MIME type. Files stay on your host; PDFs are validated before storage, start collapsed, and render page by page on demand across phone and desktop without sending raw PDF files to clients.

## Setup

1. Create an owner-only `paseo-notify/` directory in your Paseo daemon home with `config.json` (`schemaVersion: 2`) and one file per submitter under `callers/<callerId>.json`.
2. Store only SHA-256 hashes of caller tokens (`pn_<keyId>.<secret>`), along with per-caller policies (`allowedSources`, `maxSeverity`, `allowedAttachmentTypes`, `requireSensitive`, `allowSilentCritical`, `conversation`), defaults, and optional server-side `defaults.prompt`.
3. Submit JSON to the private HTTP endpoint (`127.0.0.1:6766` by default, or a configured private/LAN/Tailscale IP; public and wildcard binds are refused).

See the repository README and `examples/` for starter configs, token generation commands, and v0.1.x migration details.

## Data handling and limitations

- **Data stays on your host**: Full event bodies, tags, attachments, and SQLite state remain on the daemon host (retained for 30 days by default via `retentionDays`). Standard OS pushes send only the title and a 120-character summary (`sensitive: true` replaces both with a generic preview). Event content is sent to a model provider only after you explicitly confirm starting an Agent conversation.
- **Private transport**: The HTTP listener serves plaintext HTTP/1.1 on private interfaces only. Use loopback with SSH forwarding or a local TLS proxy, or bind a private IP on an independently encrypted network such as Tailscale.
- **Personal daemon scope**: Built for personal Paseo daemons (`>= 0.20.3`). Caller tokens isolate HTTP submitters; any client paired with the same daemon can view Inbox notifications.
