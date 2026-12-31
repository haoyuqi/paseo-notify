# 使用指南与 API 参考

[English](guide.md) | **简体中文**

[快速开始](../README.zh-CN.md#快速开始) · [配置示例](../examples/README.zh-CN.md)

[收件箱](#通知收件箱与静默投递) · [附件](#附件与-pdf-预览) · [Agent 会话](#agent-会话) · [配置](#配置参考) · [HTTP 接口](#http-接口) · [远程接入](#远程与跨机接入) · [密钥轮换](#密钥轮换与调用方生命周期) · [迁移](#从-v01x-迁移)

## 通知收件箱与静默投递

所有已被服务端接受的通知都可在 Paseo 客户端内通过侧边栏 **Paseo Notify** 入口（带实时未读角标，存在未读 `critical` 告警时标红）或桌面端全局命令面板（`打开 Paseo Notify`）随时浏览。

- **筛选与搜索**：支持按未读/全部、可见 `source` 来源、4 级严重度（`critical` / `error` / `warning` / `info`）以及标题与正文关键词子串组合筛选。
- **布局与导航**：宽屏下，在左侧选择通知，右侧即显示详情。窄屏下，点「返回列表」可回到之前的滚动位置。
- **自动已读**：收件箱默认显示「未读」。仅打开列表不会改变已读状态。详情加载成功后，未读圆点消失，通知仍保留在列表原位。切换标签、修改搜索词或筛选条件、切换主机后，列表会重新筛选。已读通知可在「全部」中找到。
- **离线恢复**：断网或重连期间，若点击系统推送未能打开详情，通知会保持未读。主机恢复连接后，Paseo 会自动重试加载详情。
- **敏感通知脱敏**：`sensitive: true` 的通知在系统推送中仍使用通用标题和摘要；在收件箱列表中始终保留标题并隐藏正文预览，点进详情页查看完整正文。
- **静默入箱（仅进收件箱）**：在请求体中传 `"silent": true`（或在 `callers/<callerId>.json` 中设 `defaults.silent: true`），通知会直接写入未读收件箱并更新角标，不发送系统推送。静默通知同样计入投递配额；静默发送 `critical` 级别需在策略中显式开启 `policy.allowSilentCritical: true`。
- **生命周期与保留期**：收件箱已读状态独立于 HTTP 投递生命周期（`status`、`acceptedAt`、`openedAt`）。阅读通知不会延长保留期（`retentionDays`，默认 30 天）。

### 通知正文中的 Markdown

直接在 `body` 中使用 Markdown，无需新增字段或修改调用方配置。详情页默认渲染新旧通知的正文。

```json
{
  "title": "构建完成",
  "body": "**测试通过**\n\n- 分支：`main`\n- 耗时：36 秒"
}
```

标题按原文显示。非敏感通知的收件箱预览和系统推送摘要会保留星号、反引号等标记。要在详情中保留日志的缩进并按原样显示符号，可用三反引号将日志包成代码块。

## 附件与 PDF 预览

默认禁止附件。标准调用方每条通知最多提交两个附件，单个解码后最多 4 MiB。按需将下列配置合并到全局 `config.json`。

```json
{
  "attachments": {
    "allowedCategories": {
      "image": ["png", "jpeg"],
      "pdf": ["pdf"],
      "text": ["txt", "log", "json", "csv", "tsv", "markdown"]
    }
  }
}
```

在调用方文件的 `policy` 中添加授权。此例继承全部已启用的图片格式，仅允许 LOG 和 JSON 文本，不允许 PDF。

```json
{
  "policy": {
    "allowedAttachmentCategories": { "image": true, "text": ["log", "json"] }
  }
}
```

执行 `paseo plugin reload paseo-notify` 重载插件。新版授权要求最后一个扩展名（不区分大小写）与 MIME 匹配同一获准子类型。未知或重复子类型、空数组、同一调用方混用新旧字段、授权超出全局范围均会导致配置加载失败。

**升级**沿用配置版本 2，不改写现有文件。未设置全局分类时，旧调用方保留原有 PNG、JPEG、PDF 权限及文件名规则。启用全局限制后旧调用方也受约束，请覆盖现有授权范围或先收窄旧授权。不同调用方可分步切换，历史附件无需重新上传。

| 大类 | 子类型 | 扩展名 | MIME |
| --- | --- | --- | --- |
| image | png | .png | `image/png` |
| image | jpeg | .jpg, .jpeg, .jpe, .jfif | `image/jpeg` |
| pdf | pdf | .pdf | `application/pdf` |
| text | txt | .txt | `text/plain` |
| text | log | .log | `text/plain` |
| text | json | .json | `application/json` |
| text | csv | .csv | `text/csv` |
| text | tsv | .tsv | `text/tab-separated-values` |
| text | markdown | .md, .markdown | `text/markdown` |

文本按需分页预览，支持选取复制。Markdown 和 HTML 均按纯文本展示。TXT、LOG 与 Markdown 没有可靠的内容签名，不能依靠这些标签隔离敏感内容。向 Agent 分享文件路径仍需单独确认。

### 预览与隐私边界

- PNG 和 JPEG 在独立工作线程中校验，每边最多 4096 像素，单个文件最多 4 MiB。损坏或尾部带附加数据的文件会被拒绝。存储和预览均使用原图，包含可能存在的 EXIF 定位信息。预览在可用宽度内等比例显示，高度最多为 560 个逻辑像素。
- **按类型校验**：包含未授权类型的请求会被拒绝（`403 forbidden_attachment`），失败事件重试时也会按最新策略重新校验。
- **PDF 入库前预检**：PDF 附件在写入磁盘和扣除投递配额前会先经过服务端安全检查，损坏、加密、超页/超大尺寸或包含脚本、动作、内嵌内容等高危特性的 PDF 会直接拒绝（`400 invalid_attachment`）。
- **按需多端预览**：通知详情页中的 PDF 附件默认折叠，打开通知不会触发额外渲染。点击后可在单页卡片内翻页查看，或进入全屏多页缩放阅读，桌面端、Web、iOS 与 Android 体验一致；原始 PDF 文件始终留在主机，不会下发给客户端。

## Agent 会话

通知默认打开**通知详情页**（`clickBehavior: "details"`）。如需让通知支持确认后启动 Agent 会话：

1. 在 `$PASEO_HOME/paseo-notify/config.json` 中配置默认 `conversation` 目标（以及可选的 `conversationOverrides` 项目与模型白名单）。参考 [`examples/config.conversation.json`](../examples/config.conversation.json)。
2. 在 `$PASEO_HOME/paseo-notify/callers/<callerId>.json` 中开启 `policy.conversation.enabled: true`（可选限制 `allowedProjects`、`allowedModels`、`allowedModeIds`），并按需配置 `defaults.clickBehavior`、`defaults.conversation` 与服务端排查指引 `defaults.prompt`。参考 [`examples/callers/backup-conversation.json`](../examples/callers/backup-conversation.json)。
3. 执行 `paseo plugin reload paseo-notify` 重载插件，并在默认配置或请求体中指定 `"clickBehavior": "conversation"`：

```json
{
  "eventKey": "backup-alert-2026-12-15",
  "title": "Backup volume at 94%",
  "body": "/srv/ops/backups has 3.1 GB free. Nightly pg_dump could not complete.",
  "severity": "critical",
  "sensitive": true,
  "clickBehavior": "conversation",
  "conversation": { "project": "backups" }
}
```

### 安全与复用机制

- **显式确认**：打开通知，在正文下方点「启动 Agent 对话」。阅读下方的提示后，点「确认并启动」才会将事件内容发送给所选模型提供方。点「取消」可继续查看详情，不会发送事件内容。
- 首次启动时可选择将附件路径提供给 Agent，默认关闭。插件只在初始消息中附上文件在主机上的绝对路径和 MIME 类型，不附带文件内容。模型提供方可能在会话历史中保留路径。Agent 可通过有权限的工具按需读取文件，工作区隔离或附件过期可能导致无法读取。分享不会复制文件或延长保留期。文件丢失、被修改或权限撤销时，客户端会提示你重试。重新打开确认框后，保持附件共享未勾选即可。
- **跨设备复用**：在手机或桌面端打开同一条通知，点「打开关联对话」即可继续之前的会话。
- **回复语言随界面适配**：首次确认启动会话时，客户端会附带当前 Paseo 界面语言（覆盖 Paseo 官方 9 种语言及标准 BCP-47 标签），让 Agent 默认使用对应语言回复；若生效的提示词另有明确要求，则按该提示词指定的语言回复。
- 会话只使用一份提示词，优先顺序为已授权的请求 `prompt` → 调用方 `defaults.prompt` → 插件内置提示词。未开启 `policy.conversation.allowPrompt` 时，标准会话请求传入有效的 `prompt` 会返回 403。
- 提交时保存实际使用的提示词和会话目标。首次创建 Agent 前会重新校验调用方、策略、目录和提示词来源。关闭权限会阻止自定义提示词事件重试和首次启动。修改或删除默认提示词只会阻止使用该默认值的旧事件首次启动。已有会话仍可打开。

> [!WARNING]
> **提示词注入风险**。开启 `policy.conversation.allowPrompt` 后，该调用方的所有有效 Token 都能直接提供 Agent 指令。插件校验格式和长度，但不检测或过滤提示词注入。请求提示词和 `defaults.prompt` 都会完全替换内置安全指令。仅对可信调用方开启，切勿将日志、工单或 Webhook 中未经审核的文本拼入 `prompt`。

## 配置参考

`schemaVersion: 2`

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
| `attachments.allowedCategories` | `object` | 否 | 按大类启用子类型。缺省时仅旧授权生效。 |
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
| `policy.allowedAttachmentCategories` | `object` | 无 | 各大类填 `true` 继承全局选择，或填非空子类型数组。省略的大类禁止上传。 |
| `policy.allowAttachments` | `boolean` | `false` | 兼容简写：未配置 `allowedAttachmentTypes` 且设为 `true` 时，仅允许最初的三种 MIME 类型（`image/png`、`image/jpeg`、`application/pdf`）。配置 `allowedAttachmentTypes` 后，不可将 `allowAttachments` 设为 `false`。 |
| `policy.allowedAttachmentTypes` | `string[]` | *（无）* | 非空、去重的允许附件 MIME 类型白名单（`"image/png"`、`"image/jpeg"`、`"application/pdf"`）。若未配置任何附件授权，则禁止上传任何附件（返回 `403 forbidden_attachment`）；若仅配置 `["application/pdf"]`，则仅允许上传 PDF 并自动启用 12 MiB 附件请求体上限。 |
| `policy.maxSeverity` | `string` | `"critical"` | 允许的最高严重级别（`info < warning < error < critical`）。 |
| `policy.allowSilentCritical` | `boolean` | `false` | 允许静默投递 `critical` 通知，否则返回 403。 |
| `policy.requireSensitive` | `boolean` | `false` | 强制所有上报与失败重试升级为 `sensitive: true`。建议第三方 Webhook 均设为 `true`。 |
| `policy.conversation` | `object` | `{ enabled: false }` | `{ enabled, allowPrompt?, allowedProjects?, allowedModels?, allowedModeIds? }`。 |
| `policy.conversation.allowPrompt` | `boolean` | `false` | 仅限可信调用方，需开启会话权限。`allowPrompt: true` 与 `mapping` 同时配置会导致校验失败。使用映射的 Webhook 可通过 `defaults.prompt` 指定提示词。先阅读 [Agent 会话](#agent-会话)中的注入风险。 |
| `defaults.source` | `string` | `callerId` | 默认 `source`，必须位于 `policy.allowedSources` 中。 |
| `defaults.severity` | `string` | `"info"` | 默认严重级别，不得超过 `policy.maxSeverity`。 |
| `defaults.silent` | `boolean` | `false` | 标准和映射事件的静默投递默认值。标准请求可显式覆盖。 |
| `defaults.sensitive` | `boolean` | `false` | 默认敏感标记（非强制策略；强制隐私请使用 `policy.requireSensitive: true`）。 |
| `defaults.clickBehavior` | `string` | `"details"` | 默认 `"details"` 或 `"conversation"`（设为 `"conversation"` 需开启 `policy.conversation.enabled`）。 |
| `defaults.conversation` | `object` | *（无）* | 默认会话目标 `{ project?, provider?, modeId?, thinkingOptionId? }`，在 `clickBehavior === "conversation"` 时合并（需开启 `policy.conversation.enabled` 且启动时校验策略）。 |
| `defaults.prompt` | `string` | *（无）* | 服务端可信排查指引（去除首尾空白后 1–4,096 个 UTF-16 码元，需开启 `policy.conversation.enabled`）。上报时做快照；若在首次创建 Agent 前被修改或移除，插件会拒绝创建会话。仅在请求未指定 `prompt` 时使用。 |
| `mapping` | `object` | *（无）* | 可选声明式 Webhook 字段映射规则（见下文）。 |

#### 生成 Token 与 `tokenHash`

将下方的 `backup01` 替换为调用方配置中对应的 `keys[].id`。密钥 ID 在所有调用方中必须唯一。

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
| `attachments` | `array` | 否 | 最多两个获准的 `{ name, mime, base64 }`，名称长 1–128 个字符，不能含正反斜杠或控制字符。格式见上表。 |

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

使用严格标准 Base64，不含空白或换行。文本必须是非空 UTF-8，禁止除制表符、回车和换行以外的控制字符。JSON 按严格模式解析，拒绝重复键、`__proto__` 和超过 32 层的嵌套。CSV/TSV 要求列数一致，支持双引号转义，最多 100,000 条记录、1,024 列，每个字段最多 65,536 个 UTF-16 代码单元（含引号）。图片和 PDF 校验魔数和实际内容。PDF 附件在落盘前还会执行安全预检，自动拒绝损坏、加密、超过 200 页、超大页面尺寸、Flate 解压炸弹以及包含高危脚本/动作/内嵌对象的 PDF（`/JavaScript`、`/JS`、`/OpenAction`、`/AA`、`/Launch`、`/GoToE`、`/GoToR`、`/RichMedia`、`/Movie`、`/Sound`、`/Rendition`、`/EmbeddedFile`、`/EmbeddedFiles`、`/SubmitForm`、`/ImportData`、`/ResetForm`、`/XFA`），均返回 `400 invalid_attachment`。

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
| `400` | `invalid_attachment` | 不支持的 MIME 类型、解码后超过 4 MiB、文件魔数不匹配，或图片、文本、PDF 内容校验失败。 |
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
| `503` | `delivery_failed` | 与 Paseo daemon 通信发生传输异常（无法断言未送达，下游可能已接受但确认丢失），或者图片或 PDF 暂时无法校验（发生在落盘与扣除配额前）。显式键调用方可沿用原 `eventKey` 重试；传输异常后省略 `eventKey` 重新提交可能产生重复推送。 |

## 远程与跨机接入

`paseo-notify` 提供明文 HTTP/1.1 服务，且拒绝绑定公网或通配地址（`0.0.0.0`、`::`）。

### 通过 SSH（默认本机回环）

保持默认 `listen.host: "127.0.0.1"`，通过 SSH 转发提交：

```bash
ssh user@your-host 'curl -sS -K ~/.paseo/paseo-notify/mac-backup.curl \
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

### 通过 Docker / Tailscale / 私网接口

在 `config.json` 中将 `listen.host` 设为具体的私网 IPv4（`127.0.0.0/8`、`10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16`、`100.64.0.0/10`）或私网 IPv6（`::1`、`fc00::/7`）字面量并重载插件。由于接口为明文 HTTP/1.1，在跨机场景下应优先通过 Tailscale、WireGuard、SSH 转发或本机 TLS 反向代理传输，避免在未加密局域网直接暴露 Bearer Token 和正文。

## 密钥轮换与调用方生命周期

每个调用方配置支持在 `keys[]` 中配置 `0`–`5` 个密钥，可附带 `expiresAt` 与 `revokedAt`（带时区偏移的 ISO 8601 时间字符串）。

### 无停机密钥轮换

1. 生成新 Token（`pn_<newKeyId>.<secret>`）并计算其 `sha256:` 哈希。
2. 将新密钥追加到 `callers/<callerId>.json` 的 `keys[]` 中（暂时保留旧密钥）。
3. 执行 `paseo plugin reload paseo-notify`。
4. 将上报脚本或服务切换为新 Token。
5. 为旧密钥设置 `"revokedAt"`（或从 `keys[]` 删除），再次重载插件。

### 停用与下线调用方

- 将 `callers/<callerId>.json` 中的 `"enabled"` 设为 `false` 并重载，会立即拒绝该调用方的所有 HTTP 认证请求，并禁止为其历史事件首次创建 Agent（已有会话仍可打开）。
- 文件名主干 `<callerId>` 是 SQLite 中持久的事件归属身份，切勿将已删除的 `<callerId>` 复用给其他服务。

## 从 v0.5.3 升级

**升级前请逐一检查配置了 `defaults.prompt` 的调用方。** v0.5.3 会把这些提示词追加在内置安全指令之后。现在，即使未开启 `allowPrompt`，配置的提示词也会完全替换内置指令。如需沿用内置指令，请移除默认提示词。若保留自定义指令，请明确要求 Agent 将事件内容和附件视为不可信数据，先做只读检查，变更系统或执行外部操作前必须获得授权。可参考[备份排查示例](../examples/callers/backup-conversation.json)。

这项变更也影响历史通知首次启动会话。修改或移除默认提示词后，保存了旧提示词的通知将无法首次启动会话。请使用新的事件键重新提交通知，以应用更新后的指令。已关联的会话仍可继续使用。

## 从 v0.1.x 迁移

在 App 更新后，插件首次启动会识别 v0.1.1 无版本号的 `tokens` 配置，自动生成版本 2 的全局配置和各调用方文件。无需执行快速开始中的初始化命令。插件保留调用方 ID、保留天数和全局会话设置。数据库会自动迁移，保留历史事件、附件和已关联会话。

- 将脚本中的 Unix Socket 选项移除，改用 `http://127.0.0.1:6766/v1/notifications`。原 Bearer Token 继续有效。切换前旧脚本无法上报。
- 迁移后默认只允许与调用方 ID 同名的 `source`，也可省略该字段。附件保持启用。有全局默认会话时可使用该目标，其他项目、模型和模式需在调用方策略中显式授权。
- 生效配置仅保存哈希。私密备份 `config.v0.1.bak` 含旧明文 Token，请妥善保管，验证升级并完成密钥轮换后安全移除。
- 若新版权限或字段校验失败、调用方文件冲突或已有不同备份，插件会停止迁移。请保留原配置，检查冲突后重试。已写入且内容一致的调用方文件可直接复用。

## 排查接入问题

- 无法连接时，先检查插件日志、监听地址和调用方密钥。至少有一个可用密钥时才会启动 HTTP 监听。
- 收到 401 时，检查 Token 中的密钥 ID 与调用方配置是否匹配，并确认密钥仍然有效。
- 请求已接受但没有系统推送时，先查看收件箱，并检查请求和调用方默认值中的 `silent`。
