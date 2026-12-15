# 配置与 API 参考

[English](api.md) | **简体中文**

本文档介绍 `paseo-notify`（`schemaVersion: 2`）的 `config.json` 与 `callers/<callerId>.json` 完整配置格式、调用方认证与权限策略、声明式字段映射、HTTP 接口、会话覆盖规则、附件校验与错误码。

## 配置目录结构（`schemaVersion: 2`）

```text
$PASEO_HOME/paseo-notify/        # 权限 0700，仅 daemon 用户可访问
├── config.json                  # 权限 0600 或 0400 — 全局监听地址、保留期、会话目标
├── callers/                     # 权限 0700 — 每个调用方一个 <callerId>.json（权限 0600 或 0400）
│   ├── backup-job.json
│   └── alertmanager.json
├── events.sqlite
└── attachments/                 # 权限 0700
```

- 所有目录必须归 daemon 用户所有、非符号链接、精确权限 `0700`。
- 所有配置文件（`config.json` 与 `callers/*.json`）使用 `O_NOFOLLOW` 打开并通过 `fstat` 校验：必须为普通文件、归 daemon 用户所有、精确权限 `0600` 或 `0400`、单文件 ≤ 64 KiB（最多 128 个调用方文件）。
- 未知字段、重复 JSON 键（含转义重复键）、`__proto__` 及不支持的 `schemaVersion` 都会导致启动失败，且错误信息不泄露凭据或敏感路径。
- **从 `schemaVersion: 1` 迁移**：已移除 `socketPath` 与 `config.json` 内联 `callers`。请将每个调用方拆分到 `callers/<callerId>.json` 并添加 `"schemaVersion": 2`，同时保持原 `<callerId>` 文件名不变（`callerId` 是持久的事件归属身份，切勿将已删除的 `callerId` 复用给其他服务）。

### 全局 `config.json`

| 字段 | 类型 | 必填 | 约束与说明 |
| --- | --- | --- | --- |
| `schemaVersion` | `2` | 是 | 必须为整数 `2`。拒绝 `schemaVersion: 1`、`socketPath` 与内联 `callers`。 |
| `listen` | `object` | 否 | `{ host?, port? }`，默认 `{ "host": "127.0.0.1", "port": 6766 }`。`port` 为 `1`–`65535`；`host` 必须为私网 IPv4（`127.0.0.0/8`、`10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16`、`100.64.0.0/10`）或私网 IPv6（`::1`、`fc00::/7`）字面量，禁止 `0.0.0.0`、`::`、主机名、链路本地、组播、IPv4 映射 IPv6、zone ID 与公网 IP。 |
| `retentionDays` | `number` | 否 | 整数 `1`–`365`（默认 `30`）。在启动和每小时扫描时按 `acceptedAt` 清理过期已接受事件与孤立附件。带显式 `eventKey` 的 `failed` 记录保留以供幂等重试；省略 `eventKey` 的一次性事件在明确限流拒绝时立即删除，传输异常（结果未知）的记录按 5 分钟年龄阈值保留并在启动/每小时扫描时清理（跳过正在投递的事件），省略 `eventKey` 重新提交可能产生重复通知。 |
| `conversation` | `object` | 否 | `clickBehavior: "conversation"` 的默认 Agent 目标：`{ cwd, provider, modeId?, thinkingOptionId? }`。 |
| `conversationOverrides` | `object` | 否 | 可选覆盖白名单：`projects`（别名 → 绝对目录）与 `models`（`<provider>/<model>` → `{ modeIds?, thinkingOptionIds? }`）。 |

### 调用方配置 `callers/<callerId>.json`

文件名主干 `<callerId>`（必须小写 `.json`、匹配 `^[a-zA-Z0-9._-]{1,128}$`、禁止大小写冲突和保留名）即不可变的调用方 ID。若 `callers/` 不存在或没有任何可用凭据（已启用且未吊销、未过期的密钥），插件不启动 HTTP 监听，但仍保留 Paseo 历史详情 RPC。

