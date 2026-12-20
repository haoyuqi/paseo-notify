把你的个人 Paseo daemon 变成自托管通知中心与跨端收件箱——**无需第三方推送服务、不暴露公网端口、绝不自动触发 Agent**。

将定时任务、备份脚本、Docker 容器、CI 流水线和内网监控告警提交到本机私网 HTTP 接口。通知通过 Paseo 直达已配对的手机和桌面端，同时持久化留在应用内收件箱中（即使手机断网点击推送失败也不会丢失），遇到严重故障时经你确认即可带着完整上下文拉起 Agent 排查。

## 核心特性

- **跨端同步的应用内收件箱**：在侧边栏通过 **Paseo Notify** 入口（带实时未读角标，存在未读 `critical` 告警时变红）或桌面端命令面板随时浏览通知。支持按未读/全部、来源、4 级严重度（`critical` / `error` / `warning` / `info`）与标题/正文关键词组合筛选，支持逐条切换已读/未读，以及跨页将全部匹配通知标为已读。
- **推送点击失败不丢失**：手机离线或重连期间点开系统推送失败时，通知会保持未读留在收件箱中，主机恢复在线后自动重新加载。
- **三种投递模式**：
  - **常规推送**：系统推送展示标题与正文前 120 字。
  - **敏感脱敏（`sensitive: true` 或策略强制 `requireSensitive`）**：系统推送仅显示通用占位提示，收件箱列表也隐藏正文摘要，点进详情后才展示完整正文。
  - **静默入箱（`silent: true` 或 `defaults.silent`）**：直接写入未读收件箱并更新角标，不打断手机锁屏，适合日常巡检与低优先级报告。
- **确认式 Agent 排查闭环**：为重要告警开启 `clickBehavior: "conversation"` 后，点开通知会先弹出确认提示，确认后才把 JSON 封装的事件证据与服务端预设排查指引交给所选模型创建对话；后续在手机或桌面再次打开同一通知，都会直接回到原对话。
- **极简 JSON 与零代码 Webhook 映射**：支持直接发送 `{ "title": "...", "body": "..." }` 自动补全服务端默认值，也支持按调用方声明式映射第三方 Webhook 载荷（如 Alertmanager、Grafana、Uptime Kuma），无需额外写胶水脚本。
- **本机附件存储与预览**：每条通知支持附带最多 2 个 PNG、JPEG 或 PDF 文件（单个 ≤ 4 MiB），原文件仅存于主机私密目录，在 Paseo 客户端内通过鉴权 RPC 预览。

## 快速配置

1. 在 Paseo daemon 主目录下创建仅当前用户可读写的 `paseo-notify/` 目录，写入全局 `config.json`（`schemaVersion: 2`），并在 `callers/<callerId>.json` 中为每个上报方建立独立配置。
2. 配置文件仅保存调用方 Bearer Token（`pn_<keyId>.<secret>`）的 SHA-256 哈希，并可按调用方配置最小权限策略（`allowedSources`、`maxSeverity`、`allowAttachments`、`requireSensitive`、`allowSilentCritical`、`conversation`）、默认值及字段映射规则。
3. 通过私网 HTTP 入口上报 JSON（默认监听 `127.0.0.1:6766`，可配置内网或 Tailscale 私网 IP，严格拒绝公网与通配地址）。

可直接复制的配置案例、密钥生成命令及 v0.1.x 升级说明请见仓库 README 与 `examples/` 目录。

## 数据流向与边界

- **数据去向**：完整正文、标签、附件与 SQLite 状态均留在你的主机上（默认通过 `retentionDays` 保留 30 天）。常规系统推送仅经 Paseo 通知通道发送标题和 120 字摘要（`sensitive: true` 时替换为通用提示）。只有当你明确点击确认启动 Agent 对话后，事件内容才会发送给所选模型提供方。
- **传输安全**：上报服务为私网明文 HTTP/1.1。建议使用默认回环地址配合 SSH 转发或本机 TLS 反代，或仅在 Tailscale 等已独立加密的私网接口监听。
- **适用范围**：面向个人 Paseo daemon（`>= 0.20.3`）。调用方 Token 仅用于隔离 HTTP 上报方权限；同一 daemon 上已配对的客户端均可查看收件箱通知。
