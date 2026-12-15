# 配置与 API 参考

[English](api.md) | **简体中文**

本文档提供 `paseo-notify` 完整的 `config.json` 配置字段、调用方认证与权限策略、Unix Socket HTTP 接口、对话覆盖白名单、附件校验规则以及错误码说明。

## 配置说明（`config.json`）

文件路径：`$PASEO_HOME/paseo-notify/config.json`（默认 `~/.paseo/paseo-notify/config.json`）。

状态目录与配置文件的属主必须为 Paseo daemon 运行用户，且仅属主可访问（目录 `0700`，文件 `0600`）。配置采用严格校验，未知字段与重复 JSON 键均会被拒绝。同一操作系统 UID 下的进程共享宿主机文件系统信任边界；调用方凭据用于提供逻辑隔离与按调用方的最小权限策略控制。

### 顶层字段表

| 配置项 | 类型 | 必填 | 约束与行为 |
| --- | --- | --- | --- |
| `schemaVersion` | `1` | 是 | 必填整数 `1`。旧版 `tokens` 配置会被直接拒绝。 |
| `callers` | `Record<string, CallerConfig>` | 是 | 不可变调用方 ID（`^[a-zA-Z0-9._-]{1,128}$`）到调用方配置的映射。允许空对象 `{}`（不启动提交 Socket，同时保留 Paseo 历史通知查询 RPC）。 |
| `socketPath` | `string` | 否 | Unix Socket 绝对路径。父目录必须仅属主可访问（`0700`）且满足平台路径字节长度上限。默认：`$PASEO_HOME/paseo-notify/submit.sock`（权限 `0600`）。 |
| `retentionDays` | `number` | 否 | `1`–`365` 的整数（默认 `30`）。启动时及每小时清理 `acceptedAt` 早于保留期的已接受事件，并清理无引用附件文件；`failed` 记录会保留以供显式重试。 |
| `conversation` | `object` | 否 | `clickBehavior: "conversation"` 的默认目标：`{ cwd, provider, modeId?, thinkingOptionId? }`。`cwd` 必须为已存在的绝对目录；`provider` 格式为 `<provider>/<model>`（`^[^/\s]+/[^\s]+$`，最长 256 字符）；`modeId` 与 `thinkingOptionId` 匹配 `^[A-Za-z0-9._-]{1,128}$`。 |
| `conversationOverrides` | `object` | 否 | 单条通知覆盖参数白名单：`projects`（别名 → 绝对目录路径）与 `models`（`<provider>/<model>` → `{ modeIds?, thinkingOptionIds? }`）。 |

### 调用方与密钥字段（`callers.<callerId>`）

| 字段 | 类型 | 默认值 | 约束与行为 |
| --- | --- | --- | --- |
| `enabled` | `boolean` | `true` | 为 `false` 时拒绝该调用方的所有认证请求，并禁止为其历史事件首次创建 Agent（已创建的对话仍允许 Paseo 用户复用）。 |
| `keys` | `KeyConfig[]` | *（必填）* | `0`–`5` 个 Key，支持零停机平滑轮换。每项为 `{ id, tokenHash, expiresAt?, revokedAt? }`。`id`（`^[A-Za-z0-9_-]{4,32}$`）与 `tokenHash`（`^sha256:[0-9a-f]{64}$`）在所有调用方间全局唯一。`revokedAt` 一旦设置立即吊销；`expiresAt` 每次请求按服务端时间实时校验。 |
| `policy.allowedSources` | `string[]` | `[callerId]` | 非空去重的允许 `source` 列表。 |
| `policy.allowAttachments` | `boolean` | `false` | 必须显式设为 `true` 才允许提交附件。 |
| `policy.maxSeverity` | `string` | `"critical"` | 允许的最高严重级别（`info < warning < error < critical`）。 |
| `policy.requireSensitive` | `boolean` | `false` | 为 `true` 时，对所有新提交与历史失败事件重试强制升级为 `sensitive: true`（只升不降，不返回 `403`）。 |
| `policy.conversation` | `object` | `{ enabled: false }` | `{ enabled, allowedProjects?, allowedModels?, allowedModeIds? }`。开启时，省略某项白名单则**仅允许对应的全局默认目标**；显式配置 `allowedProjects` 时，请求必须显式传入列表内的项目别名（禁止省略 `project` 回退默认 `cwd`）。 |

#### 生成 Token 与 `tokenHash`

Token 格式为 `pn_<keyId>.<secret>`（`<secret>` 需为 32–128 字符 URL-safe 高熵随机串，推荐 32 字节随机数 base64url 编码）。`tokenHash` 为完整 UTF-8 Token 字符串（不含换行）的 SHA-256 摘要：

```bash
TOKEN="pn_backup01.$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')"
printf 'sha256:%s\n' "$(printf '%s' "$TOKEN" | sha256sum | awk '{print $1}')"
```

### 完整配置示例

