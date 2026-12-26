# 调用示例

[English](README.md) · **简体中文**

假设 Paseo Notify 和现有任务都已运行。选一个场景，只配置对应的调用方即可。

- [Airflow 发送日报](#airflow-发送日报)
- [Jenkins 发送失败截图](#jenkins-发送失败截图)
- [Grafana 告警排查](#grafana-告警排查)
- [Uptime Kuma 中断与恢复](#uptime-kuma-中断与恢复)
- [restic 备份结果](#restic-备份结果)
- [自写 Shell 脚本报告磁盘使用率](#自写-shell-脚本报告磁盘使用率)

## 接入一个调用方

1. 把所选案例的 JSON 模板按原文件名放到 `$PASEO_HOME/paseo-notify/callers/`，权限设为 `0600`。用模板里的 `keys[0].id` [生成 Token 和哈希](../docs/guide.zh-CN.md#生成-token-与-tokenhash)。例如 `airflow.json` 用的是 `airflow01`。把哈希填入 `tokenHash`，原始 Token 只交给对应的调用方。
2. 如果案例需要会话，先按案例配置会话目标，再执行 `paseo plugin reload paseo-notify`。将 `NOTIFY_URL` 设为任务执行器或 Webhook 能访问的完整地址，路径为 `/v1/notifications`，请求方法为 POST。独立容器里的回环地址指向容器自身，跨主机调用请用 HTTPS。
3. Jenkins、restic 和自写脚本共用下面的函数。参照[快速开始](../README.zh-CN.md#快速开始)，将 `header = "Authorization: Bearer <token>"` 写入权限为 `0600` 的私有 curl 文件。让 `NOTIFY_CURL` 指向执行任务时可读的文件路径，把函数放到同一脚本的案例代码之前。

```sh
notify() {
  curl -fsS --max-time 30 -K "$NOTIFY_CURL" -H 'Content-Type: application/json' --data-binary @- "$NOTIFY_URL"
}
```

### 调用方收到什么

首次提交成功时，插件返回 `HTTP 201 Created`。上面的函数会输出如下结构的 JSON，Webhook 界面可能只提示发送成功。

```json
{
  "id": "b7f8c3a0-4e1d-4d8c-9f2a-1c3e5a7b9d0f",
  "status": "accepted",
  "acceptedAt": "2026-12-15T01:30:00.123Z",
  "openedAt": null,
  "rateLimit": { "scope": "plugin", "remaining": 2 }
}
```

`accepted` 表示插件已接收。想知道用户是否打开过通知，可用同一凭据请求 `GET /v1/notifications/<id>`，查看 `openedAt`。下文展示插件发出的推送标题和摘要，设备是否显示还取决于通知设置。

## Airflow 发送日报

每天早上，Airflow 生成一份销售日报。团队希望上班后在收件箱里读 PDF，生成时无需打扰任何人。

**接入步骤**

1. 使用[日报配置](callers/airflow.json)，它只允许 PDF 附件。通过密钥管理把原始 Token 注入执行任务的 worker，变量名为 `NOTIFY_TOKEN`，同时设置 `NOTIFY_URL`。
2. 在生成日报的 Python 函数内，等文件写完并关闭后执行以下代码。把 `report.pdf` 改为本次运行的文件路径。放在同一任务里可以直接读取文件，也能避免 DAG 解析时误发。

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

**试发与结果**

手动触发一次 DAG，任务日志应输出 `201 accepted`。打开收件箱里的 **Daily report**，正文为 “Report ready.”，点 `report.pdf` 预览当天数据。这里设置了 `silent: true`，没有系统推送。

若返回 `400 invalid_attachment`，先确认 PDF 已完整写入、未加密且不超过 4 MiB。若返回 `403 forbidden_attachment`，检查当前 Token 对应的配置是否允许 PDF。

## Jenkins 发送失败截图

浏览器回归测试偶尔失败。值班人员希望从推送知道哪次构建失败，打开通知就能看到出错时的页面。

**接入步骤**

1. 使用[截图配置](callers/jenkins.json)。在 Jenkins 中把私有 curl 文件作为 Secret file 绑定到 `NOTIFY_CURL`，并设置 `NOTIFY_URL`。构建节点需要 Node.js 和 curl。
2. 让测试在失败时把脱敏截图写到当前工作区的 `failure.png`。每次构建使用干净的工作区，避免发送上次的截图。
3. 在 Freestyle 项目的 **Execute shell** 中，把共用函数放在开头，再用下面的代码替换原测试命令。将 `npm test` 换成实际命令，截图要在清理工作区前读取。

```sh
rc=0
npm test || rc=$?
if [ "$rc" -ne 0 ] && [ -s failure.png ]; then
  node <<'JS' | notify || echo "Screenshot notification failed" >&2
const base64 = require('node:fs').readFileSync('failure.png', 'base64');
console.log(JSON.stringify({
  title: "Build #" + process.env.BUILD_NUMBER + " failed",
  body: "Browser test failed. See screenshot.",
  attachments: [{name: "failure.png", mime: "image/png", base64}]
}));
JS
fi
exit "$rc"
```

**试发与结果**

在测试分支让一次断言失败。以第 42 次构建为例，提交成功返回 `201 Created` 和 `status: accepted`，构建仍以测试的失败码退出。系统推送如下。

> **Build #42 failed**
>
> Browser test failed. See screenshot.

打开 **Build #42 failed**，在这条 `error` 通知中查看原图。测试通过或未产生截图时，脚本跳过提交。

## Grafana 告警排查

CPU 使用率达到 95% 时，值班人员需要查看告警，再决定是否让 Agent 协助排查。锁屏上不应出现告警内容。

**接入步骤**

1. 采用[告警配置](callers/grafana.json)，在插件全局配置里指定[默认会话目标](../docs/guide.zh-CN.md#agent-会话)。选择适合查看监控资料的工作目录和提供方。
2. 在 Grafana 的 **Alerting → Contact points** 新建 Webhook。URL 填入 `NOTIFY_URL` 的实际值，方法选 POST，Authorization Scheme 填 `Bearer`，Credentials 只填原始 Token。保留默认 JSON。
3. 点 **Test** 检查连通性。保存后，在 CPU 告警规则中选择该联系点，或通过通知策略把规则路由到它。以下是一次告警中插件读取的字段，测试消息的文案会不同。

```json
{"title":"High CPU","message":"CPU usage reached 95%.","status":"firing"}
```

**试发与结果**

插件返回 `201 Created` 和 `status: accepted`。`firing` 对应 `error`，收到 `resolved` 时对应 `info`。模板强制标记为敏感，系统推送只显示以下内容。

> **Paseo Notify**
>
> Open Paseo to view this notification.

收件箱列表显示 **High CPU**，隐藏正文。打开详情可读到 “CPU usage reached 95%.”。确认启动 Agent 后，它才会收到服务端预设的排查指引，先做只读检查。再次打开同一事件会复用已有会话。

## Uptime Kuma 中断与恢复

网店探测失败时提醒值班人员，恢复时再发一条消息，方便对照两次状态变化。

**接入步骤**

1. 使用[监控配置](callers/uptime-kuma.json)。在 **设置 → 通知** 新建 Webhook，URL 填入 `NOTIFY_URL` 的实际值，请求体选预设 **JSON**。
2. 在附加请求头中填入 `{"Authorization":"Bearer <token>"}`，替换为该监控的原始 Token。保存后编辑监控项 **Store**，启用这条通知并保存。
3. 用测试监控项模拟一次不可用再恢复。保留默认请求体，插件需要真实心跳里的监控 ID、状态和时间来区分事件。以下只截取中断时的关键字段。

```json
{
  "monitor": {"id": 7, "name": "Store"},
  "heartbeat": {"status": 0, "time": "2026-12-15 01:30:00"},
  "msg": "Store is down."
}
```

**试发与结果**

两次新事件各返回一次 `201 Created` 和 `status: accepted`。以示例中的 `msg` 为准，中断时收到以下推送。

> **Store**
>
> Store is down.

恢复时，新的心跳带上 `status: 1` 和新的 `time`。如果 `msg` 为 “Store is up.”，第二条推送就是 **Store** / “Store is up.”。收件箱会保留中断的 `error` 和恢复的 `info` 两条记录。

## restic 备份结果

夜间备份成功只留一条记录，失败才提醒。调度器仍需根据 restic 的退出码判断是否重试。

**接入步骤**

1. 使用[备份配置](callers/restic.json)，按上文设置 `NOTIFY_URL` 和 `NOTIFY_CURL`。沿用脚本现有的仓库和密码配置，把待备份目录赋给 `BACKUP_SOURCE`。
2. 在共用函数之后，用下面的分支替换原来的备份命令。保留你原有的备份参数，避免重复执行备份。

```sh
if restic backup "$BACKUP_SOURCE"; then
  echo '{"title":"Backup complete","body":"Snapshot saved.","silent":true,"severity":"info"}' | notify
else
  rc=$?
  echo '{"title":"Backup failed","body":"Check the backup log."}' | notify || true
  exit "$rc"
fi
```

**试发与结果**

用临时仓库和测试目录跑一次。成功时返回 `201 Created` 和 `status: accepted`，收件箱新增 **Backup complete**，正文为 “Snapshot saved.”，不发系统推送。再将测试脚本指向一个未初始化的临时仓库，检查失败推送。

> **Backup failed**
>
> Check the backup log.

失败通知也能返回 `201 Created`。打开 **Backup failed** 后，按提示查看备份日志。即使通知提交失败，脚本也会返回原始备份失败码。备份成功时，脚本末尾的退出码取决于通知提交是否成功。

## 自写 Shell 脚本报告磁盘使用率

已有巡检脚本定时检查根分区。使用率达到 80% 时提醒清理空间，低于阈值时不产生消息。

**接入步骤**

1. 使用[脚本配置](callers/shell.json)，设置 `NOTIFY_URL` 和 `NOTIFY_CURL`。将共用函数和下方代码依次放进巡检脚本。
2. 默认读取 `df -P /` 的使用率。试发时可以通过 `USED_PERCENT` 临时指定读数，无需真的写满磁盘。

```sh
used=${USED_PERCENT:-$(df -P / | awk 'NR == 2 { sub(/%$/, "", $5); print $5 }')}
case "$used" in ''|*[!0-9]*) exit 1 ;; esac
if [ "$used" -ge 80 ]; then
  notify <<JSON
{"title":"Disk usage","body":"Disk is $used% full.","severity":"warning","silent":false}
JSON
fi
```

**试发与结果**

假设脚本名为 `disk.sh`。运行 `USED_PERCENT=79 sh disk.sh` 没有请求。运行 `USED_PERCENT=85 sh disk.sh` 则返回 `201 Created` 和 `status: accepted`，并收到以下推送。

> **Disk usage**
>
> Disk is 85% full.

收件箱新增一条 `warning`。请求中的 `silent: false` 覆盖模板的静默默认值。定时执行时不要设置测试变量。只要使用率仍达到阈值，每次执行都会提交。

## 其他配置模板

[全局会话](config.conversation.json) · [基础备份](callers/backup-job.json) · [备份排查](callers/backup-conversation.json) · [通用 Webhook](callers/generic-webhook.json)
