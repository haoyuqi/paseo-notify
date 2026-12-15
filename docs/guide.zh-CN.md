# 使用指南

[English](guide.md) | **简体中文**

本指南介绍 `paseo-notify`（`schemaVersion: 2`）的常见配置与运维流程。完整字段规范与错误码见[配置与 API 参考](api.zh-CN.md)，可直接复制且经单测校验的配置案例见 [`examples/`](../examples/README.zh-CN.md)。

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

- **显式确认**：点开通知会先弹出确认提示；取消后仍可查看通知详情，且不会把事件数据发送给模型提供方。
- **跨设备复用**：确认创建后，后续在手机或桌面再次点开该通知，都会直接回到同一条 Agent 会话。
- **提示词隔离与失败关闭校验**：`defaults.prompt` 仅来自服务端配置（永不接受请求体传入），并与 JSON 封装的 `Untrusted event data:` 分离。解析后的会话目标与 `defaults.prompt` 在提交时做快照；首次创建 Agent 前，服务端会再次校验调用方 `enabled` 状态、策略、规范化目录（`realpathSync`）以及 `defaults.prompt` 未被修改或移除。已关联的会话仍可继续打开。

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

## 从 `schemaVersion: 1`（v0.1.x）迁移

`schemaVersion: 2` 移除了 Unix socket 与 `config.json` 内联 `callers`，改为私网 HTTP 入口与按调用方拆分文件：

1. 更新 `$PASEO_HOME/paseo-notify/config.json`（权限 `0600` 或 `0400`）：
   - 将 `"schemaVersion"` 设为 `2`。
   - 移除 `socketPath` 与内联 `callers`。
   - 按需配置 `"listen": { "host": "127.0.0.1", "port": 6766 }`（省略即使用该默认值）。
2. 创建权限为 `0700` 的 `$PASEO_HOME/paseo-notify/callers/` 目录，将每个调用方拆分到 `callers/<callerId>.json`（权限 `0600` 或 `0400`）并添加 `"schemaVersion": 2`，保持原 `<callerId>` 文件名不变以保留历史事件归属。
3. 将旧版明文 Token 替换为结构化 Token（`pn_<keyId>.<secret>`），并在 `keys[]` 中仅保存其 `sha256:` 哈希。
4. 将上报命令从 `curl --unix-socket ...` 改为 `http://127.0.0.1:6766/v1/notifications`（或自定义的私网监听地址）。
5. 执行 `paseo plugin reload paseo-notify`。现有 `events.sqlite` 会在启动时以事务方式自动迁移，保留原有时间戳、附件与会话关联。
