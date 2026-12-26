# Caller integrations

**English** · [简体中文](README.zh-CN.md)

| Caller | Scenario |
| --- | --- |
| [Apache Airflow](airflow/README.md) | Send a scheduled PDF report silently |
| [Jenkins](jenkins/README.md) | Attach a PNG screenshot when a browser check fails |
| [Grafana](grafana/README.md) | Prepare a sensitive alert for investigation after user confirmation |
| [Uptime Kuma](uptime-kuma/README.md) | Distinguish outages from recoveries |
| [restic](restic/README.md) | Keep successful backups silent and alert on failure |
| [Shell](shell/README.md) | Choose delivery by container health thresholds |

Each caller submitted events to the plugin from a separate container. Run setup once per caller. The individual guides repeat the same setup command with the caller name filled in.

## Set up one caller

Use Node.js 22.18+ on Linux or macOS. The helper checks that the plugin state and callers directories are private (0700) and owned by the daemon user.

1. Start with the [quick start](../README.md#quick-start) if the plugin has no global configuration. Keep existing settings. For conversation examples, configure a [default conversation target](../docs/guide.md#agent-conversations) with an existing project directory and a provider available to your daemon.
2. Run the following on the daemon host as its owner, from the repository root. Replace `shell` with the chosen directory name. Use the same `PASEO_HOME` as the daemon.

   ```sh
   caller=shell
   notify_dir="${PASEO_HOME:-$HOME/.paseo}/paseo-notify"
   node examples/setup.mjs "$caller"
   paseo plugin reload paseo-notify
   ```

3. Give the submitting service **only one** of the two private credential files below, using its secret store or a read-only mount. Both contain the same credential. Never commit them, print them in logs or mount the entire daemon directory.

   | File relative to `$notify_dir` | Purpose |
   | --- | --- |
   | `callers/<caller>.json` | Server configuration with a SHA-256 hash. Keep it on the daemon. |
   | `<caller>.token` | Raw token for a Bearer authentication field or an application that reads a token file. |
   | `<caller>.curl` | Authorization header for `curl --config`. |

   The helper replaces the placeholder hash in the installed copy. It creates private files (0600) and refuses to overwrite an existing setup. For an existing caller, follow [key rotation](../docs/guide.md#key-rotation--caller-lifecycle).

4. Send to `http://127.0.0.1:6766/v1/notifications` only when the caller and plugin share a network namespace. A separate container has its own loopback. For an isolated Docker network, bind the plugin to its private interface address and use the daemon's network alias (such as `notify`) in the caller URL. For remote hosts, use [encrypted transport](../docs/guide.md#remote--cross-host-submission). Do not expose the HTTP listener publicly.

A successful submission confirms acceptance by the daemon. Check the Inbox separately for the client experience. Starting a new Agent conversation always requires user confirmation.

## Standalone configuration templates

Merge global settings into `$notify_dir/config.json` or install an individual caller in `$notify_dir/callers/<caller>.json` with mode 0600. Reload the plugin after editing.

These independent templates use placeholder hashes. Follow the [token instructions](../docs/guide.md#generating-a-token--tokenhash) using the key ID from the selected file. The setup command above is for integration directories only.

- [Global conversation settings](config.conversation.json) — replace sample directories and model selections before use.
- [Minimal backup caller](callers/backup-job.json)
- [Backup caller with conversation and attachment permissions](callers/backup-conversation.json)
- [Generic webhook mapping](callers/generic-webhook.json)