```json
{
  "schemaVersion": 1,
  "retentionDays": 30,
  "callers": {
    "backup-job": {
      "enabled": true,
      "keys": [
        {
          "id": "backup01",
          "tokenHash": "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
          "expiresAt": "2027-12-31T23:59:59Z"
        }
      ],
      "policy": {
        "allowedSources": ["backup-job", "pg-dump"],
        "allowAttachments": true,
        "maxSeverity": "critical",
        "requireSensitive": true,
        "conversation": {
          "enabled": true,
          "allowedProjects": ["backups"],
          "allowedModels": ["openai/gpt-5"],
          "allowedModeIds": ["default"]
        }
      }
    },
    "disk-monitor": {
      "keys": [
        {
          "id": "disk01",
          "tokenHash": "sha256:fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210"
        }
      ]
    }
  },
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

建议以 `0600` 权限写入临时文件后原子替换 `config.json`，再执行 `paseo plugin reload paseo-notify` 使配置生效。

### 对话覆盖与目标快照规则

当通知指定 `clickBehavior: "conversation"` 时：

1. 全局配置（`conversation` / `conversationOverrides`）与 `caller.policy.conversation` 必须同时授权解析出的完整目标（`project`、`cwd`、`provider`、`modeId`、`thinkingOptionId`）。
2. 提交时会将规范化后的目标快照持久化随事件保存。
3. 首次创建 Agent 前，服务端独立校验用户确认、`clickBehavior === "conversation"`、调用方启用状态、当前策略、全局白名单，以及项目别名是否仍指向同一个规范化目录。
4. 在 `clickBehavior: "details"` 下传入 `conversation`（包括空对象 `{}`）会被拒绝，返回 `400`（`invalid_conversation_options`）。
5. **迁移与历史事件兼容**：旧版 `tokens` 配置需手动迁移到 `schemaVersion: 1`（`callers`）。`callerId` 是不可变持久化身份，切勿将已删除的 `callerId` 重新分配给其他服务。升级前遗留且缺少目标快照的历史 `conversation` 事件仍可查看详情，但默认禁止首次创建 Agent；已关联 `conversationId` 的历史事件即使调用方后续被禁用仍允许授权 Paseo 用户继续复用打开。

## HTTP API

所有接口均通过 Unix Socket（`submit.sock`）提供：

- 鉴权：唯一 `Authorization: Bearer pn_<keyId>.<secret>` 请求头（重复头直接返回 `401`）
- `POST` 请求头：唯一 `Content-Type: application/json`（可选 `charset=utf-8`）且最多一个 `Content-Encoding: identity`（否则返回 `415`）
- 请求体上限：**12 MiB**（`12 * 1024 * 1024` 字节）；拒绝重复 JSON 键与 `__proto__` 键（`400`）
- 服务端超时与边界：`headersTimeout: 10s`、`requestTimeout: 30s`、`keepAliveTimeout: 5s`、`maxHeaderSize: 16 KiB`、`maxRequestsPerSocket: 100`
- 所有响应均附带 `Cache-Control: no-store`

### `POST /v1/notifications`

提交新通知，或按 `eventKey` 重放当前调用方的已有事件。

#### 请求体字段

请求体采用严格校验，未知字段与重复 JSON 键均会被拒绝。

| 字段 | 类型 | 必填 | 约束与默认值 |
| --- | --- | --- | --- |
| `eventKey` | `string` | 是 | 去首尾空白后 1–128 字符，调用方作用域内的幂等键。 |
| `source` | `string` | 是 | 去首尾空白后 1–128 字符，不含控制字符；必须在 `caller.policy.allowedSources`（默认 `[callerId]`）中。 |
| `title` | `string` | 是 | 去首尾空白后 1–160 字符，通知标题。 |
| `body` | `string` | 是 | 去首尾空白后 1–32,768 字符，完整事件正文。 |
| `severity` | `string` | 否 | `"info"`（默认）、`"warning"`、`"error"` 或 `"critical"`，受 `caller.policy.maxSeverity` 限制。 |
| `occurredAt` | `string` | 否 | 带时区偏移的 ISO 8601 / RFC 3339 时间（如 `2026-12-13T01:30:00Z`），支持历史补发；省略时默认取服务端接收时间。 |
| `sensitive` | `boolean` | 否 | 默认 `false`。若 `caller.policy.requireSensitive` 为 `true` 则自动强制升级为 `true`。 |
| `clickBehavior` | `string` | 否 | `"details"`（默认）或 `"conversation"`。 |
| `conversation` | `object` | 否 | 仅当 `clickBehavior` 为 `"conversation"` 时允许传入。可选字段：`project`、`provider`、`modeId`、`thinkingOptionId`。 |
| `attachments` | `array` | 否 | 需要 `caller.policy.allowAttachments: true`。最多 2 项：`{ name, mime, base64 }`。`name` 为 1–128 字符（不含 `/` `\` 及控制字符）；`mime` 支持 `"image/png"`、`"image/jpeg"`、`"application/pdf"`；解码后不超过 4 MiB 且校验文件魔数。 |

#### 响应示例（`201 Created`）

```json
{
  "id": "b7f8c3a0-4e1d-4d8c-9f2a-1c3e5a7b9d0f",
  "status": "accepted",
  "acceptedAt": "2026-12-13T01:30:00.123Z",
  "openedAt": null,
  "rateLimit": { "scope": "plugin", "remaining": 2 }
}
```

#### 投递、幂等与重试语义

- 参数校验与调用方策略授权在去重和落库**之前**执行；越权（`403`）或非法（`400`）请求不落库也不推送。
- 新事件会使用事件 `id` 作为推送去重键，通过 Paseo 通知 API 执行**一次同步投递**。
- 限流返回 `429`，投递传输异常返回 `503 delivery_failed`。插件不排队、不自动重试。调用方决定是否沿用原 `eventKey` 重新提交。
- 对仍处于 `failed` 状态的 `eventKey` 重放提交，会先用调用方当前策略**重新授权原始已保存的事件**（若已开启 `requireSensitive` 则持久化升级为敏感），通过后再使用原始推送键投递；同一 `eventKey` 的并发提交共享一次投递尝试。
- 对已处于 `accepted` 或 `opened` 状态的 `eventKey` 重放提交，直接返回 `201` 与当前状态，不会重复推送。

### 插件通知额度

POST 和 GET 成功响应、插件返回的 429 及投递失败响应包含 `rateLimit`。`scope` 固定为 `plugin`。**`remaining` 仅表示当前调用方在插件内可用的整条通知数量，不代表 Paseo 剩余额度。** 它取调用方和插件全局可用条数的较小值。Paseo 独立限流，因此即使该值大于零，也可能返回 `paseo_rate_limited`。

插件启动或重载时两个令牌桶均为满额。全局容量 10，每 6 秒恢复 1 条。每个 `callerId` 容量 3，每 12 秒恢复 1 条，同一调用方的所有密钥共享额度。每次实际调用 Paseo 前各扣 1 条，包括失败、Paseo 限流或去重的尝试。查询、复用已接受或已打开的事件、合并到同一进行中投递的请求均不额外扣减。插件本地拒绝的新事件不写入数据库或附件目录。

以下示例中，Paseo 拒绝了本次投递，调用方仍有 2 条插件额度。插件保留该事件的 `failed` 记录。响应不包含 `retryAfter` 字段或 `Retry-After` 响应头。

```json
{
  "error": "Request could not be completed",
  "code": "paseo_rate_limited",
  "rateLimit": {
    "scope": "plugin",
    "remaining": 2
  }
}
```

### `GET /v1/notifications/:id`

查询当前调用方提交的通知状态，返回 `200 OK` 与 `{ id, status, acceptedAt, openedAt, rateLimit }`。查询其他调用方的通知 ID 返回 `404`。

### 错误响应

为避免泄露文件系统路径、凭据或事件内容，错误响应统一返回通用提示及可选错误码 `code`：

```json
{
  "error": "Request could not be completed",
  "code": "forbidden_source"
}
```

| HTTP 状态码 | `code` | 含义 |
| --- | --- | --- |
| `400` | `invalid_notification` | 字段校验失败（JSON 格式错误或包含重复键时不返回 `code`）。 |
| `400` | `invalid_conversation_options` | 全局选项无效、`cwd` 目录不存在，或在 `clickBehavior: "details"` 下传入了 `conversation`。 |
| `400` | `invalid_attachment` | 不支持的 MIME 类型、解码后超过 4 MiB，或文件魔数与 `mime` 不匹配。 |
| `401` | *（无）* | 缺少、重复、无效、过期或已吊销凭据，或调用方已禁用（附 `WWW-Authenticate: Bearer`）。 |
| `403` | `forbidden_source` / `forbidden_severity` / `forbidden_attachment` / `forbidden_conversation` | 已认证调用方超出其 `policy` 授权范围。 |
| `404` | *（无）* | 路径不存在，或该通知 ID 不属于当前调用方。 |
| `405` | *（无）* | 已知路由使用了不支持的 HTTP 方法（附 `Allow` 响应头）。 |
| `413` | *（无）* | 请求体超过 12 MiB。 |
| `415` | *（无）* | `POST` 缺少、重复或使用了不支持的 `Content-Type` / `Content-Encoding`。 |
| `429` | `caller_rate_limited` / `global_rate_limited` / `paseo_rate_limited` | 调用方、插件全局或 Paseo 通知限流。 |
| `503` | `delivery_failed` | Paseo daemon 未能接受本次推送，可使用相同 `eventKey` 重试。 |

## 通过 SSH 远程上报

建议将凭据写入远端 `0600` 权限的 `curl` 配置文件（内容为 `header = "Authorization: Bearer pn_..."`），通过 `-K` 读取，避免在 SSH 命令字符串或进程参数中拼接 Token：

```bash
ssh dev-service 'curl -sS --unix-socket ~/.paseo/paseo-notify/submit.sock \
  -K ~/.paseo/paseo-notify/mac-backup.curl \
  -X POST http://localhost/v1/notifications \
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
