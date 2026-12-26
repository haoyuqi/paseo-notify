# Jenkins 发送失败截图

[全部示例](README.zh-CN.md) · [English](jenkins.md)

## 示例场景

浏览器回归测试偶尔失败。值班人员希望从推送知道哪次构建失败，打开通知就能看到出错时的页面。

## 调用示例

[调用方配置步骤](README.zh-CN.md#接入一个调用方) · [完整响应示例](README.zh-CN.md#调用方收到什么)

1. 使用[截图配置](callers/jenkins.json)。在 Jenkins 中把私有 curl 文件作为 Secret file 绑定到 `NOTIFY_CURL`，并设置 `NOTIFY_URL`。构建节点需要 Node.js 和 curl。
2. 让测试在失败时把脱敏截图写到当前工作区的 `failure.png`。每次构建使用干净的工作区，避免发送上次的截图。
3. 在 Freestyle 项目的 **Execute shell** 中，用下面的代码替换原测试命令。将 `npm test` 换成实际命令，截图要在清理工作区前读取。

```sh
notify() {
  curl -fsS --max-time 30 -K "$NOTIFY_CURL" -H 'Content-Type: application/json' --data-binary @- "$NOTIFY_URL"
}

rc=0
npm test || rc=$?
if [ "$rc" -ne 0 ] && [ -s failure.png ]; then
  node <<'JS' | notify || echo "Screenshot notification failed" >&2
const base64 = require('node:fs').readFileSync('failure.png', 'base64');
console.log(JSON.stringify({
  title: "Build #" + process.env.BUILD_NUMBER + " failed",
  body: "Browser test failed. See screenshot.",
  attachments: [{name: "failure.png", mime: "image/png", base64}]
}));
JS
fi
exit "$rc"
```

## 试发与结果

在测试分支让一次断言失败。以第 42 次构建为例，提交成功返回 `201 Created` 和 `status: accepted`，构建仍以测试的失败码退出。系统推送如下。

> **Build #42 failed**
>
> Browser test failed. See screenshot.

打开 **Build #42 failed**，在这条 `error` 通知中查看原图。测试通过或未产生截图时，脚本跳过提交。
