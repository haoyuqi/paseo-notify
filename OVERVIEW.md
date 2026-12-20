Turn Paseo into a personal notification hub and in-app Inbox for your server: route alerts from local services, Docker containers, cron jobs, backup scripts, and third-party monitors straight to your paired Paseo devices, with full event details, attachments, and tap-failure recovery.

Notifications can also launch a new Agent conversation directly with the event context and optional operator-configured investigation guidance. After a quick confirmation, Paseo Notify shares the event data with the selected model provider and starts the session. Tapping the notification again from any paired device returns to the same conversation.

## Connect a script or monitor

On the machine running Paseo, create a private `paseo-notify/config.json` and per-caller `paseo-notify/callers/<callerId>.json` files in the daemon home with hashed keys, least-privilege policies, defaults, and optional declarative field mappings. Services submit minimal JSON or third-party webhook payloads over a private HTTP endpoint (`127.0.0.1:6766` by default, or a configured private/LAN/Tailscale IP), check acceptance and open status, and safely retry failed sends with the same event key. Set `silent: true` (or `defaults.silent: true`) to deliver low-urgency events straight to the Inbox without sending an OS push.

Notifications open the event details by default. To enable conversation launch, configure a working directory and model on the host, authorize conversation mode for that caller, and enable `clickBehavior: "conversation"`.

## What appears on your devices

- **OS push notifications**: Show the title and up to 120 characters of the message. Set `sensitive` to `true` (or enforce `policy.requireSensitive: true`) for a generic push preview while keeping full details available inside paired clients.
- **In-app Notification Inbox**: Open **Paseo Notify** from the sidebar (with a live unread badge highlighted red for unread `critical` alerts) or the desktop Command Center. Filter by read status (`Unread` / `All`), source, severity (`critical` / `error` / `warning` / `info`), and title/body search; toggle individual rows read or unread; or mark all matching notifications read across pages. Sensitive events keep their title in the Inbox list while hiding body previews until opened.
- **Tap-failure recovery & retention**: If tapping an OS push fails while offline or reconnecting, the event stays unread in the Inbox and reloads automatically once the host reconnects. The host stores accepted notifications and attachments in SQLite for 30 days by default (`retentionDays`).
