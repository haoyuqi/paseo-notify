# 调用示例

[English](README.md) · **简体中文**

假设 Paseo Notify 和现有任务都已运行。选一个场景，只配置对应的调用方即可。

- [Airflow 发送日报](airflow.zh-CN.md)
- [Jenkins 发送失败截图](jenkins.zh-CN.md)
- [Grafana 告警排查](grafana.zh-CN.md)
- [Uptime Kuma 中断与恢复](uptime-kuma.zh-CN.md)
- [restic 备份结果](restic.zh-CN.md)
- [自写 Shell 脚本报告磁盘使用率](shell.zh-CN.md)

## 接入一个调用方

1. 把所选案例的 JSON 模板按原文件名放到 `$PASEO_HOME/paseo-notify/callers/`，权限设为 `0600`。用模板里的 `keys[0].id` [生成 Token 和哈希](../docs/guide.zh-CN.md#生成-token-与-tokenhash)。例如 `airflow.json` 用的是 `airflow01`。把哈希填入 `tokenHash`，原始 Token 只交给对应的调用方。
2. 如果案例需要会话，先按案例配置会话目标，再执行 `paseo plugin reload paseo-notify`。将 `NOTIFY_URL` 设为任务执行器或 Webhook 能访问的完整地址，路径为 `/v1/notifications`，请求方法为 POST。独立容器里的回环地址指向容器自身，跨主机调用请用 HTTPS。
3. Jenkins、restic 和自写脚本请参照[快速开始](../README.zh-CN.md#快速开始)，将 `header = "Authorization: Bearer <token>"` 写入权限为 `0600` 的私有 curl 文件。让 `NOTIFY_CURL` 指向执行任务时可读的文件路径。

### 调用方收到什么

首次提交成功时，插件返回 `HTTP 201 Created`。示例中的 `notify` 函数会输出如下结构的 JSON，Webhook 界面可能只提示发送成功。

```json
{
  "id": "b7f8c3a0-4e1d-4d8c-9f2a-1c3e5a7b9d0f",
  "status": "accepted",
  "acceptedAt": "2026-12-15T01:30:00.123Z",
  "openedAt": null,
  "rateLimit": { "scope": "plugin", "remaining": 2 }
}
```

`accepted` 表示插件已接收。想知道用户是否打开过通知，可用同一凭据请求 `GET /v1/notifications/<id>`，查看 `openedAt`。各案例展示插件发出的推送标题和摘要，设备是否显示还取决于通知设置。

## 其他配置模板

[全局会话](config.conversation.json) · [基础备份](callers/backup-job.json) · [备份排查](callers/backup-conversation.json) · [通用 Webhook](callers/generic-webhook.json)
