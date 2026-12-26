# restic backup result

[All examples](README.md) · [简体中文](restic.zh-CN.md)

## Scenario

A nightly backup should leave a quiet record on success and alert on failure. The scheduler needs the original restic failure code to decide whether to retry.

## Example request

[Caller setup](README.md#connect-a-caller) · [Full response example](README.md#what-the-caller-receives)

1. Use the [backup configuration](callers/restic.json) and set `NOTIFY_URL` and `NOTIFY_CURL`. Keep the existing repository and password settings. Set `BACKUP_SOURCE` to the directory to back up.
2. Replace the original backup command with this block. Keep your backup flags and run the backup only once.

```sh
notify() {
  curl -fsS --max-time 30 -K "$NOTIFY_CURL" -H 'Content-Type: application/json' --data-binary @- "$NOTIFY_URL"
}

if restic backup "$BACKUP_SOURCE"; then
  echo '{"title":"Backup complete","body":"Snapshot saved.","silent":true,"severity":"info"}' | notify
else
  rc=$?
  echo '{"title":"Backup failed","body":"Check the backup log."}' | notify || true
  exit "$rc"
fi
```

## Test and verify

Run against a temporary repository and test directory. On success, expect `201 Created` with `status: accepted` and a quiet **Backup complete** event reading “Snapshot saved.” Then point the test script at an uninitialized temporary repository to check the failure push.

> **Backup failed**
>
> Check the backup log.

The failure notification can also return `201 Created`. Open **Backup failed** and check the backup log. Even if notification delivery fails, the script returns the backup failure code. On a successful backup, the final exit code reflects the submission result.
