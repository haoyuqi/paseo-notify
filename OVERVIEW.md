Use the local Paseo Notify API to send custom notifications to your paired Paseo devices. Open a notification to read the full message and see its source and event time.

Each notification can also offer to start an Agent conversation. You can read the details first or confirm to share the source, event time, and message with the selected model provider. Once the conversation starts, opening the notification again takes you back to it.

## Connect a script or service

On the machine running Paseo, create a private `paseo-notify/config.json` in the daemon home and give each caller its own token. Scripts and services send JSON through a local Unix socket. Each caller can check whether Paseo accepted its notification and whether someone opened it. If a send fails, retry with the same event key.

Notifications open the details by default. To offer a conversation, configure a working directory and model on the host and set `clickBehavior` to `conversation` for that event.

## What appears on your devices

A push notification shows the title and up to 120 characters of the message. Set `sensitive` to `true` for a generic preview. Paired clients can still open the full details. The host stores messages and attachments for 30 days after acceptance by default.
