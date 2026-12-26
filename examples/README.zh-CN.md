# 按调用方接入

[English](README.md) · **简体中文**

| 调用方 | 场景 |
| --- | --- |
| [Apache Airflow](airflow/README.zh-CN.md) | 定时生成 PDF 报告，静默送入收件箱 |
| [Jenkins](jenkins/README.zh-CN.md) | 浏览器测试失败时附上 PNG 截图 |
| [Grafana](grafana/README.zh-CN.md) | 敏感告警附带排查提示词，用户确认后启动会话 |
| [Uptime Kuma](uptime-kuma/README.zh-CN.md) | 区分服务中断与恢复 |
| [restic](restic/README.zh-CN.md) | 备份成功时静默，失败时提醒 |
| [Shell](shell/README.zh-CN.md) | 采集容器指标，按阈值选择通知方式 |

每个案例都使用独立容器向真实插件提交了事件。下方的安装命令和各案例中的命令相同，每个调用方只需执行一次。

## 配置一个调用方

在 Linux 或 macOS 上使用 Node.js 22.18 或以上版本。脚本会检查插件状态目录和调用方目录是否归 daemon 用户所有且权限为 0700。

1. 尚未配置插件时，先按[快速开始](../README.zh-CN.md#快速开始)准备全局配置。已有配置请保留。使用会话功能前，需设置[默认会话目标](../docs/guide.zh-CN.md#agent-会话)，指定已有的项目目录和当前 daemon 可用的模型提供商。
2. 在运行 daemon 的机器上，以 daemon 所属用户进入仓库根目录。将 `shell` 改为所选案例的目录名，确保 `PASEO_HOME` 和 daemon 使用的值一致。

   ```sh
   caller=shell
   notify_dir="${PASEO_HOME:-$HOME/.paseo}/paseo-notify"
   node examples/setup.mjs "$caller"
   paseo plugin reload paseo-notify
   ```

3. 在下面两种凭据文件中**只选一种**，通过密钥管理工具或只读挂载提供给调用方。两份文件包含同一凭据。请勿提交到仓库、打印到日志或挂载整个 daemon 目录。

   | 相对于 `$notify_dir` 的文件 | 用途 |
   | --- | --- |
   | `callers/<caller>.json` | 仅保留在服务端，配置中保存 SHA-256 哈希。 |
   | `<caller>.token` | 原始 Token，适用于 Bearer 认证字段或读取 Token 文件的程序。 |
   | `<caller>.curl` | 包含认证请求头，供 `curl --config` 使用。 |

   脚本会在安装副本中替换占位哈希，以 0600 权限创建文件，遇到已有文件时停止。已有调用方请按[密钥轮换](../docs/guide.zh-CN.md#密钥轮换与调用方生命周期)操作。

4. 仅当调用方与插件共享网络命名空间时，才能使用 `http://127.0.0.1:6766/v1/notifications`。独立容器的回环地址指向自身。使用隔离的 Docker 网络时，让插件监听具体的私网接口地址，调用方通过 daemon 的网络别名（如 `notify`）访问。跨主机时请使用[加密传输](../docs/guide.zh-CN.md#远程与跨机接入)，不要将 HTTP 接口暴露到公网。

提交成功表示 daemon 已接受通知。客户端展示效果请在收件箱中查看。首次启动 Agent 会话始终需要用户确认。

## 独立配置模板

将全局设置合并到 `$notify_dir/config.json`，或将单个调用方模板安装到 `$notify_dir/callers/<caller>.json`。文件权限设为 0600，修改后重载插件。

以下模板使用占位哈希，请按所选文件中的密钥 ID [生成凭据](../docs/guide.zh-CN.md#生成-token-与-tokenhash)。上面的配置脚本仅适用于集成案例目录。

- [全局会话配置](config.conversation.json) — 使用前替换示例目录和模型设置。
- [最小备份调用方](callers/backup-job.json)
- [支持会话和附件的备份调用方](callers/backup-conversation.json)
- [通用 Webhook 字段映射](callers/generic-webhook.json)
