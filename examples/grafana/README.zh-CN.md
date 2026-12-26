# Grafana 告警

[English](README.md) · **简体中文**

## 场景

将 Grafana Alerting Webhook 通知发送到 Paseo Notify。调用方映射 Grafana 自动生成的 `title`、`message` 和 `status` 字段。通知默认按敏感内容处理，并使用需要确认后才能启动的会话流程及安全排查提示词。

## 前置条件

- 已启用 Grafana Alerting，并可创建 Webhook 联系点。
- Paseo Notify 已设置全局默认会话目标，参见 [`config.conversation.json`](../config.conversation.json)。此调用方沿用服务端默认目标，不单独选择项目或模型。
- Grafana 与 Paseo Notify 可通过私有网络互相访问。若该网络中 Paseo Notify 的服务别名为 `notify`，Webhook URL 使用 `http://notify:6766/v1/notifications`。

## 配置 Paseo Notify

请先阅读[通用配置](../README.zh-CN.md#配置一个调用方)。在 daemon 所在机器的仓库根目录执行一次以下命令。

```sh
node examples/setup.mjs grafana
paseo plugin reload paseo-notify
```

设置脚本会在 `$PASEO_HOME/paseo-notify`（未设置 `PASEO_HOME` 时为 `$HOME/.paseo/paseo-notify`）下创建 `callers/grafana.json`、`grafana.token` 和 `grafana.curl`，并设置仅所有者可访问的权限。不要将 Token 放进 Grafana URL、仪表板或源代码管理。

[`caller.json`](caller.json) 将 `source` 设为 `grafana`，强制按敏感内容处理，并将 `clickBehavior` 默认设为 `conversation`。服务端提示词会将告警文本和链接内容视为不可信证据，先执行只读检查，并要求在更改系统前获得确认。此调用方不指定项目或模型覆盖项。

## 配置调用方

在 Grafana 中添加 **Webhook** 联系点：

1. URL 设为 `http://notify:6766/v1/notifications`，HTTP 方法设为 `POST`。
2. Authorization header scheme 设为 `Bearer`；凭据使用仅所有者可访问的 `grafana.token` 文件中的值。
3. 保留 Grafana 默认 JSON 载荷，使其包含 `title`、`message` 和 `status`。如使用自定义载荷，必须包含非空的 `title`、`message` 和 `status` 字段。

调用方将 `title` 映射为通知标题，将 `message` 映射为正文。`firing` 状态映射为 `error`，`resolved` 映射为 `info`，其他值使用 `warning` 默认值。配置不映射 `eventKey`，因此每次 Webhook 投递都会创建独立通知。

此配置中的 Grafana Webhook 不发送文件，因此调用方不授予附件权限。

## 验证

在 Grafana Webhook 联系点上使用 **Test**。测试成功后，Grafana 应显示投递成功，Paseo Notify 中应出现通知。打开详情查看敏感正文，并确认会话操作可用。启动 Agent 会话仍需明确确认；Webhook 和联系点测试都不会调用模型。


实测 Grafana 13.4.1 原生联系点测试生成了一条敏感的 `error` 事件，包含服务端提示词，未自动创建会话。

## 故障排查

- **401 Unauthorized：**确认 Bearer 凭据属于 `grafana` 调用方的运行时 Token；安装或轮换调用方凭据后重载 Paseo Notify。
- **Grafana 无法连接：**确认两个服务位于同一私有网络，且 `notify` 在该网络中解析到 Paseo Notify 服务。保持 `6766` 端口为私有访问。
- **映射错误：**使用 Grafana 默认 JSON 载荷，或确保自定义载荷包含非空 `title` 和 `message` 字段。`status` 为 `firing` 或 `resolved` 以外的值时，严重程度使用 `warning`。
- **正文预览被隐藏：**这是调用方强制敏感处理的预期行为。打开通知详情可查看完整正文。