| 字段 | 类型 | 默认值 | 约束与说明 |
| --- | --- | --- | --- |
| `schemaVersion` | `2` | *（必填）* | 必须为整数 `2`。 |
| `enabled` | `boolean` | `true` | 为 `false` 时拒绝认证请求，并禁止为该调用方的历史事件首次创建 Agent（已有会话仍可复用）。 |
| `keys` | `KeyConfig[]` | *（必填）* | `0`–`5` 个密钥，用于无停机轮换：`{ id, tokenHash, expiresAt?, revokedAt? }`。`id` 与 `tokenHash` 在所有调用方文件中必须全局唯一。 |
| `policy.allowedSources` | `string[]` | `[callerId]` | 允许的 `source` 列表。未配置 `mapping.source` 时，必须包含 `defaults.source ?? callerId`。 |
| `policy.allowAttachments` | `boolean` | `false` | 仅设为 `true` 时允许标准模式提交附件。 |
| `policy.maxSeverity` | `string` | `"critical"` | 允许的最高严重级别（`info < warning < error < critical`）。 |
| `policy.requireSensitive` | `boolean` | `false` | 强制所有上报与失败重试升级为 `sensitive: true`。建议第三方 Webhook 均设为 `true`。 |
| `policy.conversation` | `object` | `{ enabled: false }` | `{ enabled, allowedProjects?, allowedModels?, allowedModeIds? }`。 |
| `defaults.source` | `string` | `callerId` | 默认 `source`，必须位于 `policy.allowedSources` 中。 |
| `defaults.severity` | `string` | `"info"` | 默认严重级别，不得超过 `policy.maxSeverity`。 |
| `defaults.sensitive` | `boolean` | `false` | 默认敏感标记（非强制策略；强制隐私请使用 `policy.requireSensitive: true`）。 |
| `defaults.tags` | `string[]` | `[]` | 默认标签，合并在事件标签前（去重后最多 16 个，单个 1–64 字符，无控制字符）。 |
| `defaults.clickBehavior` | `string` | `"details"` | 默认 `"details"` 或 `"conversation"`（设为 `"conversation"` 需开启 `policy.conversation.enabled`）。 |
| `defaults.conversation` | `object` | *（无）* | 默认会话目标 `{ project?, provider?, modeId?, thinkingOptionId? }`，在 `clickBehavior === "conversation"` 时合并（启动时校验策略）。 |
| `defaults.prompt` | `string` | *（无）* | 服务端可信排查指引（1–4,096 字符，需开启 `policy.conversation.enabled`）。上报时做快照；若在首次创建 Agent 前被修改或移除，创建会 fail-closed 拒绝。永不接受请求体传入。 |
| `mapping` | `object` | *（无）* | 可选声明式 Webhook 字段映射规则（见下文）。 |

#### 生成 Token 与 `tokenHash`

```bash
TOKEN="pn_backup01.$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')"
printf 'sha256:%s\n' "$(printf '%s' "$TOKEN" | sha256sum | awk '{print $1}')"
```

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
  - `tags` *（可选）*：`{ path }`（字符串或字符串数组）或 `{ path, format: "key-value", keys: string[] }`（必须显式指定 `keys` 白名单）。

#### 第三方 Webhook 示例

**Alertmanager（`callers/alertmanager.json`）**：
```json
{
  "schemaVersion": 2,
  "keys": [{ "id": "am0001", "tokenHash": "sha256:..." }],
  "policy": { "requireSensitive": true },
  "defaults": { "tags": ["alertmanager"] },
  "mapping": {
    "title": {
      "path": ["commonAnnotations.summary", "commonLabels.alertname", "alerts[0].annotations.summary"],
      "truncate": true
    },
    "body": {
      "path": ["commonAnnotations.description", "alerts[0].annotations.description", "status"],
      "truncate": true
    },
    "severity": {
      "path": "commonLabels.severity",
      "valueMap": { "critical": "critical", "warning": "warning", "info": "info" },
      "default": "warning"
    },
    "tags": [
      { "path": "commonLabels", "format": "key-value", "keys": ["job", "severity"] }
    ]
  }
}
```

