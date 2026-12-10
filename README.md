# Paseo Notify

[简体中文](README.zh-CN.md)

Paseo Notify is a notification plugin for self-hosted Paseo. Agents and other services running on the same server can call its local API to send notifications to paired Paseo clients.

Open an alert to see what happened, including the event source, time, and full message. When you need to investigate, choose **Start conversation** to bring the event into an Agent conversation. Reopening the event on another paired device takes you back to the same conversation.

## Data handling

Push notifications carry a title, a short summary, and a notification ID. Full messages and original attachments stay on the server by default and are available through authorized Paseo clients. When you start a conversation, the event context included in it is sent to the configured model provider.

## License

[MIT](LICENSE)
