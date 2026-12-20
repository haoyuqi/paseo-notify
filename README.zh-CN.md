# paseo-notify

[English](README.md) | **简体中文**

把 [Paseo](https://paseo.sh) 变成你自己的服务器通知中心：让本机服务、Docker 容器、定时任务、备份脚本与内网 Webhook 直达已配对的手机和桌面客户端——**无需额外推送服务、默认不暴露公网、不自动触发 Agent**。

脚本和服务向私网 HTTP 入口（默认 `127.0.0.1:6766`，可配置内网或 Tailscale 私网 IP）提交 JSON，Paseo 负责送达提醒，完整正文和附件留在你的主机上。需要排查时，点开通知经确认即可启动带上下文和服务端排查指引的新 Agent 会话。

> [!NOTE]
> 面向个人 Paseo daemon 设计。Paseo 的通知 API（`>= 0.20.3`）将提醒送达该 daemon 上已配对的客户端，不支持按接收人路由；同一 daemon 上已授权的客户端均可查看事件详情。调用方 Token 隔离的是 HTTP 上报方，而非 daemon 接收端。
>
> **传输安全说明**：`paseo-notify` 提供明文 HTTP/1.1 服务，且严格禁止绑定公网地址或通配地址（`0.0.0.0`、`::`）。建议默认监听 `127.0.0.1:6766` 并通过 SSH 转发或 TLS 反向代理访问，或仅在已独立加密的私网（如 Tailscale）接口上监听。

## 特性

- **统一私网 HTTP 入口**：通过 HTTP（默认 `127.0.0.1:6766`）上报，支持按调用方配置的 SHA-256 哈希密钥（`pn_<keyId>.<secret>`）、多密钥轮换、最小权限策略、入口限流与分级请求体上限。
- **独立调用方配置、默认值与声明式 JSON 映射**：每个调用方使用独立的 `$PASEO_HOME/paseo-notify/callers/<callerId>.json`。支持极简 JSON（`{ "title": "...", "body": "..." }`）自动补全服务端默认值，也支持对非标准 Webhook JSON 做声明式字段映射。
- **静默投递**：设置 `silent: true`，仅写入收件箱，保留未读角标并照常计入配额。
- **限流、积压保护与幂等重试**：HTTP 入口限流与通知投递配额相互独立，内置失败积压上限保护与调用方级 `eventKey` 幂等，不设后台重试队列。
- **确认后启动 Agent 会话**：默认打开通知详情页（`details`），也可按通知开启确认式 Agent 会话（`conversation`），传入服务端排查指引与 JSON 封装的事件数据，并在手机和桌面复用同一会话。
- **隐私优先存储与附件**：完整正文和最多 2 个 PNG/JPEG/PDF 附件（单个 ≤ 4 MiB）仅存于主机私密目录；可通过 `sensitive: true` 或 `policy.requireSensitive: true` 使用通用推送摘要。收件箱保留敏感通知的标题，隐藏正文摘要。
- **应用内通知收件箱与点击失败兜底**：通过侧边栏 **Paseo Notify** 入口（带实时未读角标）或桌面端命令面板随时浏览保留期内的通知，支持按来源、标题或正文关键词、未读/全部及 4 级严重度筛选、在列表中逐条标为已读或未读、跨页将全部匹配结果标为已读（无筛选时作用于整个收件箱），以及在手机断网或重连时自动恢复加载，避免系统推送点开失败后通知丢失。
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
      <br /><sub>私网架构与三种投递模式</sub>
    </td>
    <td align="center" width="50%">
      <img src="assets/promo-mobile-recovery.jpg" alt="移动端侧边栏未读角标、应用内收件箱与详情确认页" width="100%" />
      <br /><sub>移动端未读角标与点击失败兜底</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="50%">
      <img src="assets/promo-agent-triage.jpg" alt="确认后启动 Agent 会话并带上下文排查" width="100%" />
      <br /><sub>确认式 Agent 排查闭环</sub>
    </td>
    <td align="center" width="50%">
      <img src="assets/promo-inbox-features.jpg" alt="来源与级别筛选、关键词搜索、敏感预览脱敏与静默入箱" width="100%" />
      <br /><sub>多维筛选、敏感脱敏与静默入箱</sub>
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

- [使用指南](docs/guide.zh-CN.md) — Agent 会话配置、声明式 JSON 映射、SSH 与私网接入、密钥轮换以及配置迁移
- [配置案例](examples/README.zh-CN.md) — 经自动化测试校验的 `config.json` 与 `callers/*.json` 模板
- [配置与 API 参考](docs/api.zh-CN.md) — 完整字段规范、`mapping` 语法、HTTP 接口、附件编码、幂等重试、配额与错误码
- [安全策略](SECURITY.md) — 隐私与推送/模型边界、支持版本与漏洞上报方式

## 许可证

MIT License — 详见 [LICENSE](LICENSE)。
