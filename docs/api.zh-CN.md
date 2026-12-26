# 配置与 API 参考

[English](api.md) | **简体中文**

本文档介绍 `paseo-notify`（`schemaVersion: 2`）的 `config.json` 与 `callers/<callerId>.json` 完整配置格式、调用方认证与权限策略、声明式字段映射、HTTP 接口、会话覆盖规则、附件校验与错误码。

常见场景与运维流程（Agent 会话、SSH/私网接入、密钥轮换、v0.1.x 迁移）见[使用指南](guide.zh-CN.md)；经测试校验的配置模板见 [`examples/`](../examples/README.zh-CN.md)。

## 配置目录结构（`schemaVersion: 2`）

```text
$PASEO_HOME/paseo-notify/        # 权限 0700，仅 daemon 用户可访问
├── config.json                  # 权限 0600 或 0400 — 全局监听地址、保留期、会话目标
├── callers/                     # 权限 0700 — 每个调用方一个 <callerId>.json（权限 0600 或 0400）
│   ├── backup-job.json
│   └── generic-webhook.json
├── events.sqlite
└── attachments/                 # 权限 0700
```

- 所有目录必须归 daemon 用户所有、非符号链接、精确权限 `0700`。
- 所有配置文件（`config.json` 与 `callers/*.json`）使用 `O_NOFOLLOW` 打开并通过 `fstat` 校验：必须为普通文件、归 daemon 用户所有、精确权限 `0600` 或 `0400`、单文件 ≤ 64 KiB（最多 128 个调用方文件）。
- 未知字段、重复 JSON 键（含转义重复键）、`__proto__` 及不支持的 `schemaVersion` 都会导致启动失败，且错误信息不泄露凭据或敏感路径。
- v0.1.1 无版本号的 `tokens` 配置在启动时自动迁移。请勿复用已删除的调用方 ID。

### 全局 `config.json`

| 字段 | 类型 | 必填 | 约束与说明 |
| --- | --- | --- | --- |
| `schemaVersion` | `2` | 是 | 必须为整数 `2`。拒绝 `schemaVersion: 1`、`socketPath` 与内联 `callers`。 |
| `listen` | `object` | 否 | `{ host?, port? }`，默认 `{ "host": "127.0.0.1", "port": 6766 }`。`port` 为 `1`–`65535`；`host` 必须为私网 IPv4（`127.0.0.0/8`、`10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16`、`100.64.0.0/10`）或私网 IPv6（`::1`、`fc00::/7`）字面量，禁止 `0.0.0.0`、`::`、主机名、链路本地、组播、IPv4 映射 IPv6、zone ID 与公网 IP。 |
| `retentionDays` | `number` | 否 | 整数 `1`–`365`（默认 `30`）。在启动和每小时扫描时按 `acceptedAt` 清理过期已接受事件、按 `openedAt` 清理无 `acceptedAt` 的已打开一次性事件，并清理孤立附件。带显式 `eventKey` 的 `failed` 记录保留以供幂等重试；省略 `eventKey` 的一次性事件在明确限流拒绝时立即删除，传输异常（结果未知）的记录按 5 分钟年龄阈值保留并在启动/每小时扫描时清理（跳过正在投递的事件），省略 `eventKey` 重新提交可能产生重复通知。 |
| `conversation` | `object` | 否 | `clickBehavior: "conversation"` 的默认 Agent 目标：`{ cwd, provider, modeId?, thinkingOptionId? }`。 |
| `conversationOverrides` | `object` | 否 | 可选覆盖白名单：`projects`（别名 → 绝对目录）与 `models`（`<provider>/<model>` → `{ modeIds?, thinkingOptionIds? }`）。 |

完整示例见 [`examples/config.conversation.json`](../examples/config.conversation.json)。

### 调用方配置 `callers/<callerId>.json`

文件名主干 `<callerId>`（必须小写 `.json`、匹配 `^[a-zA-Z0-9._-]{1,128}$`、禁止大小写冲突和保留名）即不可变的调用方 ID。若 `callers/` 不存在或没有任何可用凭据（已启用且未吊销、未过期的密钥），插件不启动 HTTP 监听，但仍保留 Paseo 历史详情 RPC。

