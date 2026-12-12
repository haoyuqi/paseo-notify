# Paseo Notify

[English](README.md)

你可以通过 Paseo Notify 的本机 API 向已配对的 Paseo 设备发送自定义通知。点开通知，就能看到完整正文、消息来源和事件发生时间。如果通知带有对话入口，你还可以确认开启 Agent 对话，直接讨论这条消息。

## 在运行 Paseo 的主机上安装

准备好运行中的 Paseo daemon（0.20.3 或更高版本），启用插件，配对设备并允许接收通知。下面的命令需要 Node.js 22.18 或更高版本和 curl。

用运行 daemon 的账号进入 Paseo Notify 源码根目录。如果实例目录与默认的 `~/.paseo` 不同，先把 `PASEO_HOME` 设为实际的绝对路径。

首次安装时，下面的命令会创建只有当前用户能读写的配置文件，并为名叫 `backup` 的调用方生成随机令牌。已有配置时可跳过创建步骤，发送示例中的 `backup` 也要换成自己的调用方名称。

```sh
export PASEO_HOME="${PASEO_HOME:-$HOME/.paseo}"
node --input-type=module <<'JS'
import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const dir = join(process.env.PASEO_HOME, 'paseo-notify');
mkdirSync(dir, { recursive: true, mode: 0o700 });
const tokens = { backup: randomBytes(32).toString('base64url') };
writeFileSync(join(dir, 'config.json'), JSON.stringify({ tokens }, null, 2), {
  flag: 'wx', mode: 0o600
});
JS

paseo plugin install "$PWD" --home "$PASEO_HOME"
```

## 发一条测试通知

在同一个终端里运行下面的例子。脚本通过本机 Unix socket 提交消息。如果你在另一台电脑上，也可以先用 SSH 登录这台主机再执行。

```sh
NOTIFY_DIR="$PASEO_HOME/paseo-notify"
NOTIFY_TOKEN=$(node -p 'require(process.argv[1]).tokens.backup' "$NOTIFY_DIR/config.json")
NOTIFY_URL=http://localhost/v1/notifications

notify() {
  printf 'Authorization: Bearer %s\n' "$NOTIFY_TOKEN" |
    curl --silent --show-error --write-out '\nHTTP %{http_code}\n' --unix-socket "$NOTIFY_DIR/submit.sock" \
      --header @- --header 'Content-Type: application/json' "$@"
}

EVENT_KEY=$(node -p 'require("node:crypto").randomUUID()')
PAYLOAD=$(cat <<JSON
{
  "eventKey": "$EVENT_KEY",
  "source": "backup",
  "title": "Backup failed",
  "body": "The database backup stopped because the disk is full.",
  "severity": "error"
}
JSON
)
notify "$NOTIFY_URL" --data "$PAYLOAD"
```

提交成功会返回 HTTP `201` 和通知的 `id`。在设备上点开这条通知，再把下面的 `NOTIFICATION_ID` 换成刚才收到的 `id`，就能查到首次打开时间。

```sh
notify "$NOTIFY_URL/NOTIFICATION_ID"
```

| 状态 | 含义 |
| --- | --- |
| `accepted` | Paseo 在 `acceptedAt` 接受了发送请求。设备是否收到提醒仍未知。 |
| `opened` | 客户端已上报打开操作，`openedAt` 记录首次打开时间。 |
| `failed` | 事件已保存，插件尚未确认 Paseo 接受了请求。 |

### 发送失败后怎么重试

如果收到 `503 delivery_failed`，或连接中断没拿到响应，再执行一次 `notify "$NOTIFY_URL" --data "$PAYLOAD"`。插件只在调用方重试时补发。用同一调用方和同一个 `eventKey` 重试，插件会发送最初保存的消息。已经接受或打开的通知会直接返回原来的 ID 和当前状态。

接入定时任务时，可以把每次运行的任务编号用作 `eventKey`。本次任务重试时沿用这个编号，下一次运行再换新编号。

## 点开通知后开始对话

默认情况下，点开通知会看到正文、来源、级别和本地时间。要让通知提供对话入口，在 `$PASEO_HOME/paseo-notify/config.json` 中添加下面的 `conversation` 字段，与 `tokens` 同级。把示例路径换成主机上已有的工作目录，模型换成当前实例可用的模型。

```json
{
  "conversation": {
    "cwd": "/srv/backups",
    "provider": "codex/gpt-5.5"
  }
}
```

保存后重载插件。

```sh
paseo plugin reload paseo-notify --home "$PASEO_HOME"
```

发送一条**新通知**，在请求中加入 `"clickBehavior": "conversation"`。点开后选择 **Confirm and start**，Paseo 才会把事件来源、发生时间和正文发给所选模型提供方。选择 **Cancel** 可以先看详情，稍后再点 **Start conversation**。对话创建后，再次点开这条通知就会回到同一个对话。

如果需要为不同事件指定工作区或模型，参见[项目别名、模型和可选参数配置](docs/code-map.md#state-and-configuration)。

## 接入自己的脚本

使用 Bearer 令牌向 `POST /v1/notifications` 提交 JSON，再用同一调用方的令牌请求 `GET /v1/notifications/{id}` 查询状态。每个调用方使用独立的令牌。令牌无效时返回 `401`，通知不存在或属于其他调用方时返回 `404`。

| 字段 | 填写方式 |
| --- | --- |
| `eventKey`、`source` | 必填。事件唯一标识和上报服务名称，各最多 128 个字符。 |
| `title`、`body` | 必填。标题最多 160 个字符，正文最多 32,768 个字符。 |
| `severity` | 默认 `info`，也可选 `warning`、`error` 或 `critical`。 |
| `occurredAt` | 带时区的 ISO 8601 时间，省略时使用提交时间。 |
| `sensitive` | 设为 `true` 时，推送只显示通用提示。默认显示标题和正文前 120 个字符。 |
| `clickBehavior` | 默认 `details`，也可选 `conversation`。 |
| `conversation` | 对话模式下可指定 `project`、`provider`、`modeId` 和 `thinkingOptionId`，可选值由服务端配置决定。 |
| `attachments` | 最多两个附件，每个对象包含 `name`、`mime` 和 `base64`。支持 PNG、JPEG 和 PDF，每个文件最多 4 MiB。仅网页版支持预览 PDF。 |

字段格式有误或对话配置不可用时返回 `400`。整个 JSON 请求体超过 12 MiB 时返回 `413`。

完整正文和附件保存在主机的 `$PASEO_HOME/paseo-notify/` 目录。已配对的客户端也能查看敏感通知的详情。事件从 Paseo 首次接受时起默认保留 30 天，可在 `config.json` 中把 `retentionDays` 设为 1 到 365 的整数。尚未被接受的事件会继续保留，方便重试。
