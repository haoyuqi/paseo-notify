# Jenkins failure screenshot

[All examples](README.md) · [简体中文](jenkins.zh-CN.md)

## Scenario

An intermittent browser test fails. The on-call engineer needs the build number in the push and a screenshot of the failing page in the Inbox.

## Example request

[Caller setup](README.md#connect-a-caller) · [Full response example](README.md#what-the-caller-receives)

1. Use the [screenshot configuration](callers/jenkins.json). Bind the private curl file as a Jenkins Secret file named `NOTIFY_CURL` and set `NOTIFY_URL`. The build node needs Node.js and curl.
2. Configure the test to save a sanitized `failure.png` in the workspace on failure. Start each build with a clean workspace to avoid sending a stale screenshot.
3. In the Freestyle job’s **Execute shell** step, replace the original test line with this block, substituting your test command for `npm test`. Read the screenshot before workspace cleanup.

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

## Test and verify

Fail an assertion on a test branch. For build 42, a successful submission returns `201 Created` with `status: accepted`. The build still exits with the test failure code. Expect this push.

> **Build #42 failed**
>
> Browser test failed. See screenshot.

Open **Build #42 failed** to view the original image on the `error` event. A passing test or a missing screenshot skips submission.