| 字段 | 类型 | 默认值 | 约束与说明 |
| --- | --- | --- | --- |
| `schemaVersion` | `2` | *（必填）* | 必须为整数 `2`。 |
| `enabled` | `boolean` | `true` | 为 `false` 时拒绝认证请求，并禁止为该调用方的历史事件首次创建 Agent（已有会话仍可复用）。 |
| `keys` | `KeyConfig[]` | *（必填）* | `0`–`5` 个密钥，用于无停机轮换：`{ id, tokenHash, legacy?, expiresAt?, revokedAt? }`。`id`（`^[A-Za-z0-9_-]{4,32}$`）与 `tokenHash`（`^sha256:[0-9a-f]{64}$`）在所有调用方文件中必须全局唯一。 |
| `policy.allowedSources` | `string[]` | `[callerId]` | 非空、去重的允许 `source` 列表。未配置 `mapping.source` 时，必须包含 `defaults.source ?? callerId`。 |
| `policy.allowAttachments` | `boolean` | `false` | 兼容简写：未配置 `allowedAttachmentTypes` 且设为 `true` 时，允许全部受支持的附件 MIME 类型（`image/png`、`image/jpeg`、`application/pdf`）。不可与 `allowedAttachmentTypes` 同时设为 `false`。 |
| `policy.allowedAttachmentTypes` | `string[]` | *（无）* | 非空、去重的允许附件 MIME 类型白名单（`"image/png"`、`"image/jpeg"`、`"application/pdf"`）。若同时省略 `allowedAttachmentTypes` 与 `allowAttachments`，则禁止上传任何附件（返回 `403 forbidden_attachment`）；若仅配置 `["application/pdf"]`，则仅允许上传 PDF 并自动启用 12 MiB 附件请求体上限。 |
| `policy.maxSeverity` | `string` | `"critical"` | 允许的最高严重级别（`info < warning < error < critical`）。 |
| `policy.allowSilentCritical` | `boolean` | `false` | 允许静默投递 `critical` 通知，否则返回 403。 |
| `policy.requireSensitive` | `boolean` | `false` | 强制所有上报与失败重试升级为 `sensitive: true`。建议第三方 Webhook 均设为 `true`。 |
| `policy.conversation` | `object` | `{ enabled: false }` | `{ enabled, allowPrompt?, allowedProjects?, allowedModels?, allowedModeIds? }`。 |
| `policy.conversation.allowPrompt` | `boolean` | `false` | 允许可信调用方覆盖默认提示词，需开启会话权限。 |
| `defaults.source` | `string` | `callerId` | 默认 `source`，必须位于 `policy.allowedSources` 中。 |
| `defaults.severity` | `string` | `"info"` | 默认严重级别，不得超过 `policy.maxSeverity`。 |
| `defaults.silent` | `boolean` | `false` | 标准和映射事件的静默投递默认值。标准请求可显式覆盖。 |
| `defaults.sensitive` | `boolean` | `false` | 默认敏感标记（非强制策略；强制隐私请使用 `policy.requireSensitive: true`）。 |
| `defaults.clickBehavior` | `string` | `"details"` | 默认 `"details"` 或 `"conversation"`（设为 `"conversation"` 需开启 `policy.conversation.enabled`）。 |
| `defaults.conversation` | `object` | *（无）* | 默认会话目标 `{ project?, provider?, modeId?, thinkingOptionId? }`，在 `clickBehavior === "conversation"` 时合并（需开启 `policy.conversation.enabled` 且启动时校验策略）。 |
| `defaults.prompt` | `string` | *（无）* | 服务端可信排查指引（1–4,096 字符，需开启 `policy.conversation.enabled`）。上报时做快照；若在首次创建 Agent 前被修改或移除，创建会 fail-closed 拒绝。仅在请求未指定 `prompt` 时使用。 |
| `mapping` | `object` | *（无）* | 可选声明式 Webhook 字段映射规则（见下文）。 |

会话只使用一份提示词，优先顺序为已授权的请求 `prompt` → 调用方 `defaults.prompt` → 插件内置提示词。未开启 `policy.conversation.allowPrompt` 时，标准会话请求传入有效的 `prompt` 会返回 403。

