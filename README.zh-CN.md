# paseo-notify

[English](README.md) | **简体中文**

把 [Paseo](https://paseo.sh) 变成你自己的服务器通知中心：让本机服务、Docker 容器、定时任务、备份脚本与内网 Webhook 直达已配对的手机和桌面客户端——**无需额外推送服务、默认不暴露公网、不自动触发 Agent**。

脚本和服务向私网 HTTP 入口（默认 `127.0.0.1:6766`，可配置内网或 Tailscale 私网 IP）提交 JSON，Paseo 负责送达提醒，完整正文和附件留在你的主机上。先查看通知详情。若通知支持 Agent 对话，确认后即可带着事件上下文和服务端预设指引开始排查。

会话只使用一份提示词，优先顺序为已授权的请求 `prompt` → 调用方 `defaults.prompt` → 插件内置提示词。未开启 `policy.conversation.allowPrompt` 时，标准会话请求传入有效的 `prompt` 会返回 403。

> [!WARNING]
> **提示词注入风险**。开启 `policy.conversation.allowPrompt` 后，该调用方的所有有效 Token 都能直接提供 Agent 指令。插件校验格式和长度，但不检测或过滤提示词注入。请求提示词和 `defaults.prompt` 都会完全替换内置安全指令。仅对可信调用方开启，切勿将日志、工单或 Webhook 中未经审核的文本拼入 `prompt`。

> [!NOTE]
> 面向个人 Paseo daemon 设计。Paseo 的通知 API（`>= 0.20.3`）将提醒送达该 daemon 上已配对的客户端，不支持按接收人路由；同一 daemon 上已授权的客户端均可查看事件详情。调用方 Token 隔离的是 HTTP 上报方，而非 daemon 接收端。
>
> **传输安全说明**：`paseo-notify` 提供明文 HTTP/1.1 服务，且严格禁止绑定公网地址或通配地址（`0.0.0.0`、`::`）。建议默认监听 `127.0.0.1:6766` 并通过 SSH 转发或 TLS 反向代理访问，或仅在已独立加密的私网（如 Tailscale）接口上监听。

## 特性

- **统一私网 HTTP 入口**：通过 HTTP（默认 `127.0.0.1:6766`）上报，支持按调用方配置的 SHA-256 哈希密钥（`pn_<keyId>.<secret>`）、多密钥轮换、最小权限策略、入口限流与分级请求体上限。
- **独立调用方配置、默认值与声明式 JSON 映射**：每个调用方使用独立的 `$PASEO_HOME/paseo-notify/callers/<callerId>.json`。支持极简 JSON（`{ "title": "...", "body": "..." }`）自动补全服务端默认值，也支持对非标准 Webhook JSON 做声明式字段映射。
- **静默投递**：设置 `silent: true`，仅写入收件箱，保留未读角标并照常计入配额。
- **限流、积压保护与幂等重试**：HTTP 入口限流与通知投递配额相互独立，内置失败积压上限保护与调用方级 `eventKey` 幂等，不设后台重试队列。
- **确认后启动 Agent**：点开通知先看详情。对配置了 `clickBehavior: "conversation"` 的通知，在正文下方选择「启动 Agent 对话」并确认，即可将事件内容和服务端排查指引交给 Agent。换一台设备也可选择「打开关联对话」继续排查。首次启动时可选择将附件路径提供给 Agent。
- **附件与隐私保护**：每条通知最多可附带 2 个 PNG、JPEG 或 PDF 文件，单个不超过 4 MiB。可按调用方限制附件类型。附件在存储前自动校验，支持跨平台预览。敏感通知仅推送通用摘要。
- **应用内收件箱**：从侧边栏或桌面命令面板进入收件箱。宽屏并排显示列表和详情，手机上单列浏览。可按已读状态、来源和级别筛选，搜索标题与正文，详情页默认使用 Paseo 渲染 Markdown 正文，并预览附件。详情加载成功后，通知自动标为已读，在当前「未读」列表中仍保留原位。离线时未能打开的推送会保持未读，重连后自动加载。
- **持久化 SQLite 状态与自动清理**：支持 daemon 重启恢复，并自动清理超过保留期（默认 30 天）的已接受事件与孤立附件。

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

<p align="center">
  <img src="assets/promo-inbox-hero.jpg" alt="Paseo Notify 桌面端与移动端自托管通知收件箱" width="100%" />
</p>

<table>
  <tr>
    <td align="center" width="50%">
      <img src="assets/promo-architecture.jpg" alt="私网 HTTP 接入、本机 SQLite 存储与三种投递模式架构图" width="100%" />
    </td>
    <td align="center" width="50%">
      <img src="assets/promo-mobile-recovery.jpg" alt="移动端侧边栏未读角标、应用内收件箱与详情确认页" width="100%" />
    </td>
  </tr>
  <tr>
    <td align="center" width="50%">
      <img src="assets/promo-agent-triage.jpg" alt="在通知详情中选择「启动 Agent 对话」前后的界面与内联确认提示" width="100%" />
    </td>
    <td align="center" width="50%">
      <img src="assets/promo-inbox-features.jpg" alt="来源与级别筛选、关键词搜索、敏感摘要隐藏、打开后自动已读与启动 Agent 前确认" width="100%" />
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
   # macOS 下请将 `sha256sum` 替换为 `shasum -a 256`：
   TOKEN_HASH="sha256:$(printf '%s' "$TOKEN" | sha256sum | awk '{print $1}')"
   cat > ~/.paseo/paseo-notify/callers/backup-job.json <<EOF
   {
     "schemaVersion": 2,
     "keys": [
       { "id": "backup01", "tokenHash": "${TOKEN_HASH}" }
     ],
     "defaults": {
       "severity": "error"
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

## 文档

- [使用指南](docs/guide.zh-CN.md) — 收件箱与静默投递、附件与 PDF 预览、Agent 会话配置、声明式 JSON 映射、SSH 与私网接入、密钥轮换以及配置迁移
- [配置案例](examples/README.zh-CN.md) — 经自动化测试校验的 `config.json` 与 `callers/*.json` 模板
- [配置与 API 参考](docs/api.zh-CN.md) — 完整字段规范、`mapping` 语法、HTTP 接口、附件编码、幂等重试、配额与错误码
- [安全策略](SECURITY.md) — 隐私与推送/模型边界、支持版本与漏洞上报方式

## 许可证

MIT License — 详见 [LICENSE](LICENSE)。
