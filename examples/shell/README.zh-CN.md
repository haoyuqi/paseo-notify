# Shell 健康报告

[English](README.md) · **简体中文**

## 场景

在 Linux 调用方容器中每天运行一次健康报告。报告包含根文件系统使用率；当 cgroup v2 提供有限配额时，也包含内存和 CPU 配额使用率。Markdown 报告不包含机器名、地址、挂载列表或主机路径。普通信息级报告静默进入 Paseo 收件箱；警告和严重事件会推送。严重事件可使用 daemon 配置的默认目标，供用户确认后启动会话；脚本不会自行启动会话。

## 前置条件

- 已安装 Paseo Notify，且调用方可以访问其私网监听地址。
- 容器提供 Bash、`df`、`awk`，以及 `curl` 或 Node.js 22，以提交 HTTP 请求。
- cgroup v2 为可选项。若容器未提供有限配额和计数器，内存与 CPU 字段会显示为不可用。
- 调用方容器不要挂载主机目录，也不要访问 Docker socket。采集器只读取 `/`、cgroup v2 计数器和提供的凭据。

## 配置 Paseo Notify

请先阅读[通用配置](../README.zh-CN.md#配置一个调用方)。在 daemon 所在机器的仓库根目录执行一次以下命令。

```sh
node examples/setup.mjs shell
paseo plugin reload paseo-notify
```

若严重事件需要显示「启动会话」，请配置 daemon 的默认会话目标。本示例无需配置调用方专用的项目或模型覆盖。

服务端配置见 [caller.json](caller.json)。

## 配置调用方

将 [health-report.sh](health-report.sh) 放入调用方容器，保留仓库中的目录结构。脚本从容器内的 `${PASEO_HOME:-$HOME/.paseo}/paseo-notify` 读取凭据。

请使用部署所用的密钥管理方式，将所需凭据文件提供给调用方的私有状态目录。不要挂载主机上的凭据目录。系统已安装 `curl` 时脚本读取 `shell.curl`；否则由 Node.js 读取 `shell.token`。

在调用方容器中，将 `PASEO_NOTIFY_URL` 设为完整接口地址。若容器与 daemon 位于同一 Compose 网络，可使用：

```bash
export PASEO_NOTIFY_URL=http://notify:6766/v1/notifications
```

## 验证

运行确定性边界检查；此命令不会发送通知：

```bash
bash examples/shell/health-report.sh --self-test
```

先在调用方容器中执行一次采集，确认后再加入每日调度。

```bash
bash examples/shell/health-report.sh --collect
```

采集器通过 `df -P /` 获取根文件系统使用率。若可用，它会读取 cgroup v2 内存使用量，并按有限 CPU 配额采样 CPU 使用率。任一指标达到 80% 时为警告，达到 90% 时为严重。警告会推送且设置 `clickBehavior: "details"`；严重报告会推送并设置 `clickBehavior: "conversation"`，使用 daemon 默认目标。只有信息级报告设置 `silent: true`。

如需用固定输入发送真实通知，可同时传入两个参数，例如 `--used-percent 079 --latency-ms 00049`。带前导零的数值按十进制解析。延迟在 500 ms 时为警告、1500 ms 时为严重；`--collect` 不采集延迟。

## 故障排查

- `curl credentials config is not readable`：检查容器中的文件路径，并确认 `shell.curl` 仅所有者可读。
- `PASEO_NOTIFY_URL must include /v1/notifications`：设置包含完整 API 路径的 URL。
- HTTP 授权错误表示已安装调用方密钥与运行凭据不匹配；请检查挂载的凭据并在轮换密钥后重载插件。
- 容器运行时未提供有限的 cgroup v2 配额时，内存或 CPU 值不可用属于预期情况；根文件系统报告仍可用。
- 只有 daemon 配置了默认目标且用户在 Paseo 中确认后，严重报告才会启动会话。不会自动启动 Agent。