> [!WARNING]
> **提示词注入风险**。开启 `policy.conversation.allowPrompt` 后，该调用方的所有有效 Token 都能直接提供 Agent 指令。插件校验格式和长度，但不检测或过滤提示词注入。请求提示词和 `defaults.prompt` 都会完全替换内置安全指令。仅对可信调用方开启，切勿将日志、工单或 Webhook 中未经审核的文本拼入 `prompt`。

#### 生成 Token 与 `tokenHash`

```bash
TOKEN="pn_backup01.$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')"
printf 'sha256:%s\n' "$(printf '%s' "$TOKEN" | sha256sum | awk '{print $1}')"
# macOS 下请将 `sha256sum` 替换为 `shasum -a 256`。
```

经校验的调用方配置示例见 [`examples/callers/backup-job.json`](../examples/callers/backup-job.json) 与 [`examples/callers/backup-conversation.json`](../examples/callers/backup-conversation.json)。

### 声明式字段映射（`mapping`）

在 `callers/<callerId>.json` 中配置 `mapping` 后，入站 JSON 对象会先经编译后的安全映射器转换为标准事件，再进入同一套校验与授权流水线。未映射的第三方字段会被忽略。

- **路径语法**：点分字段（`[A-Za-z0-9_-]{1,64}`）+ 可选数组下标 `[0..99]`（最多 10 步、最长 256 字符；禁止 `__proto__`、`prototype`、`constructor`）。
- **支持映射的字段**（仅限事件数据，不映射 `clickBehavior`、`conversation`、`attachments`、`prompt`）：
  - `title`、`body` *（必填）*：`{ path: string | string[], truncate?: boolean }` 或 `{ template: string, truncate?: boolean }`（单次 `{{path}}` 替换，支持显式 `truncate: true` 安全截断）。
  - `eventKey` *（可选）*：`{ path }` 或 `{ template }`（不截断；一旦配置，提取失败返回 `400`）。
  - `source` *（可选）*：`{ path, valueMap?, default? }`。
  - `occurredAt` *（可选）*：`{ path }`（需为带时区偏移的 ISO 8601 时间字符串）。
  - `severity` *（可选）*：`{ path, valueMap?, default? }`。
  - `sensitive` *（可选）*：`{ path, valueMap?, default? }`。

经校验的通用映射配置示例见 [`examples/callers/generic-webhook.json`](../examples/callers/generic-webhook.json)。

修改 `config.json` 或 `callers/*.json` 后，执行 `paseo plugin reload paseo-notify` 生效。

## HTTP 接口

所有接口均通过 HTTP/1.1 暴露在 `http://<listen.host>:<listen.port>`（默认 `http://127.0.0.1:6766`）：

- **认证**：单个 `Authorization: Bearer pn_<keyId>.<secret>` 请求头（拒绝重复头）。 迁移生成的 `legacy: true` 密钥接受原 Bearer Token。新密钥请省略该标记。
- **精确路由**：`POST /v1/notifications` 与 `GET /v1/notifications/<uuid>`。拒绝查询参数、绝对 URL、`Expect: 100-continue`（`417`）、trailer、冲突的 `Content-Length`/`Transfer-Encoding` 以及带 body 的 `GET`。
- **`POST` 内容类型**：单个 `Content-Type: application/json`（可选 `charset=utf-8`）、至多一个 `Content-Encoding: identity`（否则 `415`），且须提供 `Content-Length` 或 `Transfer-Encoding: chunked`（否则 `411`）。
- **分级请求体上限**：无附件权限的标准调用方 **256 KiB**、映射调用方 **512 KiB**、允许附件的标准调用方 **12 MiB**。
- **入口防护**：全局最多 64 连接 / 单 IP 最多 16 连接、单 IP 认证失败限流 20 次/分钟（`429 ingress_rate_limited`）、并发读体全局 8 / 单调用方 2；响应统一带 `X-Content-Type-Options: nosniff`、`Cache-Control: no-store`，早期拒绝统一返回 `Connection: close`。

### `POST /v1/notifications`

提交新通知（极简标准 JSON 或第三方映射载荷）或重放已有 `eventKey`。

#### 标准请求体（未配置 `mapping` 的调用方）

拒绝未知字段与重复 JSON 键。

