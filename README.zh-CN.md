# Paseo Notify

[English](README.md)

通过 [Paseo](https://paseo.sh/) 发送你自己的通知。脚本、定时任务和服务通过本机 API 提交标题和正文，由 Paseo 把通知送到已配对的客户端。

点开通知即可阅读完整正文。调用方也可以为某条通知启用对话入口，你确认后，Paseo 会带着事件上下文开启 Agent 对话。

## 首次配置

以 daemon 用户身份在运行下方示例的终端中执行一次。请先确认 `PASEO_HOME` 指向目标实例。命令创建私有配置文件；若文件已存在，会停止写入。

```sh
export PASEO_HOME="${PASEO_HOME:-$HOME/.paseo}"
NOTIFY_TOKEN=$(node -p 'require("node:crypto").randomBytes(32).toString("base64url")')
NOTIFY_TOKEN="$NOTIFY_TOKEN" node --input-type=module <<'JS'
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const dir = join(process.env.PASEO_HOME, 'paseo-notify');
mkdirSync(dir, { recursive: true, mode: 0o700 });
writeFileSync(join(dir, 'config.json'), JSON.stringify({
  tokens: { backup: process.env.NOTIFY_TOKEN }
}), { flag: 'wx', mode: 0o600 });
JS
```

在目标 daemon 启用插件后，从发行版本的检出目录安装：

```sh
paseo plugin install "$PWD" --home "$PASEO_HOME"
```

## 发送自定义通知

### 发送第一条通知

在运行 Paseo 的主机上执行示例。先把 `NOTIFY_TOKEN` 设为你的调用令牌。如果 daemon 使用了自定义主目录或 socket 路径，将 `NOTIFY_SOCKET` 设为实际路径。

```sh
NOTIFY_SOCKET="${NOTIFY_SOCKET:-${PASEO_HOME:-$HOME/.paseo}/paseo-notify/submit.sock}"

notify() {
  curl --silent --show-error --fail-with-body --unix-socket "$NOTIFY_SOCKET" \
    --header "Authorization: Bearer $NOTIFY_TOKEN" "$@"
}
NOTIFY_URL=http://localhost/v1/notifications

EVENT_KEY=$(node -p 'require("node:crypto").randomUUID()')
PAYLOAD=$(cat <<JSON
{
  "eventKey": "$EVENT_KEY",
  "source": "backup-script",
  "title": "Backup failed",
  "body": "The nightly database backup exited with status 1.",
  "severity": "error"
}
JSON
)

RESPONSE=$(notify --header 'Content-Type: application/json' --data "$PAYLOAD" "$NOTIFY_URL")
printf '%s\n' "$RESPONSE"
NOTIFICATION_ID=$(printf '%s' "$RESPONSE" | node -p 'JSON.parse(require("node:fs").readFileSync(0, "utf8")).id')
```

### 重试与查询状态

POST 成功时返回 HTTP `201`，响应包含 `id`、`status`、`acceptedAt` 和 `openedAt`。在已配对设备上打开通知后，可以查询状态。下方第二条请求会重试原来的提交。

```sh
notify "$NOTIFY_URL/$NOTIFICATION_ID"
printf '\n'
notify --header 'Content-Type: application/json' --data "$PAYLOAD" "$NOTIFY_URL"
printf '\n'
```

接入脚本时，为同一事件使用固定的 `eventKey`，例如备份任务的运行 ID。如果 Paseo 未能接受发送请求，POST 返回 HTTP `503` 和 `delivery_failed`。调用方可以用原来的令牌和 `eventKey` 重试，仍发送首次提交的正文。如果通知已经被接受或打开，重试会返回原来的 ID 和状态。发送新通知时使用新键。查询状态时使用提交时的调用方令牌。

| 状态 | 含义 |
| --- | --- |
| `failed` | 事件已保存，尚未记录到 Paseo daemon 接受发送请求。 |
| `accepted` | Paseo daemon 已接受发送请求。此时尚无单台设备的收件确认。 |
| `opened` | 有 Paseo 客户端报告已打开事件。 |

### 请求字段与错误

每次提交都需要 `eventKey`、`source`、`title` 和 `body`。可选字段包括 `severity`（默认 `info`，也可选 `warning`、`error`、`critical`）、`occurredAt`（带时区的 ISO 8601 时间，默认使用服务器收到提交的时间）和 `sensitive`（默认 `false`）。令牌缺失或不正确时返回 `401`。查询不存在或属于其他调用方的 ID 时返回 `404`。

### 从通知开启 Agent 对话

默认的 `clickBehavior: "details"` 会打开通知详情。设置为 `clickBehavior: "conversation"` 时，点开通知会先显示确认界面。确认后，Paseo 会使用事件来源、发生时间和正文开启 Agent 对话。对话创建后，再次点开同一通知会回到已关联的对话。

下方示例使用 daemon 已允许的工作区别名和模型。如果 daemon 已配置默认工作区和模型，只传 `"clickBehavior": "conversation"` 即可省略 `conversation` 对象。

发送一条可开启对话的备份超时通知。

```sh
EVENT_KEY=$(node -p 'require("node:crypto").randomUUID()')
notify --header 'Content-Type: application/json' --data-binary @- "$NOTIFY_URL" <<JSON
{
  "eventKey": "$EVENT_KEY",
  "source": "backup-script",
  "title": "Backup timed out",
  "body": "The backup did not finish within 30 minutes.",
  "severity": "warning",
  "clickBehavior": "conversation",
  "conversation": {
    "project": "backups",
    "provider": "codex/gpt-5.5",
    "modeId": "standard",
    "thinkingOptionId": "medium"
  }
}
JSON
```

请求中的四项覆盖参数都可省略。省略整个 `conversation` 对象时使用服务器配置的默认值。

| 参数 | 默认值和校验 |
| --- | --- |
| `project` | 默认使用 `conversation.cwd`。显式传入时必须使用 `conversationOverrides.projects` 中的别名，且解析后的目录必须存在于 daemon 主机。 |
| `provider` | 默认使用 `conversation.provider`。显式传入的模型必须是默认模型或列在 `conversationOverrides.models` 中。 |
| `modeId` | 使用为默认模型配置的默认模式（如有）。显式传入时，必须匹配该默认模式或在所选模型的允许列表中。 |
| `thinkingOptionId` | 使用为默认模型配置的默认推理选项（如有）。显式传入时，必须匹配该默认选项或在所选模型的允许列表中。 |

省略模式或推理选项且插件没有适用的默认值时，由 Paseo 决定。传入未列出的项目或模型、不允许的选项、无法解析到存在的目录或模型，或在 `clickBehavior: "details"` 下传入对话选项，都会返回 HTTP `400` 和 `invalid_conversation_options`。字段格式错误会返回 `400` 和 `invalid_notification`。被拒绝的提交不会写入数据库，也不会发送通知。这些检查以插件配置为准，确认后创建对话仍需要 Paseo 能启动所选模型。

可以提交一个未配置的项目别名来验证参数检查。这条请求会返回 HTTP `400`。

```sh
EVENT_KEY=$(node -p 'require("node:crypto").randomUUID()')
notify --include --header 'Content-Type: application/json' --data-binary @- "$NOTIFY_URL" <<JSON
{
  "eventKey": "$EVENT_KEY",
  "source": "backup-script",
  "title": "Validation test",
  "body": "This request uses an unconfigured project alias.",
  "clickBehavior": "conversation",
  "conversation": { "project": "unknown-project" }
}
JSON
```

## 数据与隐私

- 完整正文和状态存放在 `$PASEO_HOME/paseo-notify/events.sqlite`。推送包含标题、简短正文预览和事件 ID。设置 `"sensitive": true` 可使用通用标题和预览。
- 确认开启对话后，事件上下文会发送给所选模型的提供方。
- 插件默认清理首次被 Paseo 接受已超过 30 天的事件。可在插件的 `config.json` 中将 `retentionDays` 设为 1 到 365 的整数，重载后生效。
- 请妥善保管调用方令牌。若找不到 socket，请确认 daemon 主目录，然后运行 `paseo plugin logs paseo-notify --home "$PASEO_HOME"` 查看日志。

[MIT 许可证](LICENSE)
