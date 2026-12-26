# Uptime Kuma 中断与恢复

[全部示例](README.zh-CN.md) · [English](uptime-kuma.md)

## 示例场景

网店探测失败时提醒值班人员，恢复时再发一条消息，方便对照两次状态变化。

## 调用示例

[调用方配置步骤](README.zh-CN.md#接入一个调用方) · [完整响应示例](README.zh-CN.md#调用方收到什么)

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

## 试发与结果

两次新事件各返回一次 `201 Created` 和 `status: accepted`。以示例中的 `msg` 为准，中断时收到以下推送。

> **Store**
>
> Store is down.

恢复时，新的心跳带上 `status: 1` 和新的 `time`。如果 `msg` 为 “Store is up.”，第二条推送就是 **Store** / “Store is up.”。收件箱会保留中断的 `error` 和恢复的 `info` 两条记录。
