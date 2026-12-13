# 配置与 API 参考

[English](api.md) | **简体中文**

本文档提供 `paseo-notify` 完整的 `config.json` 配置字段、Unix Socket HTTP 接口、对话覆盖白名单、附件校验规则以及错误码说明。

## 配置说明（`config.json`）

文件路径：`$PASEO_HOME/paseo-notify/config.json`（默认 `~/.paseo/paseo-notify/config.json`）。

状态目录与配置文件的属主必须为 Paseo daemon 运行用户，且仅属主可访问（目录 `0700`，文件 `0600`）。配置采用严格校验，包含未知字段会被拒绝。

### 字段表

| 配置项 | 类型 | 必填 | 约束与行为 |
| --- | --- | --- | --- |
| `tokens` | `Record<string, string>` | 是 | 调用方 ID（`^[a-zA-Z0-9._-]{1,128}$`）到**互不相同的** Bearer Token（`^[A-Za-z0-9_-]{32,128}$`）的映射。不同调用方不可复用同一个 Token。 |
| `socketPath` | `string` | 否 | Unix Socket 绝对路径（需满足系统路径长度限制）。默认：`$PASEO_HOME/paseo-notify/submit.sock`（权限 `0600`）。 |
| `retentionDays` | `number` | 否 | `1`–`365` 的整数（默认 `30`）。启动时及每小时清理 `acceptedAt` 早于保留期的已接受事件，并清理无引用附件文件；`failed` 记录会保留以供显式重试。 |
| `conversation` | `object` | 否 | `clickBehavior: "conversation"` 的默认目标：`{ cwd, provider, modeId?, thinkingOptionId? }`。`cwd` 必须为已存在的绝对目录；`provider` 格式为 `<provider>/<model>`（`^[^/\s]+/[^\s]+$`，最长 256 字符）；`modeId` 为非空字符串；`thinkingOptionId` 匹配 `^[A-Za-z0-9._-]{1,128}$`。 |
| `conversationOverrides` | `object` | 否 | 单条通知覆盖参数白名单：`projects`（别名 → 绝对目录路径）与 `models`（`<provider>/<model>` → `{ modeIds?, thinkingOptionIds? }`）。 |

### 完整配置示例

```json
{
  "tokens": {
    "backup-job": "replace-with-a-32-to-128-char-url-safe-token-1",
    "monitor": "replace-with-a-32-to-128-char-url-safe-token-2"
  },
  "retentionDays": 30,
  "conversation": {
    "cwd": "/srv/ops/default-workspace",
    "provider": "openai/gpt-5",
    "modeId": "default",
    "thinkingOptionId": "medium"
  },
  "conversationOverrides": {
    "projects": {
      "backups": "/srv/ops/backups",
      "web": "/srv/apps/web"
    },
    "models": {
      "anthropic/claude-sonnet": {
        "modeIds": ["default", "plan"],
        "thinkingOptionIds": ["low", "high"]
      }
    }
  }
}
```

修改 `config.json` 后，请执行 `paseo plugin reload paseo-notify` 使配置生效。

### 对话覆盖解析规则

当通知指定 `clickBehavior: "conversation"` 时：

1. `project` 通过 `conversationOverrides.projects[project]` 解析，未传入时使用 `conversation.cwd`。目标目录在提交时以及实际创建 Agent 前都必须真实存在。
2. `provider` 未传入时使用 `conversation.provider`；若传入不同的 `provider`，必须存在于 `conversationOverrides.models` 中。
3. `modeId` 和 `thinkingOptionId` 必须属于默认模型配置（当未切换模型时）或位于 `conversationOverrides.models[provider]` 白名单内。
4. 切换到不同的 `provider` 时，默认模型的 `modeId` 和 `thinkingOptionId` 不会自动继承，除非显式传入且在目标模型白名单内。
5. 在 `clickBehavior: "details"` 下传入 `conversation` 字段会被拒绝，返回 `400`（`invalid_conversation_options`）。

## HTTP API

所有接口均通过 Unix Socket（`submit.sock`）提供：

- 鉴权：`Authorization: Bearer <token>`（恒定时间比对）
- `POST` 请求头：`Content-Type: application/json`
- 请求体上限：**12 MiB**（`12 * 1024 * 1024` 字节）
- 所有响应均附带 `Cache-Control: no-store`

### `POST /v1/notifications`

提交新通知，或按 `eventKey` 重放当前调用方的已有事件。

#### 请求体字段

请求体采用严格校验，未知字段会被拒绝。

