Turn your personal Paseo daemon into a self-hosted notification hub and synced Inbox — without third-party push relays, public ports, or automatic Agent triggers.

Send alerts from cron jobs, backup scripts, Docker containers, CI pipelines, and internal monitors to a private HTTP endpoint on your host. Alerts reach your paired phone and desktop through Paseo, stay browsable in an in-app Inbox so a failed push tap never loses an alert, and can launch a confirmation-gated Agent conversation with full context when something needs investigation.

## Key capabilities

- **Synced in-app Notification Inbox**: Open **Paseo Notify** from the sidebar (with a live unread badge that turns red when an unread `critical` alert arrives) or the desktop Command Center. Filter by read status (`Unread` / `All`), source, severity (`critical`, `error`, `warning`, `info`), and title/body search; toggle individual rows read or unread; or mark all matching notifications read across pages.
- **Zero lost alerts on failed taps**: If tapping an OS push fails while your phone is offline or reconnecting, the event stays unread in the Inbox and reloads automatically once the host comes back online.
- **Three delivery modes**:
  - **Standard push**: Delivers the title and up to 120 characters of the body.
  - **Sensitive mode (`sensitive: true` or `policy.requireSensitive`)**: Sends a generic OS push preview and hides the body preview in the Inbox list until you open the notification.
  - **Silent mode (`silent: true` or `defaults.silent`)**: Delivers straight to the unread Inbox without sending an OS push — useful for routine jobs and reports.
- **Confirmation-gated Agent triage**: Enable `clickBehavior: "conversation"` on high-value alerts to show a confirmation prompt before starting a Paseo Agent seeded with JSON-framed event evidence and trusted server-side operator instructions. Reopening the notification from phone or desktop returns to the same conversation.
- **Minimal JSON or zero-code webhook mapping**: Submit `{ "title": "...", "body": "..." }` with server-side defaults, or declaratively map third-party webhook payloads (such as Alertmanager, Grafana, or Uptime Kuma) per caller without writing glue code.
- **Host-side attachments**: Attach up to 2 PNG, JPEG, or PDF files (4 MiB each) stored on your host and previewed inside Paseo over authenticated plugin RPC.

## Setup

1. Create an owner-only `paseo-notify/` directory in your Paseo daemon home with `config.json` (`schemaVersion: 2`) and one file per submitter under `callers/<callerId>.json`.
2. Store only SHA-256 hashes of caller bearer tokens (`pn_<keyId>.<secret>`), along with optional per-caller policies (`allowedSources`, `maxSeverity`, `allowAttachments`, `requireSensitive`, `allowSilentCritical`, `conversation`), defaults, and field mappings.
3. Submit JSON over the private HTTP endpoint (`127.0.0.1:6766` by default, or a configured private/LAN/Tailscale IP; public and wildcard binds are refused).

See the repository README and `examples/` for copyable starter configs, key generation commands, and migration details from v0.1.x.

## Data handling and limitations

- **Where data goes**: Full event bodies, tags, attachments, and SQLite state stay on your daemon host (retained for 30 days by default via `retentionDays`). Standard OS pushes send only the title and a 120-character summary through Paseo's notification transport (`sensitive: true` replaces both with a generic preview). Event content is sent to a model provider only after you explicitly confirm starting an Agent conversation.
- **Transport security**: The submission listener serves plaintext HTTP/1.1 on private interfaces only. Use loopback (`127.0.0.1:6766`) with SSH forwarding or a local TLS proxy, or bind a private IP on an independently encrypted network such as Tailscale.
- **Personal daemon scope**: Built for personal Paseo daemons (`>= 0.20.3`). Caller tokens isolate HTTP submitters; any client paired with the same daemon can view notifications in the Inbox.
