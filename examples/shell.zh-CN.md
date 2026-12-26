# 自写 Shell 脚本报告磁盘使用率

[全部示例](README.zh-CN.md) · [English](shell.md)

## 示例场景

已有巡检脚本定时检查根分区。使用率达到 80% 时提醒清理空间，低于阈值时不产生消息。

## 调用示例

[调用方配置步骤](README.zh-CN.md#接入一个调用方) · [完整响应示例](README.zh-CN.md#调用方收到什么)

1. 使用[脚本配置](callers/shell.json)，设置 `NOTIFY_URL` 和 `NOTIFY_CURL`。将下方代码放进巡检脚本。
2. 默认读取 `df -P /` 的使用率。试发时可以通过 `USED_PERCENT` 临时指定读数，无需真的写满磁盘。

```sh
notify() {
  curl -fsS --max-time 30 -K "$NOTIFY_CURL" -H 'Content-Type: application/json' --data-binary @- "$NOTIFY_URL"
}

used=${USED_PERCENT:-$(df -P / | awk 'NR == 2 { sub(/%$/, "", $5); print $5 }')}
case "$used" in ''|*[!0-9]*) exit 1 ;; esac
if [ "$used" -ge 80 ]; then
  notify <<JSON
{"title":"Disk usage","body":"Disk is $used% full.","severity":"warning","silent":false}
JSON
fi
```

## 试发与结果

假设脚本名为 `disk.sh`。运行 `USED_PERCENT=79 sh disk.sh` 没有请求。运行 `USED_PERCENT=85 sh disk.sh` 则返回 `201 Created` 和 `status: accepted`，并收到以下推送。

> **Disk usage**
>
> Disk is 85% full.

收件箱新增一条 `warning`。请求中的 `silent: false` 覆盖模板的静默默认值。定时执行时不要设置测试变量。只要使用率仍达到阈值，每次执行都会提交。
