# Grafana Alerting

**English** · [简体中文](README.zh-CN.md)

## Scenario

Send Grafana Alerting webhook notifications to Paseo Notify. The caller maps Grafana's generated `title`, `message`, and `status` fields. Notifications are marked sensitive and default to the confirmation-gated conversation flow with a safe troubleshooting prompt.

## Prerequisites

- Grafana Alerting with a Webhook contact point.
- A global default conversation target in Paseo Notify; see [`config.conversation.json`](../config.conversation.json). This caller leaves project and model selections to that server default.
- Grafana and Paseo Notify can reach each other on a private network. Use `http://notify:6766/v1/notifications` as the webhook URL when `notify` is the service alias on that network.

## Configure Paseo Notify

Read the [shared setup](../README.md#set-up-one-caller). Run these commands once from the repository root on the daemon host.

```sh
node examples/setup.mjs grafana
paseo plugin reload paseo-notify
```

The setup writes `callers/grafana.json`, `grafana.token`, and `grafana.curl` under `$PASEO_HOME/paseo-notify` (or `$HOME/.paseo/paseo-notify` when `PASEO_HOME` is unset), with owner-only permissions. Keep the token out of Grafana URLs, dashboards, and source control.

The caller configuration in [`caller.json`](caller.json) sets `source` to `grafana`, requires sensitive handling, and defaults `clickBehavior` to `conversation`. Its server-side prompt treats alert text and linked content as untrusted evidence, starts with read-only checks, and requires confirmation before changes. No project or model override is selected by this caller.

## Configure the caller

In Grafana, add a **Webhook** contact point with:

1. URL `http://notify:6766/v1/notifications` and HTTP method `POST`.
2. Authorization header scheme `Bearer`; use the value in the owner-only `grafana.token` file for the credentials.
3. Keep Grafana's default JSON payload so it includes `title`, `message`, and `status`. If you use a custom payload, include non-empty `title` and `message` fields and a `status` field.

The caller maps `title` to the notification title and `message` to its body. A `firing` status maps to `error`, `resolved` maps to `info`, and other values use the `warning` fallback. The `eventKey` is not mapped, so each webhook delivery is a separate notification.

Grafana webhooks do not attach files in this setup, so the caller does not grant attachment permissions.

## Verify

Use Grafana's **Test** action on the Webhook contact point. A successful test should show delivery success in Grafana and create a notification in Paseo Notify. Open its details to review the sensitive body and confirm the conversation action is available. Starting an Agent conversation still requires an explicit confirmation; the webhook and contact-point test do not call a model.


The native contact point test in Grafana 13.4.1 produced a sensitive `error` event with the server prompt. No conversation started automatically.

## Troubleshooting

- **401 Unauthorized:** Check that the Bearer credential is the runtime token for the `grafana` caller and reload Paseo Notify after installing or rotating caller credentials.
- **Grafana cannot connect:** Confirm both services share a private network and that `notify` resolves to the Paseo Notify service there. Keep port `6766` private.
- **Mapping error:** Use Grafana's default JSON payload or ensure a custom payload has non-empty `title` and `message` fields. `status` values other than `firing` and `resolved` use the warning severity.
- **Body preview is hidden:** This is expected because the caller requires sensitive handling. Open the notification details to read the full body.