| 字段 | 类型 | 必填 | 约束与默认值 |
| --- | --- | --- | --- |
| `title` | `string` | 是 | 去首尾空白后 1–160 字符。 |
| `body` | `string` | 是 | 去首尾空白后 1–32,768 字符。 详情页默认使用 Paseo 渲染 Markdown，无需配置。标题、列表预览和推送摘要不会主动去除 Markdown 标记，敏感通知仍隐藏摘要内容。 |
| `eventKey` | `string` | 否 | 去首尾空白后 1–128 字符，无控制字符。调用方级幂等键；省略时由服务端自动生成一次性 UUID（重试不幂等）。 |
| `source` | `string` | 否 | 去首尾空白后 1–128 字符，无控制字符。默认取 `defaults.source ?? callerId`，须位于 `policy.allowedSources`。 |
| `severity` | `string` | 否 | `info` / `warning` / `error` / `critical`，默认 `defaults.severity ?? "info"`，受 `policy.maxSeverity` 限制。 |
| `occurredAt` | `string` | 否 | 带时区偏移的 ISO 8601 时间字符串，默认服务端接收时间。 |
| `silent` | `boolean` | 否 | 仅投递到收件箱，返回 `accepted` 并计为未读，不发送系统推送。照常计入配额和保留期限。重试沿用首次保存的投递模式。 |
| `sensitive` | `boolean` | 否 | 默认 `defaults.sensitive ?? false`；启用 `policy.requireSensitive: true` 时强制升级为 `true`。 |
| `clickBehavior` | `string` | 否 | `details` 或 `conversation`，默认 `defaults.clickBehavior ?? "details"`。 |
| `prompt` | `string` | 否 | 仅限会话，去除首尾空白后 1–4096 个 UTF-16 码元。完全替换 `defaults.prompt`，未开启 `allowPrompt` 返回 403。 |
| `conversation` | `object` | 否 | 仅当生效 `clickBehavior` 为 `conversation` 时可用。可选键：`project`、`provider`、`modeId`、`thinkingOptionId`（与 `defaults.conversation` 合并；切换 `provider` 时丢弃默认 provider 的 `modeId`/`thinkingOptionId`）。 |
| `attachments` | `array` | 否 | 需 `policy.allowedAttachmentTypes` 包含对应 MIME 类型（或兼容配置 `policy.allowAttachments: true`），最多 2 个 `{ name, mime, base64 }`（`name` 为 1–128 字符，不能含 `/`、`\` 或控制字符；`mime` 支持 PNG/JPEG/PDF，解码后 ≤ 4 MiB）。 |

PNG 和 JPEG 在独立工作线程中校验，每边最多 4096 像素，单个文件最多 4 MiB。损坏或尾部带附加数据的文件会被拒绝。存储和预览均使用原图，包含可能存在的 EXIF 定位信息。图片校验失败返回 `400 invalid_attachment`，队列已满返回 `503 delivery_failed`。

#### 响应（`201 Created`）

```json
{
  "id": "b7f8c3a0-4e1d-4d8c-9f2a-1c3e5a7b9d0f",
  "status": "accepted",
  "acceptedAt": "2026-12-15T01:30:00.123Z",
  "openedAt": null,
  "rateLimit": { "scope": "plugin", "remaining": 2 }
}
```

### 附件编码

配置了 `policy.allowedAttachmentTypes`（或兼容配置 `policy.allowAttachments: true`）的标准调用方可在 `attachments` 中附带最多 2 个策略允许类型的文件，单个解码后 ≤ 4 MiB，须使用严格标准 Base64（`[A-Za-z0-9+/]+={0,2}`，不含空白或换行）且文件魔数与 `image/png`、`image/jpeg` 或 `application/pdf` 一致。PDF 附件在落盘前还会执行安全预检，自动拒绝损坏、加密、超过 200 页、超大页面尺寸、Flate 解压炸弹以及包含高危脚本/动作/内嵌对象的 PDF（`/JavaScript`、`/JS`、`/OpenAction`、`/AA`、`/Launch`、`/GoToE`、`/GoToR`、`/RichMedia`、`/Movie`、`/Sound`、`/Rendition`、`/EmbeddedFile`、`/EmbeddedFiles`、`/SubmitForm`、`/ImportData`、`/ResetForm`、`/XFA`），均返回 `400 invalid_attachment`：

```bash
B64="$(base64 -w 0 report.png)" # macOS：base64 -i report.png | tr -d '\n'
```

### 幂等与重试语义

- **显式 `eventKey`**：同一调用方在事件处于 `failed` 状态时沿用原 `eventKey` 重试，会重新校验当前调用方策略并重投**原始已存事件**（若已开启 `policy.requireSensitive: true` 会单调升级为敏感推送）。事件已处于 `accepted` 或 `opened` 时再次提交直接返回原状态，不会重复发送。
- **省略 `eventKey`（一次性）**：服务端每次生成新 UUID。收到 `503 delivery_failed` 后若不带 `eventKey` 重试，可能产生重复通知。
- **无后台队列**：`paseo-notify` 不排队、不自动重试；调用方在收到 `429` / `503` 时应自行退避重试。

### 插件投递配额

投递配额（`rateLimit: { scope: "plugin", remaining }`）独立于 HTTP 入口限流。插件全局桶容量 10（每 6 秒补 1），单调用方桶容量 3（每 12 秒补 1）。成功响应以及除 `ingress_rate_limited` 外的 `429`/`503` 响应均会返回剩余配额。

### `GET /v1/notifications/<uuid>`

查询当前调用方拥有的通知状态，返回 `200 OK` 与 `{ id, status, acceptedAt, openedAt, rateLimit }`。非本人事件或非 UUID 路径返回 `404`。

### 错误码

| HTTP 状态码 | `code` | 含义 |
| --- | --- | --- |
| `400` | `invalid_notification` | 标准事件校验失败（JSON 语法错误、重复键或非法查询参数时省略 `code`）。 |
| `400` | `invalid_mapping_input` | 第三方 Webhook 载荷无法满足调用方 `mapping` 规则。 |
| `400` | `invalid_conversation_options` | 未授权的全局会话选项、目录不存在，或在 `details` 模式下传入 `conversation` 或 `prompt`。 |
| `400` | `invalid_attachment` | 不支持的 MIME、解码超过 4 MiB 或文件魔数不匹配。 |
| `401` | *（省略）* | 凭据缺失、重复、无效、过期、已吊销或调用方已禁用（含 `WWW-Authenticate: Bearer`）。 |
| `403` | `forbidden_source` / `forbidden_severity` / `forbidden_silent_critical` / `forbidden_attachment` / `forbidden_conversation` | 已认证调用方超出其 `policy` 权限。 |
| `404` | *（省略）* | 未知路由或通知 ID 不存在/不属于当前调用方。 |
| `405` | *（省略）* | 不支持的 HTTP 方法（含 `Allow` 头）。 |
| `411` | `length_required` | `POST` 同时缺少 `Content-Length` 与 `Transfer-Encoding: chunked`。 |
| `413` | `payload_too_large` | 请求体超过调用方分级上限（256 KiB / 512 KiB / 12 MiB）。 |
| `415` | `unsupported_media_type` | `POST` 缺少、重复或不支持的 `Content-Type` / `Content-Encoding`。 |
| `417` | *（省略）* | 不支持 `Expect` 头（如 `100-continue`）。 |
| `429` | `ingress_rate_limited` | 触发预认证 IP 失败限流或并发读体上限。 |
| `429` | `caller_rate_limited` / `global_rate_limited` / `paseo_rate_limited` | 触发调用方、插件全局或 Paseo 投递限流。 |
| `503` | `storage_capacity_reached` | 未接受（`failed`）积压达到上限（显式键事件：单调用方 200 / 全局 1,000；结果未知的一次性事件：在先回收过期一次性记录后，单调用方 50 / 全局 200）。已有显式键失败事件仍可显式重试。 |
| `503` | `delivery_failed` | 与 Paseo daemon 通信发生传输异常（无法断言未送达，下游可能已接受但确认丢失），或 PDF 校验队列暂时繁忙（`PDF validation temporarily unavailable`，发生在落盘与扣除配额前）。显式键调用方可沿用原 `eventKey` 重试；传输异常后省略 `eventKey` 重新提交可能产生重复推送。 |

SSH、Docker 与私网跨机接入方式见[远程与跨机接入](guide.zh-CN.md#远程与跨机接入)。
