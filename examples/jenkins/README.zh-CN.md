# Jenkins

[English](README.md) · **简体中文**

## 场景

此案例运行 Jenkins Freestyle 任务，使用 Playwright 和 Chromium 打开生成的失败页面，故意让断言失败，并将生成的 PNG 发送到 Paseo Notify。Jenkins 也会归档同一个 `jenkins-failure.png` 文件。预期构建结果为 `FAILURE`。

此案例仅使用合成页面和事件，不需要 Jenkins Pipeline 插件，也不覆盖项目、模型或对话目标。

## 前置条件

需要 Docker BuildKit、npm 和可访问插件的私有 Docker 网络。此示例使用 Jenkins 2.580.3、Java 21 和 Playwright 1.61.1。仅使用一次性容器。Jenkins 跳过初始向导，仅监听容器回环地址。不要发布端口或连接现有 Jenkins 数据目录。

## 配置 Paseo Notify

请先阅读[通用配置](../README.zh-CN.md#配置一个调用方)。在 daemon 所在机器的仓库根目录执行一次以下命令。

```sh
node examples/setup.mjs jenkins
paseo plugin reload paseo-notify
```

服务端 [caller.json](caller.json) 仅允许 PNG 附件。仅将 `jenkins.curl` 提供给此任务。

## 配置调用方

在仓库根目录执行。将 `private-network-name` 换成实际的隔离网络名，确保插件可通过 `http://notify:6766/v1/notifications` 访问。先下载两个版本匹配的包，再离线安装到镜像内。

```sh
(
  set -eu
  context=$(mktemp -d)
  trap 'rm -rf -- "$context"' EXIT
  cp examples/jenkins/Dockerfile examples/jenkins/*.sh examples/jenkins/*.groovy examples/jenkins/*.cjs "$context/"
  cd "$context"
  npm pack --ignore-scripts playwright@1.61.1 playwright-core@1.61.1
  docker build --network none -t paseo-notify-jenkins:local .
)
```

构建成功后，在存有调用方凭据的 Docker 主机上连续执行以下命令。任务自动启动，最多等待凭据 30 秒。

```sh
notify_dir="${PASEO_HOME:-$HOME/.paseo}/paseo-notify"
docker create --name paseo-notify-jenkins --network private-network-name paseo-notify-jenkins:local
docker cp "$notify_dir/jenkins.curl" paseo-notify-jenkins:/run/secrets/jenkins.curl
docker start paseo-notify-jenkins
docker exec --user root paseo-notify-jenkins sh -ec '
  chmod 600 /run/secrets/jenkins.curl
  chown jenkins:jenkins /run/secrets/jenkins.curl'
```

## 验证

等待首次构建结束后，检查通知响应、构建结果及归档文件。

```sh
docker exec paseo-notify-jenkins sh -ec '
  cd "$JENKINS_HOME/jobs/paseo-notify-synthetic-failure/builds/1"
  grep -E "^(Paseo Notify HTTP|Finished:)" log
  test -s archive/jenkins-failure.png'
```

应同时看到 `Paseo Notify HTTP 201` 和 `Finished: FAILURE`。打开收件箱中的 `error` 事件，确认 PNG 显示预期值 PASS 和实际值 FAIL。验证后运行 `docker rm -f paseo-notify-jenkins`，清除此一次性容器及其中的凭据副本。

## 故障排查

- **Paseo Notify 返回 401：**确认已安装调用方文件并重新加载插件。curl 配置必须与该调用方匹配；不要输出或粘贴 Token。
- **附件被拒绝：**确认 `callers/jenkins.json` 中的 `policy.allowedAttachmentTypes` 包含 `image/png`，然后重新加载 Paseo Notify。
- **没有通知：**任务需要 `/run/secrets/jenkins.curl` 和非空截图。请在 30 秒等待时间结束前复制文件，并确认 Jenkins UID `1002` 可读取。
- **Chromium 无法启动：**请使用所附非 root 镜像及其浏览器依赖。此检查使用了 Chromium 默认启动选项。
