# paseo-notify

[English](README.md) | **简体中文**

把定时任务、备份脚本和内部 Webhook 的告警发到 [Paseo](https://paseo.sh)，在手机和电脑上查看。先读告警，确认后再让 Agent 帮你排查。

[快速开始](#快速开始) · [使用指南](docs/guide.zh-CN.md) · [HTTP 接口](docs/guide.zh-CN.md#http-接口)

## 截图

<p align="center">
  <img src="assets/promo-inbox-hero.jpg" alt="Paseo Notify 桌面端与移动端自托管通知收件箱" width="100%" />
</p>

<table>
  <tr>
    <td align="center" width="33%">
      <img src="assets/promo-mobile-recovery.jpg" alt="移动端侧边栏未读角标、应用内收件箱与详情确认页" width="100%" />
    </td>
    <td align="center" width="33%">
      <img src="assets/promo-agent-triage.jpg" alt="在通知详情中选择「启动 Agent 对话」前后的界面与内联确认提示" width="100%" />
    </td>
    <td align="center" width="33%">
      <img src="assets/promo-inbox-features.jpg" alt="来源与级别筛选、关键词搜索、敏感摘要隐藏、打开后自动已读与启动 Agent 前确认" width="100%" />
    </td>
  </tr>
</table>

## 主要功能

- **接入现有服务**。通过私网 HTTP 提交标题和正文，或按调用方映射 Webhook 字段。使用同一个 `eventKey` 重试可避免重复投递。
- **集中处理告警**。按未读状态、来源或级别筛选，搜索标题和正文。详情支持图片、PDF 和文本附件预览，可[按调用方授权具体格式](docs/guide.zh-CN.md#附件与-pdf-预览)。
- **选择提醒方式**。日常报告可以静默进入收件箱。敏感告警使用通用推送文案，在收件箱列表中仅显示标题和事件信息，隐藏正文预览。
- **继续排查**。支持会话的通知可在确认后将事件交给 Agent。你可以选择分享附件路径，也可以换设备继续同一会话。

## 安装

`paseo-notify` 已上架官方 [Paseo 插件目录](https://paseo.sh/plugins/haoyuqi/notify)（ID：`haoyuqi/notify`），需要 **Paseo `>= 0.20.3`** 与 **Node.js `>= 22.18`**（由 Paseo 运行时提供）。

> 请先以仅当前用户可访问的权限创建 `$PASEO_HOME/paseo-notify/config.json` 与 `$PASEO_HOME/paseo-notify/callers/` 下的调用方配置（见[快速开始](#快速开始)），插件启动时会严格校验配置。

- **Paseo 客户端（推荐）**：打开 **Settings → Plugins**，在官方目录中搜索 **Paseo Notify**（或输入 `haoyuqi/notify`）安装。

- **从 Git 或本地目录安装**（体验最新 `main` 或本地开发）：

  ```bash
  paseo plugin add git:haoyuqi/paseo-notify
  # 或从本地克隆目录安装：
  paseo plugin add /path/to/paseo-notify
  ```

## 快速开始

以下命令用于首次安装，请在同一终端中运行。请勿覆盖已有配置。升级前请查看 [v0.5.3 默认提示词变更](docs/guide.zh-CN.md#从-v053-升级)或 [v0.1.x 迁移指南](docs/guide.zh-CN.md#从-v01x-迁移)。

1. 创建私密状态目录和 `callers/` 目录，写入全局 `config.json`（`schemaVersion: 2`），生成调用方 Token（`pn_<keyId>.<secret>`）并将 SHA-256 哈希写入 `callers/backup-job.json`：

   ```bash
   umask 077
   notify_dir="${PASEO_HOME:-$HOME/.paseo}/paseo-notify"
   mkdir -p -m 700 "$notify_dir"/callers
   cat > "$notify_dir"/config.json <<'EOF'
   {
     "schemaVersion": 2,
     "listen": {
       "host": "127.0.0.1",
       "port": 6766
     }
   }
   EOF
   chmod 600 "$notify_dir"/config.json

   TOKEN="pn_backup01.$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')"
   # macOS 下请将 `sha256sum` 替换为 `shasum -a 256`：
   TOKEN_HASH="sha256:$(printf '%s' "$TOKEN" | sha256sum | awk '{print $1}')"
   cat > "$notify_dir"/callers/backup-job.json <<EOF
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
   chmod 600 "$notify_dir"/callers/backup-job.json

   # 将凭据写入 0600 文件，避免出现在进程参数中：
   printf 'header = "Authorization: Bearer %s"\n' "$TOKEN" > "$notify_dir"/backup-job.curl
   chmod 600 "$notify_dir"/backup-job.curl
   unset TOKEN TOKEN_HASH
   ```

2. 按[安装说明](#安装)安装插件。使用 CLI 时执行第一条命令，已安装则改用注释中的重载命令。

   ```bash
   paseo plugin add haoyuqi/notify
   # 若修改配置前已安装：
   # paseo plugin reload paseo-notify
   paseo plugin logs paseo-notify
   ```

3. 发送极简通知并查询状态：

   ```bash
   curl -sS -K "$notify_dir"/backup-job.curl \
     -X POST http://127.0.0.1:6766/v1/notifications \
     -H "Content-Type: application/json" \
     -d '{
       "eventKey": "backup-2026-12-15",
       "title": "Nightly backup failed",
       "body": "pg_dump exited with code 1 after 120s timeout."
     }'

   # 将 POST 响应中的 id 粘贴到提示符后
   printf "\n通知 ID: "
   read -r notification_id
   curl -sS -K "$notify_dir"/backup-job.curl \
     "http://127.0.0.1:6766/v1/notifications/$notification_id"
   ```

   `source` 默认取 `defaults.source` 或调用方文件名（`backup-job`）。一次性通知也可省略 `eventKey`（服务端自动生成 UUID，不具备重试幂等性）。

## 安全与隐私

> [!NOTE]
> 面向个人 Paseo daemon 设计。Paseo 的通知 API（`>= 0.20.3`）将提醒送达该 daemon 上已配对的客户端，不支持按接收人路由；同一 daemon 上已授权的客户端均可查看事件详情。调用方 Token 隔离的是 HTTP 上报方，而非 daemon 接收端。
>
> **传输安全说明**：`paseo-notify` 提供明文 HTTP/1.1 服务，且严格禁止绑定公网地址或通配地址（`0.0.0.0`、`::`）。建议默认监听 `127.0.0.1:6766` 并通过 SSH 转发或 TLS 反向代理访问，或仅在已独立加密的私网（如 Tailscale）接口上监听。

普通推送会包含标题和最多 120 个字符的正文摘要。确认启动 Agent 后，模型提供商会收到事件上下文。启用自定义提示词前请阅读[提示词注入风险](docs/guide.zh-CN.md#agent-会话)。

## 文档

- [使用指南与 API 参考](docs/guide.zh-CN.md) · [配置](docs/guide.zh-CN.md#配置参考) · [错误码](docs/guide.zh-CN.md#错误码)
- [按调用方接入](examples/README.zh-CN.md) — 五个开源项目、自写 Shell 脚本和独立配置模板
- [安全策略](SECURITY.md) — 隐私与推送/模型边界、支持版本与漏洞上报方式

## 许可证

MIT License — 详见 [LICENSE](LICENSE)。
