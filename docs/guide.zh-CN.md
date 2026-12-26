# 使用指南

[English](guide.md) | **简体中文**

本指南介绍 `paseo-notify`（`schemaVersion: 2`）的常见配置与运维流程。完整字段规范与错误码见[配置与 API 参考](api.zh-CN.md)，可直接复制且经单测校验的配置案例见 [`examples/`](../examples/README.zh-CN.md)。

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

默认情况下，所有调用方均不允许上传附件。如需让指定调用方附带 PNG、JPEG 或 PDF 文件（每条通知最多 2 个，单个 ≤ 4 MiB）：

1. 在 `$PASEO_HOME/paseo-notify/callers/<callerId>.json` 中配置 `policy.allowedAttachmentTypes`，仅列出该调用方实际需要的 MIME 类型（例如仅巡检报告可设为 `["application/pdf"]`）。
2. 执行 `paseo plugin reload paseo-notify` 重载插件。

### 预览与隐私边界

- PNG 和 JPEG 在独立工作线程中校验，每边最多 4096 像素，单个文件最多 4 MiB。损坏或尾部带附加数据的文件会被拒绝。存储和预览均使用原图，包含可能存在的 EXIF 定位信息。预览按可用宽度等比例显示。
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
- 首次启动时可选择将附件路径提供给 Agent，默认关闭。插件只在初始消息中附上文件在主机上的绝对路径和 MIME 类型，不附带文件内容。模型提供方可能在会话历史中保留路径。Agent 可通过有权限的工具按需读取文件，工作区隔离或附件过期可能导致无法读取。分享不会复制文件或延长保留期。文件丢失、被修改或权限撤销时，可取消勾选后重试。
- **跨设备复用**：在手机或桌面端打开同一条通知，点「打开关联对话」即可继续之前的会话。
- **回复语言随界面适配**：首次确认启动会话时，客户端会附带当前 Paseo 界面语言（覆盖 Paseo 官方 9 种语言及标准 BCP-47 标签），让 Agent 默认使用对应语言回复；若生效的提示词 另有明确要求，仍以服务端指引为准。
- 会话只使用一份提示词，优先顺序为已授权的请求 `prompt` → 调用方 `defaults.prompt` → 插件内置提示词。未开启 `policy.conversation.allowPrompt` 时，标准会话请求传入有效的 `prompt` 会返回 403。
- 提交时保存实际使用的提示词和会话目标。首次创建 Agent 前会重新校验调用方、策略、目录和提示词来源。关闭权限会阻止自定义提示词事件重试和首次启动。修改或删除默认提示词只会阻止使用该默认值的旧事件首次启动。已有会话仍可打开。

> [!WARNING]
> **提示词注入风险**。开启 `policy.conversation.allowPrompt` 后，该调用方的所有有效 Token 都能直接提供 Agent 指令。插件校验格式和长度，但不检测或过滤提示词注入。请求提示词和 `defaults.prompt` 都会完全替换内置安全指令。仅对可信调用方开启，切勿将日志、工单或 Webhook 中未经审核的文本拼入 `prompt`。

## 声明式 JSON 字段映射

提交非标准 JSON 载荷的调用方可在 `callers/<callerId>.json` 中配置 `mapping`，在进入标准校验与策略检查前提取 `title`、`body` 以及可选的 `eventKey`、`source`、`occurredAt`、`severity`、`sensitive`。

- 未映射的字段会被忽略。
- `clickBehavior`、`conversation`、`attachments` 与 `prompt` 永不从入站载荷映射。
- 经校验的通用示例见 [`examples/callers/generic-webhook.json`](../examples/callers/generic-webhook.json)，完整映射语法见[声明式字段映射](api.zh-CN.md#声明式字段映射mapping)。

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

## 从 v0.1.x 迁移

在 App 更新后，插件首次启动会识别 v0.1.1 无版本号的 `tokens` 配置，自动生成版本 2 的全局配置和各调用方文件。无需执行快速开始中的初始化命令。插件保留调用方 ID、保留天数和全局会话设置。数据库会自动迁移，保留历史事件、附件和已关联会话。

- 将脚本中的 Unix Socket 选项移除，改用 `http://127.0.0.1:6766/v1/notifications`。原 Bearer Token 继续有效。切换前旧脚本无法上报。
- 迁移后默认只允许与调用方 ID 同名的 `source`，也可省略该字段。附件保持启用。有全局默认会话时可使用该目标，其他项目、模型和模式需在调用方策略中显式授权。
- 生效配置仅保存哈希。私密备份 `config.v0.1.bak` 含旧明文 Token，请妥善保管，验证升级并完成密钥轮换后安全移除。
- 若新版权限或字段校验失败、调用方文件冲突或已有不同备份，插件会停止迁移。请保留原配置，检查冲突后重试。已写入且内容一致的调用方文件可直接复用。
