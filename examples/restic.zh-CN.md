# restic 备份结果

[全部示例](README.zh-CN.md) · [English](restic.md)

## 示例场景

夜间备份成功只留一条记录，失败才提醒。调度器仍需根据 restic 的退出码判断是否重试。

## 调用示例

[调用方配置步骤](README.zh-CN.md#接入一个调用方) · [完整响应示例](README.zh-CN.md#调用方收到什么)

1. 使用[备份配置](callers/restic.json)，设置 `NOTIFY_URL` 和 `NOTIFY_CURL`。沿用脚本现有的仓库和密码配置，把待备份目录赋给 `BACKUP_SOURCE`。
2. 用下面的分支替换原来的备份命令。保留你原有的备份参数，避免重复执行备份。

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

## 试发与结果

用临时仓库和测试目录跑一次。成功时返回 `201 Created` 和 `status: accepted`，收件箱新增 **Backup complete**，正文为 “Snapshot saved.”，不发系统推送。再将测试脚本指向一个未初始化的临时仓库，检查失败推送。

> **Backup failed**
>
> Check the backup log.

失败通知也能返回 `201 Created`。打开 **Backup failed** 后，按提示查看备份日志。即使通知提交失败，脚本也会返回原始备份失败码。备份成功时，脚本末尾的退出码取决于通知提交是否成功。
