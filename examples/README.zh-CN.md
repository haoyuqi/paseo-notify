# 调用示例

[English](README.md) · **简体中文**

在已有任务或 Webhook 中，用 `POST /v1/notifications` 提交 JSON，认证头为 `Authorization: Bearer <token>`。下文的 `NOTIFY_URL` 是完整接口地址。每个案例都附有调用方配置。按[快速开始](../README.zh-CN.md#快速开始)配置时，使用模板中的密钥 ID [生成 Token 和哈希](../docs/guide.zh-CN.md#生成-token-与-tokenhash)，替换占位哈希。

**插件返回**　首次接收成功时返回 `HTTP 201 Created`。以下是响应示例，`accepted` 表示插件已接受，无法据此确认设备已显示推送。

```json
{
  "id": "b7f8c3a0-4e1d-4d8c-9f2a-1c3e5a7b9d0f",
  "status": "accepted",
  "acceptedAt": "2026-12-15T01:30:00.123Z",
  "openedAt": null,
  "rateLimit": { "scope": "plugin", "remaining": 2 }
}
```

下方 Shell 片段共用这个函数。`NOTIFY_CURL` 指向**当前调用方**的私有 curl 认证文件。推送示例展示插件发出的标题和摘要，附件在收件箱详情中查看。

```sh
notify() {
  curl -fsS -K "$NOTIFY_CURL" -H 'Content-Type: application/json' --data-binary @- "$NOTIFY_URL"
}
```

## Airflow 发送日报

**调用**　在生成 `report.pdf` 的 Python 任务末尾提交文件。通过密钥管理注入 `NOTIFY_TOKEN`。 [调用方配置](callers/airflow.json)

```python
import base64, json, os, urllib.request
from pathlib import Path

pdf = base64.b64encode(Path("report.pdf").read_bytes()).decode("ascii")
payload = {"title": "Daily report", "body": "Report ready.", "silent": True,
           "attachments": [{"name": "report.pdf", "mime": "application/pdf", "base64": pdf}]}
req = urllib.request.Request(os.environ["NOTIFY_URL"], json.dumps(payload).encode(),
    headers={"Authorization": "Bearer " + os.environ["NOTIFY_TOKEN"], "Content-Type": "application/json"})
with urllib.request.urlopen(req, timeout=30) as response:
    print(response.status, json.load(response)["status"])
```

**返回**　`201 Created` · `status: accepted`

**系统推送**　无，静默投递。

**收件箱**　未读消息 **Daily report**。打开详情，点 `report.pdf` 预览日报。

## Jenkins 发送失败截图

**调用**　在已有构建的失败处理步骤中，用 Node.js 读取测试留下的 `failure.png`。 [调用方配置](callers/jenkins.json)

```sh
node <<'JS' | notify
const base64 = require('node:fs').readFileSync('failure.png', 'base64');
console.log(JSON.stringify({
  title: "Build #" + process.env.BUILD_NUMBER + " failed",
  body: "Browser test failed. See screenshot.",
  attachments: [{name: "failure.png", mime: "image/png", base64}]
}));
JS
```

**返回**　`201 Created` · `status: accepted`

**系统推送**

> **Build #42 failed**
>
> Browser test failed. See screenshot.

**收件箱**　以构建 42 为例，打开这条 `error` 通知可查看原始截图。

## Grafana 告警排查

**调用**　Webhook 联系点选择 POST、Bearer 认证和默认 JSON。以下只列出映射用到的字段。 [调用方配置](callers/grafana.json)

```json
{"title":"High CPU","message":"CPU usage reached 95%.","status":"firing"}
```

**返回**　`201 Created` · `status: accepted`

**系统推送**

> **Paseo Notify**
>
> Open Paseo to view this notification.

**收件箱**　列表只显示标题 **High CPU**，详情显示 `CPU usage reached 95%.`。配置[默认会话目标](../docs/guide.zh-CN.md#agent-会话)后，用户确认才会启动 Agent，并使用服务端的排查提示词。

## Uptime Kuma 中断与恢复

**调用**　监控项关联 Webhook，使用 JSON 预设和 Bearer 请求头。以下为中断时的关键字段。 [调用方配置](callers/uptime-kuma.json)

```json
{
  "monitor": {"id": 7, "name": "Store"},
  "heartbeat": {"status": 0, "time": "2026-12-15 01:30:00"},
  "msg": "Store is down."
}
```

**返回**　`201 Created` · `status: accepted`

**系统推送**

> **Store**
>
> Store is down.

**收件箱**　中断时记录 `error`。恢复时，新的心跳携带 `status: 1`，生成另一条 `info` 通知，推送正文取自新的 `msg`。

## restic 备份结果

**调用**　在备份脚本中按退出码发送结果，保留失败退出码。 [调用方配置](callers/restic.json)

```sh
if restic backup "$BACKUP_SOURCE"; then
  echo '{"title":"Backup complete","body":"Snapshot saved.","silent":true,"severity":"info"}' | notify
else
  rc=$?
  echo '{"title":"Backup failed","body":"Check the backup log."}' | notify || true
  exit "$rc"
fi
```

**返回**　`201 Created` · `status: accepted`

**系统推送**

> **Backup failed**
>
> Check the backup log.

**收件箱**　失败时显示 **Backup failed**，脚本保留备份退出码。成功时只记录未读消息 **Backup complete**，不发系统推送。

## 自写 Shell 脚本报告磁盘使用率

**调用**　已有脚本采集到磁盘使用率后，达到 80% 时发送提醒。这里用 85% 演示。 [调用方配置](callers/shell.json)

```sh
used=85
if [ "$used" -ge 80 ]; then
  notify <<JSON
{"title":"Disk usage","body":"Disk is $used% full.","severity":"warning","silent":false}
JSON
fi
```

**返回**　`201 Created` · `status: accepted`

**系统推送**

> **Disk usage**
>
> Disk is 85% full.

**收件箱**　新增一条 `warning` 消息。低于阈值时脚本不发请求。

## 其他配置模板

[全局会话](config.conversation.json) · [基础备份](callers/backup-job.json) · [备份排查](callers/backup-conversation.json) · [通用 Webhook](callers/generic-webhook.json)
