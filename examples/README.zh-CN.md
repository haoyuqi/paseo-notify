# 配置案例

[English](README.md) | **简体中文**

本目录提供经过自动化测试校验的 `paseo-notify`（`schemaVersion: 2`）配置案例，所有 JSON 文件均在单测中通过 `loadConfig` 验证。

## 现有案例

| 文件 | 用途 |
| --- | --- |
| [`config.conversation.json`](config.conversation.json) | 完整全局 `config.json`，包含 `listen`、`retentionDays`、默认 `conversation` 与 `conversationOverrides` 白名单。 |
| [`callers/backup-job.json`](callers/backup-job.json) | 极简自研脚本调用方，仅配置默认 `severity: "error"`。 |
| [`callers/backup-conversation.json`](callers/backup-conversation.json) | 启用确认式 Agent 会话、按类型附件白名单（`allowedAttachmentTypes`）、`requireSensitive` 与服务端排查指引 `defaults.prompt` 的调用方配置。 |
| [`callers/generic-webhook.json`](callers/generic-webhook.json) | 通用声明式 JSON `mapping` 调用方（合成载荷），演示 `path` 回退、`truncate`、`eventKey`、`occurredAt` 与 `severity` `valueMap`。 |

## 使用方法

1. 将目标文件复制到 `$PASEO_HOME/paseo-notify/`（或 `$PASEO_HOME/paseo-notify/callers/<callerId>.json`），并设置权限为 `0600`。
2. 将占位符 `tokenHash` 替换为新生成的 Token 哈希：

   ```bash
   TOKEN="pn_backup01.$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')"
   # macOS 下请将 `sha256sum` 替换为 `shasum -a 256`：
   printf 'sha256:%s\n' "$(printf '%s' "$TOKEN" | sha256sum | awk '{print $1}')"
   ```

   如使用会话配置，请将 `cwd` / `projects` 修改为本机实际存在的绝对目录。
3. 重载插件使其生效：

   ```bash
   paseo plugin reload paseo-notify
   ```

> 后续每完成一个第三方工具的端到端接入验证，都会将对应配置补充到 `examples/callers/` 并在本页登记。
