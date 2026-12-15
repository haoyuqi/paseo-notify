Turn Paseo into a notification hub for your server: route alerts from local services, Docker containers, cron jobs, backup scripts, and third-party monitors straight to your paired Paseo devices, with full event details, tags, source, and timestamp on tap.

Notifications can also launch a new Agent conversation directly with the event context and optional operator-configured investigation guidance. After a quick confirmation, Paseo Notify shares the event data with the selected model provider and starts the session. Tapping the notification again from any paired device returns to the same conversation.

## Connect a script or monitor

On the machine running Paseo, create a private `paseo-notify/config.json` and per-caller `paseo-notify/callers/<callerId>.json` files in the daemon home with hashed keys, least-privilege policies, defaults, and optional declarative field mappings. Services submit minimal JSON or third-party webhook payloads over a private HTTP endpoint (`127.0.0.1:6766` by default, or a configured private/LAN/Tailscale IP), check acceptance and open status, and safely retry failed sends with the same event key.

Notifications open the event details by default. To enable conversation launch, configure a working directory and model on the host, authorize conversation mode for that caller, and enable `clickBehavior: "conversation"`.

## What appears on your devices

A push notification shows the title and up to 120 characters of the message. Set `sensitive` to `true` (or enforce `policy.requireSensitive: true`) for a generic preview while keeping full details available inside paired clients. The host stores messages and attachments for 30 days after acceptance by default.