| 字段 | 类型 | 必填 | 约束与默认值 |
| --- | --- | --- | --- |
| `eventKey` | `string` | 是 | 去首尾空白后 1–128 字符，调用方作用域内的幂等键。 |
| `source` | `string` | 是 | 去首尾空白后 1–128 字符，事件来源服务或任务名。 |
| `title` | `string` | 是 | 去首尾空白后 1–160 字符，通知标题。 |
| `body` | `string` | 是 | 去首尾空白后 1–32,768 字符，完整事件正文。 |
| `severity` | `string` | 否 | `"info"`（默认）、`"warning"`、`"error"` 或 `"critical"`。 |
| `occurredAt` | `string` | 否 | 带时区偏移的 ISO 8601 时间（如 `2026-12-13T01:30:00Z`），省略时默认取服务端接收时间。 |
| `sensitive` | `boolean` | 否 | 默认 `false`。为 `true` 时，系统推送隐藏 `title` 和 `body`，仅发送通用提示。 |
| `clickBehavior` | `string` | 否 | `"details"`（默认）或 `"conversation"`。 |
| `conversation` | `object` | 否 | 仅当 `clickBehavior` 为 `"conversation"` 时允许传入。可选字段：`project`、`provider`、`modeId`、`thinkingOptionId`。 |
| `attachments` | `array` | 否 | 最多 2 项：`{ name, mime, base64 }`。`name` 为 1–128 字符（不含 `/` `\` 及控制字符）；`mime` 支持 `"image/png"`、`"image/jpeg"`、`"application/pdf"`；解码后不超过 4 MiB 且会校验文件魔数。 |

#### 响应示例（`201 Created`）

```json
{
  "id": "b7f8c3a0-4e1d-4d8c-9f2a-1c3e5a7b9d0f",
  "status": "accepted",
  "acceptedAt": "2026-12-13T01:30:00.123Z",
  "openedAt": null
}
```

#### 投递、幂等与重试语义

- 参数校验（含对话白名单、目录存在性以及附件解码与魔数校验）在去重和落库**之前**执行；非法请求直接返回 `400`，不落库也不推送。
- 新事件会使用事件 `id` 作为推送去重键，通过 Paseo 通知 API 执行**一次同步投递**。
- 若遇到限流或传输失败，接口返回 `503` 及 `code: "delivery_failed"`。插件不维护后台重试队列，调用方可用相同 `eventKey` 决定是否重试。
- 对仍处于 `failed` 状态的 `eventKey` 重放提交，会使用原始推送键重新投递**原始已保存的事件**；同一 `eventKey` 的并发提交共享一次投递尝试。
- 对已处于 `accepted` 或 `opened` 状态的 `eventKey` 重放提交，直接返回 `201` 与当前状态，不会重复推送。

### `GET /v1/notifications/:id`

查询当前调用方提交的通知状态，返回 `200 OK`：

```json
{
  "id": "b7f8c3a0-4e1d-4d8c-9f2a-1c3e5a7b9d0f",
  "status": "opened",
  "acceptedAt": "2026-12-13T01:30:00.123Z",
  "openedAt": "2026-12-13T01:32:10.456Z"
}
```

- `status`：`"failed"` | `"accepted"` | `"opened"`
- `acceptedAt`：Paseo daemon 接受该通知的 ISO 8601 时间，未接受时为 `null`
- `openedAt`：客户端首次打开该通知的 ISO 8601 时间，未打开时为 `null`
- 查询其他调用方的通知 ID 会返回 `404`。

### 错误响应

为避免泄露文件系统路径、凭据或事件内容，错误响应统一返回通用提示及可选错误码 `code`：

```json
{
  "error": "Request could not be completed",
  "code": "invalid_conversation_options"
}
```

| HTTP 状态码 | `code` | 含义 |
| --- | --- | --- |
| `400` | `invalid_notification` | 字段校验失败（JSON 格式错误或缺少 `application/json` 时不返回 `code`）。 |
| `400` | `invalid_conversation_options` | `project`/`provider`/`modeId`/`thinkingOptionId` 不在允许范围、`cwd` 目录不存在，或在 `clickBehavior: "details"` 下传入了 `conversation`。 |
| `400` | `invalid_attachment` | 不支持的 MIME 类型、解码后超过 4 MiB，或文件魔数与 `mime` 不匹配。 |
| `401` | *（无）* | 缺少或无效的 Bearer Token。 |
| `404` | *（无）* | 路径不存在，或该通知 ID 不属于当前调用方。 |
| `413` | *（无）* | 请求体超过 12 MiB。 |
| `503` | `delivery_failed` | Paseo daemon 未能接受本次推送，可使用相同 `eventKey` 重试。 |

## 通过 SSH 远程上报

由于上报接口监听在私有 Unix Socket 而非 TCP 端口，Mac 或其他主机可以通过 SSH 直接调用而无需暴露网络端口：

```bash
ssh dev-service 'curl -sS --unix-socket ~/.paseo/paseo-notify/submit.sock \
  -X POST http://localhost/v1/notifications \
  -H "Authorization: Bearer '"${TOKEN}"'" \
  -H "Content-Type: application/json" \
  -d @-' <<'EOF'
{
  "eventKey": "mac-sync-2026-12-13",
  "source": "mac-backup",
  "title": "本地归档完成",
  "body": "18 秒内上传 420 MB。"
}
EOF
```
