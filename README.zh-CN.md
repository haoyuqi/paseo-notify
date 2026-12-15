# paseo-notify

[English](README.md) | **简体中文**

把 [Paseo](https://paseo.sh) 变成你自己的服务器通知中心：让本机服务、Docker 容器、定时任务、备份脚本与第三方监控告警直达已配对的手机和桌面客户端——**无需额外推送服务、默认不暴露公网、不自动触发 Agent**。

脚本和监控服务向私网 HTTP 入口（默认 `127.0.0.1:6766`，可配置内网或 Tailscale 私网 IP）提交 JSON，Paseo 负责送达提醒，完整正文、标签和附件留在你的主机上。需要排查时，点开通知经确认即可启动带上下文和服务端排查指引的新 Agent 会话。

> [!NOTE]
> 面向个人 Paseo daemon 设计。Paseo 的通知 API（`>= 0.20.3`）将提醒送达该 daemon 上已配对的客户端，不支持按接收人路由；同一 daemon 上已授权的客户端均可查看事件详情。调用方 Token 隔离的是 HTTP 上报方，而非 daemon 接收端。
>
> **传输安全说明**：`paseo-notify` 提供明文 HTTP/1.1 服务，且严格禁止绑定公网地址或通配地址（`0.0.0.0`、`::`）。建议默认监听 `127.0.0.1:6766` 并通过 SSH 转发或 TLS 反向代理访问，或仅在已独立加密的私网（如 Tailscale）接口上监听。

## 特性

- **统一私网 HTTP 单入口**：本机脚本、Docker 容器与内网监控服务统一通过 HTTP（默认 `127.0.0.1:6766`）上报，内置 `pn_<keyId>.<secret>` 哈希密钥认证、密钥轮换、最小权限策略、连接/预认证限流与分级请求体上限。
- **独立调用方配置、默认值与声明式字段映射**：每个调用方使用独立的 `$PASEO_HOME/paseo-notify/callers/<callerId>.json`。自研脚本可提交极简 JSON（`{ "title": "...", "body": "..." }`）并自动应用服务端默认字段（`source`、`severity`、`sensitive`、`tags`、`clickBehavior`、`conversation`、`prompt`）；第三方监控（Alertmanager、Grafana、Uptime Kuma、Gatus）通过声明式字段映射接入，核心代码不硬编码适配器。
- **限流、积压保护与幂等重试**：插件投递限流为全局突发 10、单调用方突发 3（`rateLimit.remaining` 仅反映插件配额），与 HTTP 入口限流相互独立。触发限流返回 `429`，投递或未接受积压满返回 `503`。插件不排队、不自动重试；提供稳定 `eventKey` 可安全幂等重试。
- **按通知选择点击行为**：默认 `details` 打开详情页（支持标签展示与附件预览）；设为 `conversation` 时需先确认再创建 Agent 会话，并将服务端预设排查指引与 JSON 封装的事件数据传入模型，后续在手机或桌面再次点开直接复用同一会话。
- **隐私优先存储与附件**：完整正文和最多 2 个 PNG/JPEG/PDF 附件（单个 ≤ 4 MiB）保存在本机。设置 `sensitive: true`（或策略强制 `policy.requireSensitive: true`）后推送仅显示通用摘要。
- **持久化状态与自动清理**：在 SQLite 中持久化 `failed` / `accepted` / `opened` 状态，重启后可恢复，并自动清理超过保留期（默认 30 天）的已接受事件与孤立附件。

## 安装

`paseo-notify` 已上架官方 [Paseo 插件目录](https://paseo.sh/plugins/haoyuqi/notify)（ID：`haoyuqi/notify`），需要 **Paseo `>= 0.20.3`** 与 **Node.js `>= 22.18`**（由 Paseo 运行时提供）。

> 请先以仅当前用户可访问的权限创建 `$PASEO_HOME/paseo-notify/config.json` 与 `$PASEO_HOME/paseo-notify/callers/` 下的调用方配置（见[快速开始](#快速开始)），插件启动时会严格校验配置。

- **Paseo 客户端（推荐）**：打开 **Settings → Plugins**，在官方目录中搜索 **Paseo Notify**（或输入 `haoyuqi/notify`）安装。
- **Paseo CLI（推荐）**：

  ```bash
  paseo plugin add haoyuqi/notify
  ```

- **从 Git 或本地目录安装**（体验最新 `main` 或本地开发）：

  ```bash
  paseo plugin add git:haoyuqi/paseo-notify
  # 或从本地克隆目录安装：
  paseo plugin add /path/to/paseo-notify
  ```

## 截图

<table>
  <tr>
    <td align="center" width="50%">
      <img src="assets/notification-details.png" alt="通知详情页" width="100%" />
      <br /><sub>通知详情页</sub>
    </td>
    <td align="center" width="50%">
      <img src="assets/conversation-confirmation.png" alt="启动 Agent 会话前的确认提示" width="100%" />
      <br /><sub>确认后启动 Agent 会话</sub>
    </td>
  </tr>
</table>

## 快速开始

1. 创建私密状态目录和 `callers/` 目录，写入全局 `config.json`（`schemaVersion: 2`），生成调用方 Token（`pn_<keyId>.<secret>`）并将 SHA-256 哈希写入 `callers/backup-job.json`：

   ```bash
   umask 077
   mkdir -p -m 700 ~/.paseo/paseo-notify/callers
   cat > ~/.paseo/paseo-notify/config.json <<'EOF'
   {
     "schemaVersion": 2,
     "listen": {
       "host": "127.0.0.1",
       "port": 6766
     }
   }
   EOF
   chmod 600 ~/.paseo/paseo-notify/config.json

   TOKEN="pn_backup01.$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')"
   TOKEN_HASH="sha256:$(printf '%s' "$TOKEN" | sha256sum | awk '{print $1}')"
   cat > ~/.paseo/paseo-notify/callers/backup-job.json <<EOF
   {
     "schemaVersion": 2,
     "keys": [
       { "id": "backup01", "tokenHash": "${TOKEN_HASH}" }
     ],
     "defaults": {
       "severity": "error",
       "tags": ["backup", "prod"]
     }
   }
   EOF
   chmod 600 ~/.paseo/paseo-notify/callers/backup-job.json

   # 将凭据写入 0600 文件，避免出现在进程参数中：
   printf 'header = "Authorization: Bearer %s"\n' "$TOKEN" > ~/.paseo/paseo-notify/backup-job.curl
   chmod 600 ~/.paseo/paseo-notify/backup-job.curl
   unset TOKEN TOKEN_HASH
   ```

2. 安装插件（若已安装则重载）并检查日志：

   ```bash
   paseo plugin add haoyuqi/notify
   # 若修改配置前已安装：
   # paseo plugin reload paseo-notify
   paseo plugin logs paseo-notify
   ```

3. 发送极简通知并查询状态：

   ```bash
   curl -sS -K ~/.paseo/paseo-notify/backup-job.curl \
     -X POST http://127.0.0.1:6766/v1/notifications \
     -H "Content-Type: application/json" \
     -d '{
       "eventKey": "backup-2026-12-15",
       "title": "Nightly backup failed",
       "body": "pg_dump exited with code 1 after 120s timeout."
     }'

   # 稍后查询接受 / 打开状态：
   curl -sS -K ~/.paseo/paseo-notify/backup-job.curl \
     http://127.0.0.1:6766/v1/notifications/<id>
   ```

   `source` 默认取 `defaults.source` 或调用方文件名（`backup-job`）。一次性通知也可省略 `eventKey`（服务端自动生成 UUID，不具备重试幂等性）。

## Agent 会话

如需让通知支持确认后启动 Agent 会话，在 `config.json` 中配置 `conversation`（及可选的 `conversationOverrides`），在 `callers/<callerId>.json` 中开启 `policy.conversation.enabled: true`（可选配 `defaults.conversation` 与 `defaults.prompt`），并在默认配置或请求体中指定 `"clickBehavior": "conversation"`：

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

点开通知会先弹出确认；取消后仍可查看详情且不会启动会话。确认后，再次从手机或桌面点开都会直接回到同一会话。

完整的 `config.json` 与 `callers/*.json` 字段说明、第三方监控映射示例（Alertmanager / Grafana / Uptime Kuma / Gatus）、附件编码、重试语义与错误码，请参阅 **[配置与 API 参考](docs/api.zh-CN.md)**。

## 隐私与数据模型

- **数据仅存主机**：所有插件状态保存在 `$PASEO_HOME` 下仅当前用户可访问的目录中：

```text
$PASEO_HOME/paseo-notify/     # 权限 0700，仅 daemon 用户可访问
├── config.json               # 权限 0600/0400 — 监听地址、保留期、会话目标配置
├── callers/                  # 权限 0700 — 各调用方独立配置（<callerId>.json，权限 0600/0400）
├── events.sqlite             # 完整事件正文、标签、状态时间戳、会话 ID 与目标快照
└── attachments/              # 权限 0700 — 按 SHA-256 寻址的 PNG/JPEG/PDF 文件
```

- **推送与模型边界**：非敏感通知的推送载荷包含 `title` 和正文前 120 个字符（通过 Paseo 推送链路送达）。设置 `sensitive: true`（或 `policy.requireSensitive: true`）会替换为 `"Paseo Notify"` / `"Open Paseo to view this notification."`。完整详情、标签与附件均通过已鉴权的 Paseo 插件 RPC 获取。在用户明确确认前，事件内容不会发送给任何模型提供方。
- **附件预览**：图片在所有 Paseo 客户端可预览；PDF 在 Web/桌面端可预览（移动端显示不支持提示）。

## 文档

- [配置与 API 参考](docs/api.zh-CN.md) — `config.json` 与 `callers/*.json` 配置格式、第三方字段映射、HTTP 接口、会话白名单、附件、SSH/内网接入与错误码

## 许可证

MIT License — 详见 [LICENSE](LICENSE)。