**Uptime Kuma（`callers/uptime-kuma.json`）**：
```json
{
  "schemaVersion": 2,
  "keys": [{ "id": "kuma01", "tokenHash": "sha256:..." }],
  "policy": { "requireSensitive": true },
  "defaults": { "tags": ["uptime-kuma"] },
  "mapping": {
    "title": { "path": ["monitor.name", "msg"], "truncate": true },
    "body": { "path": ["msg", "heartbeat.msg"], "truncate": true },
    "severity": {
      "path": "heartbeat.status",
      "valueMap": { "0": "error", "1": "info", "2": "warning", "3": "info" },
      "default": "warning"
    }
  }
}
```

修改 `config.json` 或 `callers/*.json` 后，执行 `paseo plugin reload paseo-notify` 生效。

## HTTP 接口

所有接口均通过 HTTP/1.1 暴露在 `http://<listen.host>:<listen.port>`（默认 `http://127.0.0.1:6766`）：

- **认证**：单个 `Authorization: Bearer pn_<keyId>.<secret>` 请求头（拒绝重复头）。
- **精确路由**：`POST /v1/notifications` 与 `GET /v1/notifications/<uuid>`。拒绝查询参数、绝对 URL、`Expect: 100-continue`（`417`）、trailer、冲突的 `Content-Length`/`Transfer-Encoding` 以及带 body 的 `GET`。
- **`POST` 内容类型**：单个 `Content-Type: application/json`（可选 `charset=utf-8`）、至多一个 `Content-Encoding: identity`（否则 `415`），且须提供 `Content-Length` 或 `Transfer-Encoding: chunked`（否则 `411`）。
- **分级请求体上限**：无附件权限的标准调用方 **256 KiB**、映射调用方 **512 KiB**、允许附件的标准调用方 **12 MiB**。
- **入口防护**：全局最多 64 连接 / 单 IP 最多 16 连接、单 IP 认证失败限流 20 次/分钟（`429 ingress_rate_limited`）、并发读体全局 8 / 单调用方 2；响应统一带 `X-Content-Type-Options: nosniff`、`Cache-Control: no-store`，早期拒绝统一返回 `Connection: close`。

### `POST /v1/notifications`

提交新通知（极简标准 JSON 或第三方映射载荷）或重放已有 `eventKey`。

#### 标准请求体（未配置 `mapping` 的调用方）

| 字段 | 类型 | 必填 | 约束与默认值 |
| --- | --- | --- | --- |
| `title` | `string` | 是 | 去首尾空白后 1–160 字符。 |
| `body` | `string` | 是 | 去首尾空白后 1–32,768 字符。 |
| `eventKey` | `string` | 否 | 1–128 字符，无控制字符。调用方级幂等键；省略时由服务端自动生成一次性 UUID（重试不幂等）。 |
| `source` | `string` | 否 | 1–128 字符，默认取 `defaults.source ?? callerId`，须位于 `policy.allowedSources`。 |
| `severity` | `string` | 否 | `info` / `warning` / `error` / `critical`，默认 `defaults.severity ?? "info"`，受 `policy.maxSeverity` 限制。 |
| `occurredAt` | `string` | 否 | 带时区偏移的 ISO 8601 时间字符串，默认服务端接收时间。 |
| `sensitive` | `boolean` | 否 | 默认 `defaults.sensitive ?? false`；启用 `policy.requireSensitive: true` 时强制升级为 `true`。 |
| `tags` | `string[]` | 否 | 合并在 `defaults.tags` 之后去重，总计最多 16 个，单个 1–64 字符。 |
| `clickBehavior` | `string` | 否 | `details` 或 `conversation`，默认 `defaults.clickBehavior ?? "details"`。 |
| `conversation` | `object` | 否 | 仅当生效 `clickBehavior` 为 `conversation` 时可用，与 `defaults.conversation` 合并（切换 `provider` 时丢弃默认 provider 的 `modeId`/`thinkingOptionId`）。 |
| `attachments` | `array` | 否 | 需 `policy.allowAttachments: true`，最多 2 个 `{ name, mime, base64 }`（PNG/JPEG/PDF，解码后 ≤ 4 MiB）。 |

