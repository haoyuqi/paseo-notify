# Shell health report

**English** · [简体中文](README.zh-CN.md)

## Scenario

Run a daily health report from a Linux caller container. It reports root filesystem usage and, when cgroup v2 exposes finite limits, memory and CPU allocation usage. The Markdown report includes no machine name, address, mount list, or host path. An informational report enters the Paseo Inbox silently. Warnings and critical reports push. A critical event is eligible for a confirmation-gated conversation using the daemon’s configured default target; the script never starts that conversation.

## Prerequisites

- Paseo Notify is installed and listening on a private interface reachable by the caller.
- The container has Bash, `df`, and `awk`, plus `curl` or Node.js 22 for HTTP submission.
- cgroup v2 is optional. Memory and CPU fields show as unavailable when finite container limits and counters are not exposed.
- Keep the caller container free of host mounts and Docker socket access. The collector reads only `/`, cgroup v2 counters, and the supplied credentials.

## Configure Paseo Notify

Read the [shared setup](../README.md#set-up-one-caller). Run these commands once from the repository root on the daemon host.

```sh
node examples/setup.mjs shell
paseo plugin reload paseo-notify
```

Configure the daemon’s default conversation target if critical events should offer **Start conversation**. Do not add a per-caller project or model override for this example.

See [caller.json](caller.json) for the server settings.

## Configure the caller

Copy [health-report.sh](health-report.sh) into the caller container, preserving the repository layout. The script reads credentials from `${PASEO_HOME:-$HOME/.paseo}/paseo-notify` inside the container.

Provision the required credential file inside the caller’s private state directory using your deployment’s secret mechanism. Do not bind-mount the host credential directory. The script uses `shell.curl` when `curl` is installed, or `shell.token` with Node.js otherwise.

Set `PASEO_NOTIFY_URL` to the complete endpoint from the caller container. For a container on the same Compose network as the daemon, use:

```bash
export PASEO_NOTIFY_URL=http://notify:6766/v1/notifications
```

## Verify

Run the deterministic boundary checks without sending notifications:

```bash
bash examples/shell/health-report.sh --self-test
```

Run once inside the caller container before scheduling it daily.

```bash
bash examples/shell/health-report.sh --collect
```

The collector measures root filesystem usage with `df -P /`. It reads cgroup v2 memory usage and samples CPU usage against the finite CPU quota when available. At 80% a metric becomes a warning; at 90% it becomes critical. A warning pushes with `clickBehavior: "details"`; a critical report pushes with `clickBehavior: "conversation"` and uses the daemon’s default target. Only an informational report sets `silent: true`.

To submit a real notification using fixed values, supply both values explicitly, for example `--used-percent 079 --latency-ms 00049`. Leading zeroes are parsed as decimal. Latency thresholds are 500 ms for warning and 1500 ms for critical; latency is not collected by `--collect`.

## Troubleshooting

- `curl credentials config is not readable`: check the file path inside the container and verify owner-only access to `shell.curl`.
- `PASEO_NOTIFY_URL must include /v1/notifications`: set the full URL, including the API path.
- An HTTP authorization error means the installed caller key and the supplied runtime credential do not match; check the mounted file and reload after rotating the credential.
- Missing cgroup memory or CPU values are expected when the container runtime does not expose finite cgroup v2 limits. Root filesystem reporting remains available.
- A critical report only offers a conversation when the daemon has a default target and the user confirms in Paseo. No Agent starts automatically.
