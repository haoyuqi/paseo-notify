Turn Paseo into a notification hub for your server: route alerts from local services, cron jobs, backup scripts, and monitors straight to your paired Paseo devices, with full event details, source, and timestamp on tap.

Notifications can also launch a new Agent conversation directly with the event context. After a quick confirmation, Paseo Notify shares the source, event time, and message with the selected model provider and starts the session. Tapping the notification again from any paired device returns to the same conversation.

## Connect a script or service

On the machine running Paseo, create a private `paseo-notify/config.json` in the daemon home and configure each caller with hashed keys and least-privilege policies. Scripts and services submit JSON over a local Unix socket, check whether Paseo accepted the notification and whether someone opened it, and safely retry failed sends with the same event key.

Notifications open the event details by default. To enable conversation launch, configure a working directory and model on the host, authorize conversation mode for that caller, and set `clickBehavior` to `conversation` for that event.

## What appears on your devices

A push notification shows the title and up to 120 characters of the message. Set `sensitive` to `true` for a generic preview while keeping full details available inside paired clients. The host stores messages and attachments for 30 days after acceptance by default.
