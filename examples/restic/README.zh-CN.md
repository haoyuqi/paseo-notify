# Restic 调用方集成

[English](README.md) · **简体中文**

## 场景

通过 `paseo-notify-restic` 运行常规的 `restic backup` 命令。备份成功时，脚本会向 Paseo Notify 收件箱提交包含 Markdown 的静默通知；备份失败时，会提交可推送的错误通知。脚本保留 restic 的退出状态，因此调度器仍能识别备份失败。事件中不会包含 restic 输出或备份路径。

每次运行使用 `restic-<run-key>-success` 或 `restic-<run-key>-failure` 作为 `eventKey`。每次调用都会重新运行 `restic backup`。重试同一次运行时传入相同的 `RESTIC_RUN_KEY`：连续失败会复用失败事件；恢复成功后会使用不同的成功事件。

## 前置条件

- 已安装 Paseo Notify，并完成私有调用方配置。请参阅[通用安装和调用方步骤](../README.zh-CN.md#配置一个调用方)。
- 调用方容器能通过私有网络访问 Paseo Notify。默认地址为 `http://notify:6766/v1/notifications`；其他可访问的 HTTP 或 HTTPS 地址可通过 `PASEO_NOTIFY_URL` 设置。
- 已准备 restic 仓库、`RESTIC_PASSWORD_FILE`，且调用方容器可以访问备份路径。请将仓库密码保存在密钥文件中，不要写入镜像或命令行。
- Docker 可以访问固定版本的 `restic/restic:0.20.0` 和 `curlimages/curl:8.12.1` 镜像。

## 配置 Paseo Notify

请先阅读[通用配置](../README.zh-CN.md#配置一个调用方)。在 daemon 所在机器的仓库根目录执行一次以下命令。

```sh
node examples/setup.mjs restic
paseo plugin reload paseo-notify
```

脚本会安装保存哈希的调用方配置，并以仅所有者可读写的权限创建 `restic.token` 和 `restic.curl`。请妥善保管这些文件。本例不发送附件，因此无需配置 `policy.allowedAttachmentTypes`。

服务端配置见 [caller.json](caller.json)。

## 配置调用方

在仓库根目录构建镜像：

```sh
docker build -t paseo-restic-notify \
  -f examples/restic/Dockerfile examples/restic
```

将容器接入 Paseo Notify 所在的私有网络。只读挂载调用方 curl 配置和 restic 密码文件作为密钥；根据存储布局挂载 restic 仓库和备份源：

```sh
docker run --rm \
  --network "private-network-name" \
  --mount "type=bind,src=/path/to/restic.curl,dst=/run/secrets/restic.curl,readonly" \
  --mount "type=bind,src=/path/to/restic-password,dst=/run/secrets/restic-password,readonly" \
  --mount "type=bind,src=/path/to/restic-repository,dst=/backup-repository" \
  --mount "type=bind,src=/path/to/backup-source,dst=/backup-source,readonly" \
  -e RESTIC_REPOSITORY=/backup-repository \
  -e RESTIC_PASSWORD_FILE=/run/secrets/restic-password \
  -e RESTIC_RUN_KEY=nightly-run-001 \
  paseo-restic-notify /backup-source
```

请将示例网络和路径替换为部署中的实际值。每次定时备份使用新的 run key；同一次运行的重试复用该 key。脚本接受常规 `restic backup` 参数，因此可在源路径后添加 `--tag` 等选项。如果 daemon 使用其他私有地址，请设置 `PASEO_NOTIFY_URL`。

## 验证

运行调用方并确认备份完成，且响应显示事件已接受。成功通知应出现在 Paseo Notify 收件箱中，不会发送系统推送。验证失败路径时，确认调用方以非零状态退出，错误事件已接受且允许推送。使用相同的 `RESTIC_RUN_KEY` 重试时，服务端会为相同结果返回已有事件，不会新建重复通知。每次重试仍会重新运行备份命令。

在隔离测试环境中指定一个不存在的仓库，可验证错误路径。实测 restic 0.20.0 返回 10，即使通知也失败，脚本仍返回 10。备份成功但通知失败时，脚本返回 curl 的退出码。

## 故障排查

- **HTTP 401：**确认挂载的 `restic.curl` 与已安装的 `restic` 调用方配置匹配；修改调用方配置后重新加载 Paseo Notify。
- **无法连接：**检查私有网络、daemon 监听地址和 `PASEO_NOTIFY_URL` 中的主机名。daemon 位于另一容器时，`localhost` 指向调用方容器自身。
- **成功后没有推送：**成功备份通知默认静默，只会显示在收件箱中。失败通知会走常规推送路径。
- **备份命令失败：**脚本仍会提交失败通知；即使通知也发送失败，仍返回 restic 原有的非零退出状态。备份成功但通知失败时，脚本返回 curl 的非零状态。请检查调用方容器内的仓库、密码文件和备份源访问权限。
