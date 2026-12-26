# Uptime Kuma

[English](README.md) · **简体中文**

## 场景

将 Uptime Kuma HTTP 监控状态变化发送到 Paseo Notify。使用 Kuma 内置的 JSON Webhook 正文映射监控名称和消息，并根据监控 ID、心跳状态和时间戳生成稳定的事件键。

## 前置条件

- 已启用 HTTP 监控和 Webhook 通知的 Uptime Kuma。已使用 Uptime Kuma 2.5.13 验证。
- Kuma 与 Paseo Notify 必须能通过同一个私有 Docker 网络互相访问。本集成无需将 Notify HTTP 端口发布到宿主机。
- 本集成只发送文本，不授予附件权限。

## 配置 Paseo Notify

请先阅读[通用配置](../README.zh-CN.md#配置一个调用方)。在 daemon 所在机器的仓库根目录执行一次以下命令。

```sh
node examples/setup.mjs uptime-kuma
paseo plugin reload paseo-notify
```

此命令会在 Paseo Notify 状态目录中创建运行时调用方文件 `callers/uptime-kuma.json`、原始 Token 文件 `uptime-kuma.token` 和 curl 配置 `uptime-kuma.curl`。这些文件仅应由当前用户访问。仓库中的 [`caller.json`](caller.json) 只包含占位 Token 哈希。Kuma 不发送附件，因此无需配置 `policy.allowedAttachmentTypes`。

## 配置调用方

在 Uptime Kuma 中创建 **Webhook** 通知：

1. POST URL 填写 `http://notify:6766/v1/notifications`。
2. 选择 **POST** 和预设的 **application/json** 请求正文。
3. 添加 `Authorization` 请求头，值为 `Bearer <token>`，并使用 `uptime-kuma.token` 中的内容。不要把 Token 放进 URL 或保存到示例文件。
4. 将此通知关联到 HTTP 监控，并启用服务不可用和恢复时的通知。

选择 JSON 预设，使请求正文包含 Kuma 的 `monitor`、`heartbeat` 和 `msg` 字段。调用方将 `monitor.name` 映射为标题，将 `msg` 映射为正文，并按以下规则映射 `heartbeat.status`：

| Kuma 心跳状态 | Paseo Notify 级别 |
| --- | --- |
| `0`（不可用） | `error` |
| `1`（正常） | `info` |
| 其他非空值 | `warning` |

事件键包含监控 ID、心跳状态和心跳时间。如改用自定义请求正文，请保留这些映射字段，或相应更新调用方映射。

## 验证

仅对可随时停启的测试服务执行此操作。使用真实监控状态变化验证。Webhook 的测试消息可能不含完整的心跳字段。

先确认受监控的 HTTP 地址正常响应且 Kuma 显示监控正常。让该地址暂时不可用，并等待 Kuma 下次检查；Paseo Notify 应收到一条 `error` 事件。恢复地址后等待下一次检查；Paseo Notify 应收到一条 `info` 事件。在 Paseo 收件箱中检查这两条事件。

## 故障排查

- **401 Unauthorized：**确认请求头格式为 `Authorization: Bearer <token>`，并确认 Token 属于 setup 命令创建的 `uptime-kuma` 调用方。
- **连接失败或超时：**确认 Kuma 能在同一个私有 Docker 网络中解析 `notify` 并访问端口 `6766`。
- **400 invalid_mapping_input：**使用 application/json 预设；若更改请求正文，请同步更新字段映射。请求必须包含标题、消息、监控 ID、状态和心跳时间。
- **未收到恢复事件：**Kuma 只在状态变化时通知。确认通知已关联到监控，且监控地址恢复后返回了被接受的 HTTP 状态码。
