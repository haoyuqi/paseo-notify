# paseo-notify

[English](README.md) | **简体中文**

把 [Paseo](https://paseo.sh) 变成你自己的服务器通知入口：让本机服务、定时任务、备份脚本和监控告警直接借道 Paseo 送达已配对的手机与桌面端——**无需额外搭建推送服务、不暴露监听端口、上报本身不自动触发 Agent**。

脚本把事件提交到本机 Unix Socket，由 Paseo 负责送达提醒，完整正文与附件留在宿主机本地。需要排查时，点击通知确认即可带着完整事件上下文直接开启新的 Agent 会话。

> [!NOTE]
> 本插件面向个人 Paseo daemon。Paseo 官方通知 API（`>= 0.20.3`）面向当前 daemon 的已配对客户端投递，不支持按用户定向发送，且该 daemon 下有权限的客户端均可读取事件详情。配置文件中的调用方 Token 仅用于在本地提交接口上隔离不同上报方，不决定设备收件范围。

## 功能特性

- **本机 Unix Socket HTTP API**：通过仅属主可访问的 Unix Socket（`submit.sock`）、按调用方隔离的哈希密钥、多 Key 平滑轮换和最小权限策略，直接用 `curl`、Shell、Python 或 Go 上报事件；也可从其他机器（如 Mac）经 SSH 调用。
- **通知限流与幂等**：插件全局最多突发 10 条，每个调用方最多突发 3 条。响应中的 `rateLimit.remaining` 仅表示该调用方在插件内的可用条数，不代表 Paseo 额度。限流返回 `429`，传输失败返回 `503`。插件不排队或自动重试。调用方可用原 `eventKey` 重新提交。
- **按通知定制点击行为**：支持 `details`（默认，打开事件详情页）和 `conversation`（点击后先弹出确认，确认后再创建带来源、发生时间和正文的 Paseo Agent）；创建后，手机和桌面端再次点击都会直接进入同一条对话。
- **隐私优先存储与附件**：完整正文和最多 2 个 PNG、JPEG 或 PDF 附件（单个不超过 4 MiB）均留在服务端；将敏感事件设为 `sensitive: true` 后，系统推送仅发通用提示。
- **状态持久化与自动清理**：在 SQLite 中跨 daemon 重启持久化 `failed`、`accepted`、`opened` 状态，并自动清理超过保留期（默认 30 天）的已接受事件及无引用附件。

## 安装

`paseo-notify` 已收录至 [Paseo 官方插件库](https://paseo.sh/plugins/haoyuqi/notify)（插件标识：`haoyuqi/notify`），需要 **Paseo `>= 0.20.3`** 与 **Node.js `>= 22.18`**（由 Paseo 运行时提供）。

> 插件启动时会校验配置文件，请先创建仅属主可访问的 `$PASEO_HOME/paseo-notify/config.json`（见[快速开始](#快速开始)）。

- **Paseo 客户端（推荐）**：打开 **Settings → Plugins**，在官方插件目录中搜索 **Paseo Notify**（或直接输入 `haoyuqi/notify`）安装。
- **Paseo CLI（推荐）**：

  ```bash
  paseo plugin add haoyuqi/notify
  ```

- **从 Git 或本地克隆安装**（用于体验 `main` 最新提交或本地开发）：

  ```bash
  paseo plugin add git:haoyuqi/paseo-notify
  # 或从本地克隆路径安装：
  paseo plugin add /path/to/paseo-notify
  ```

## 界面预览

<table>
  <tr>
    <td align="center" width="50%">
      <img src="assets/notification-details.png" alt="通知详情页" width="100%" />
      <br /><sub>通知详情页</sub>
    </td>
    <td align="center" width="50%">
      <img src="assets/conversation-confirmation.png" alt="开启 Agent 对话前的确认弹窗" width="100%" />
      <br /><sub>开启 Agent 对话前确认</sub>
    </td>
  </tr>
</table>

## 快速开始

1. 创建仅属主可访问的状态目录，生成结构化调用方 Token（`pn_<keyId>.<secret>`），在 `config.json` 中仅保存其 SHA-256 摘要，并将请求头写入私有 `curl` 凭据文件（若使用自定义 `PASEO_HOME`，请替换 `~/.paseo`）：

   ```bash
   umask 077
   mkdir -p -m 700 ~/.paseo/paseo-notify
   TOKEN="pn_backup01.$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')"
   TOKEN_HASH="sha256:$(printf '%s' "$TOKEN" | sha256sum | awk '{print $1}')"
   cat > ~/.paseo/paseo-notify/config.json <<EOF
   {
     "schemaVersion": 1,
     "callers": {
       "backup-job": {
         "keys": [
           { "id": "backup01", "tokenHash": "${TOKEN_HASH}" }
         ]
       }
     }
   }
   EOF
   chmod 600 ~/.paseo/paseo-notify/config.json

   # 将调用凭据存入 0600 文件，避免出现在进程参数或命令历史中：
   printf 'header = "Authorization: Bearer %s"\n' "$TOKEN" > ~/.paseo/paseo-notify/backup-job.curl
   chmod 600 ~/.paseo/paseo-notify/backup-job.curl
   unset TOKEN TOKEN_HASH
   ```

2. 安装插件（若创建 `config.json` 前已安装则执行重载），并查看日志确认启动成功：

   ```bash
   paseo plugin add haoyuqi/notify
   # 若已安装：
   # paseo plugin reload paseo-notify
   paseo plugin logs paseo-notify
   ```

3. 发送第一条通知并查询状态：

   ```bash
   curl -sS --unix-socket ~/.paseo/paseo-notify/submit.sock \
     -K ~/.paseo/paseo-notify/backup-job.curl \
     -X POST http://localhost/v1/notifications \
     -H "Content-Type: application/json" \
     -d '{
       "eventKey": "backup-2026-12-13",
       "source": "backup-job",
       "title": "夜间备份失败",
       "body": "pg_dump 在等待 120s 后以退出码 1 终止。",
       "severity": "error"
     }'

   # 后续查询接受与打开状态：
   curl -sS --unix-socket ~/.paseo/paseo-notify/submit.sock \
     -K ~/.paseo/paseo-notify/backup-job.curl \
     http://localhost/v1/notifications/<id>
   ```

## Agent 对话

如需让某条通知支持点击后开启 Agent 对话，先在 `config.json` 中配置全局 `conversation`（以及可选的 `conversationOverrides`）并为该调用方开启 `policy.conversation.enabled: true`，然后在提交时指定 `"clickBehavior": "conversation"`：

```json
{
  "eventKey": "backup-alert-2026-12-13",
  "source": "backup-job",
  "title": "备份分区使用率达到 94%",
  "body": "/srv/ops/backups 剩余空间 3.1 GB，夜间 pg_dump 未能完成。",
  "severity": "critical",
  "sensitive": true,
  "clickBehavior": "conversation",
  "conversation": { "project": "backups" }
}
```

首次点击通知会先弹出确认提示，取消不会创建 Agent 且事件详情仍可读；确认后会创建带事件上下文的对话，后续从手机或桌面端再次点击该通知都会直接打开同一条对话。

完整的 `config.json` 字段、对话白名单覆盖、附件格式、投递重试语义及 HTTP 错误码请参阅 **[配置与 API 参考](docs/api.zh-CN.md)**。

## 隐私与数据模型

- **严格本地私有存储**：所有运行时数据均保存在 `$PASEO_HOME` 下仅属主可访问的目录中：

```text
$PASEO_HOME/paseo-notify/   # 权限 0700，仅 daemon 运行用户可访问
├── config.json             # 权限 0600 — 调用方哈希密钥与权限策略、保留期、对话目标
├── submit.sock             # 权限 0600 — 本机 Unix Socket HTTP 提交入口
├── events.sqlite           # 完整事件正文、状态时间戳与关联对话 ID
└── attachments/            # 权限 0700 — 按 SHA-256 寻址的 PNG/JPEG/PDF 原件
```

- **推送与模型边界**：非敏感事件在系统推送中携带标题及正文前 120 个字符（移动端经 Paseo / Expo 推送通路交付）；设置 `sensitive: true` 后替换为 `"Paseo Notify"` / `"Open Paseo to view this notification."`。完整正文和附件仅通过受 Paseo 鉴权的插件 RPC 拉取。事件内容在用户显式确认开启对话前**绝不会**发送给任何模型提供方。
- **附件预览**：图片支持全端预览；PDF 支持 Web/桌面端预览，移动端会提示暂不支持 PDF 预览。

## 文档

- [配置与 API 参考](docs/api.zh-CN.md) — `config.json` 完整字段、`POST`/`GET` 接口、对话白名单、附件、SSH 远程上报与错误码

## 许可证

MIT 许可证——见 [LICENSE](LICENSE)。
