# Grafana 告警排查

[全部示例](README.zh-CN.md) · [English](grafana.md)

## 示例场景

CPU 使用率达到 95% 时，值班人员需要查看告警，再决定是否让 Agent 协助排查。锁屏上不应出现告警内容。

## 调用示例

[调用方配置步骤](README.zh-CN.md#接入一个调用方) · [完整响应示例](README.zh-CN.md#调用方收到什么)

1. 采用[告警配置](callers/grafana.json)，在插件全局配置里指定[默认会话目标](../docs/guide.zh-CN.md#agent-会话)。选择适合查看监控资料的工作目录和提供方。
2. 在 Grafana 的 **Alerting → Contact points** 新建 Webhook。URL 填入 `NOTIFY_URL` 的实际值，方法选 POST，Authorization Scheme 填 `Bearer`，Credentials 只填原始 Token。保留默认 JSON。
3. 点 **Test** 检查连通性。保存后，在 CPU 告警规则中选择该联系点，或通过通知策略把规则路由到它。以下是一次告警中插件读取的字段，测试消息的文案会不同。

```json
{"title":"High CPU","message":"CPU usage reached 95%.","status":"firing"}
```

## 试发与结果

插件返回 `201 Created` 和 `status: accepted`。`firing` 对应 `error`，收到 `resolved` 时对应 `info`。模板强制标记为敏感，系统推送只显示以下内容。

> **Paseo Notify**
>
> Open Paseo to view this notification.

收件箱列表显示 **High CPU**，隐藏正文。打开详情可读到 “CPU usage reached 95%.”。确认启动 Agent 后，它才会收到服务端预设的排查指引，先做只读检查。再次打开同一事件会复用已有会话。
