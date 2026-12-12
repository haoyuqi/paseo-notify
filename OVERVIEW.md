Get a Paseo notification when a deployment finishes or a backup fails. Open it on a paired device to read the full message, check when it happened, and see which service sent it.

To investigate an alert, you can start an Agent conversation from the notification. You can also cancel and read the details first. Once you confirm, Paseo shares the source, time, and message with the selected model provider. Opening the alert again takes you back to the same conversation.

## Connect a script

On the machine running Paseo, create a private `paseo-notify/config.json` in the daemon home and give each caller its own token. Scripts send JSON through a local Unix socket. Each caller can check whether Paseo accepted its notification and whether someone opened it. If a send fails, retry with the same event key.

Notifications open the details by default. To offer a conversation, configure a working directory and model on the host and set `clickBehavior` to `conversation` for that event.

## What appears on your devices

A push alert shows the title and up to 120 characters of the message. Set `sensitive` to `true` for a generic alert. Paired clients can still open the full details. The host stores messages and attachments for 30 days after acceptance by default.
