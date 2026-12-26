# Restic caller integration

**English** · [简体中文](README.zh-CN.md)

## Scenario

Run a normal `restic backup` command through `paseo-notify-restic`. A successful backup creates a silent Inbox notification with Markdown. A failed backup creates a push-enabled error notification with Markdown. The wrapper returns restic's exit status, so schedulers still see backup failures. It does not include restic output or backup paths in the event.

Each invocation uses `restic-<run-key>-success` or `restic-<run-key>-failure` as its `eventKey`. The wrapper runs `restic backup` on every invocation. Use the same `RESTIC_RUN_KEY` for retries of one run: repeated failures deduplicate with the failure event, while a recovered run uses the distinct success event.

## Prerequisites

- A working Paseo Notify installation and private caller setup. Follow the [shared installation and caller steps](../README.md#set-up-one-caller).
- A private network route from the caller container to Paseo Notify. The default URL is `http://notify:6766/v1/notifications`; set `PASEO_NOTIFY_URL` for another reachable HTTP or HTTPS endpoint.
- A restic repository, a `RESTIC_PASSWORD_FILE`, and the backup paths available inside the caller container. Keep repository passwords in a secret file, not in the image or command line.
- Docker access to the pinned `restic/restic:0.20.0` and `curlimages/curl:8.12.1` images.

## Configure Paseo Notify

Read the [shared setup](../README.md#set-up-one-caller). Run these commands once from the repository root on the daemon host.

```sh
node examples/setup.mjs restic
paseo plugin reload paseo-notify
```

The helper installs the hashed caller configuration and creates `restic.token` and `restic.curl` with owner-only permissions. Keep those files private. The example sends no attachments, so it does not need `policy.allowedAttachmentTypes`.

See [caller.json](caller.json) for the server settings.

## Configure the caller

Build the image from the repository root:

```sh
docker build -t paseo-restic-notify \
  -f examples/restic/Dockerfile examples/restic
```

Run it on the private network shared with Paseo Notify. Mount only the caller curl config and the restic password file as read-only secrets. Mount the repository and backup source as needed for your storage layout:

```sh
docker run --rm \
  --network "private-network-name" \
  --mount "type=bind,src=/path/to/restic.curl,dst=/run/secrets/restic.curl,readonly" \
  --mount "type=bind,src=/path/to/restic-password,dst=/run/secrets/restic-password,readonly" \
  --mount "type=bind,src=/path/to/restic-repository,dst=/backup-repository" \
  --mount "type=bind,src=/path/to/backup-source,dst=/backup-source,readonly" \
  -e RESTIC_REPOSITORY=/backup-repository \
  -e RESTIC_PASSWORD_FILE=/run/secrets/restic-password \
  -e RESTIC_RUN_KEY=nightly-run-001 \
  paseo-restic-notify /backup-source
```

Replace the sample network and paths with values for your deployment. Use a new run key for each scheduled backup and reuse that key only for retries of the same run. The wrapper accepts regular `restic backup` arguments, so flags such as `--tag` can follow the source path. Set `PASEO_NOTIFY_URL` when the daemon is reachable at a different private endpoint.

## Verify

Run the caller and confirm that the backup completes and the response reports an accepted event. The notification should appear in the Paseo Notify Inbox without an OS push. For a failed backup, confirm the caller exits nonzero and the error event is accepted with a push enabled. Retry using the same `RESTIC_RUN_KEY`; the server returns the existing event instead of creating another event for that outcome. The backup command runs again on each retry.

Use a nonexistent repository in a test environment to exercise the failure path. With restic 0.20.0 this returned 10 even when delivery also failed. If the backup succeeds but delivery fails, the script returns the curl exit code.

## Troubleshooting

- **HTTP 401:** Check that the mounted `restic.curl` belongs to the installed `restic` caller configuration, then reload Paseo Notify after caller configuration changes.
- **Cannot connect:** Check the private network, daemon listener, and the hostname in `PASEO_NOTIFY_URL`. `localhost` refers to the caller container when the daemon runs in a different container.
- **No push after success:** Successful backup notifications are intentionally silent and appear in the Inbox only. Failed backup notifications use the normal push path.
- **Backup command fails:** The wrapper submits a failure notification and preserves restic's nonzero exit status even if notification delivery also fails. When the backup succeeds but notification delivery fails, the wrapper returns curl's nonzero status. Check the repository, password file, and source access inside the caller container.