### 插件投递配额

投递配额（`rateLimit: { scope: "plugin", remaining }`）独立于 HTTP 入口限流。插件全局桶容量 10（每 6 秒补 1），单调用方桶容量 3（每 12 秒补 1）。成功响应和投递 `429`/`503` 会返回剩余配额，预认证 `ingress_rate_limited` 不返回配额。

### `GET /v1/notifications/<uuid>`

查询当前调用方拥有的通知状态，返回 `200 OK` 与 `{ id, status, acceptedAt, openedAt, rateLimit }`。非本人事件或非 UUID 路径返回 `404`。

### 错误码

| HTTP 状态码 | `code` | 含义 |
| --- | --- | --- |
| `400` | `invalid_notification` | 标准事件校验失败（JSON 语法错误、重复键或非法查询参数时省略 `code`）。 |
| `400` | `invalid_mapping_input` | 第三方 Webhook 载荷无法满足调用方 `mapping` 规则。 |
| `400` | `invalid_conversation_options` | 未授权的全局会话选项、目录不存在，或在 `details` 模式下传入 `conversation`。 |
| `400` | `invalid_attachment` | 不支持的 MIME、解码超过 4 MiB 或文件魔数不匹配。 |
| `401` | *（省略）* | 凭据缺失、重复、无效、过期、已吊销或调用方已禁用（含 `WWW-Authenticate: Bearer`）。 |
| `403` | `forbidden_source` / `forbidden_severity` / `forbidden_attachment` / `forbidden_conversation` | 已认证调用方超出其 `policy` 权限。 |
| `404` | *（省略）* | 未知路由或通知 ID 不存在/不属于当前调用方。 |
| `405` | *（省略）* | 不支持的 HTTP 方法（含 `Allow` 头）。 |
| `411` | `length_required` | `POST` 同时缺少 `Content-Length` 与 `Transfer-Encoding: chunked`。 |
| `413` | `payload_too_large` | 请求体超过调用方分级上限（256 KiB / 512 KiB / 12 MiB）。 |
| `415` | `unsupported_media_type` | `POST` 缺少、重复或不支持的 `Content-Type` / `Content-Encoding`。 |
| `417` | *（省略）* | 不支持 `Expect` 头（如 `100-continue`）。 |
| `429` | `ingress_rate_limited` | 触发预认证 IP 失败限流或并发读体上限。 |
| `429` | `caller_rate_limited` / `global_rate_limited` / `paseo_rate_limited` | 触发调用方、插件全局或 Paseo 投递限流。 |
| `503` | `storage_capacity_reached` | 未接受（`failed`）积压达到上限（显式键事件：单调用方 200 / 全局 1,000；结果未知的一次性事件：在先回收过期一次性记录后，单调用方 50 / 全局 200）。已有显式键失败事件仍可显式重试。 |
| `503` | `delivery_failed` | 与 Paseo daemon 通信发生传输异常（无法断言未送达，下游可能已接受但确认丢失）。显式键调用方可沿用原 `eventKey` 重试；省略 `eventKey` 重新提交可能产生重复推送。 |

## 远程与跨机接入

- **通过 SSH（默认本机回环）**：

  ```bash
  ssh dev-service 'curl -sS -K ~/.paseo/paseo-notify/mac-backup.curl \
    -X POST http://127.0.0.1:6766/v1/notifications \
    -H "Content-Type: application/json" \
    -d @-' <<'EOF'
  {
    "eventKey": "mac-sync-2026-12-15",
    "title": "Local archive finished",
    "body": "Uploaded 420 MB in 18s."
  }
  EOF
  ```

- **Docker / Tailscale / 内网跨机**：将 `listen.host` 配置为具体私网接口 IP（如 Tailscale `100.x.y.z` 或 Docker 网桥 IP），并建议为第三方 Webhook 启用 `policy.requireSensitive: true`。普通未加密局域网上的明文 HTTP 可能暴露 Bearer Token 与正文，优先使用 Tailscale、WireGuard、SSH 转发或本机 TLS 反向代理。
