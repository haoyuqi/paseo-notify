# Jenkins

**English** · [简体中文](README.zh-CN.md)

## Scenario

This example runs a Jenkins Freestyle job that opens a generated failure page in Chromium with Playwright, deliberately fails an assertion, and sends the resulting PNG to Paseo Notify. Jenkins archives the same `jenkins-failure.png` artifact. The build result is expected to be `FAILURE`.

The example uses a synthetic page and event. It does not need a Jenkins Pipeline plugin or a project, model, or conversation override.

## Prerequisites

Use Docker BuildKit, npm and a private network that can reach the plugin. Tested with Jenkins 2.580.3, Java 21 and Playwright 1.61.1. Use a disposable container. Jenkins skips the setup wizard and listens on container loopback only. Keep ports private and use fresh Jenkins state.

## Configure Paseo Notify

Read the [shared setup](../README.md#set-up-one-caller). Run these commands once from the repository root on the daemon host.

```sh
node examples/setup.mjs jenkins
paseo plugin reload paseo-notify
```

The server [caller.json](caller.json) allows only PNG attachments. Give the job only `jenkins.curl`.

## Configure the caller

Run from the repository root. Replace `private-network-name` with the isolated network where the plugin is reachable at `http://notify:6766/v1/notifications`. Download the matching packages first. The image installs them offline.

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

After the build succeeds, run this block together on the Docker host with the caller credential. The job starts automatically and waits up to 30 seconds for the credential.

```sh
notify_dir="${PASEO_HOME:-$HOME/.paseo}/paseo-notify"
docker create --name paseo-notify-jenkins --network private-network-name paseo-notify-jenkins:local
docker cp "$notify_dir/jenkins.curl" paseo-notify-jenkins:/run/secrets/jenkins.curl
docker start paseo-notify-jenkins
docker exec --user root paseo-notify-jenkins sh -ec '
  chmod 600 /run/secrets/jenkins.curl
  chown jenkins:jenkins /run/secrets/jenkins.curl'
```

## Verify

After the first build finishes, check the notification response, job result and archived screenshot.

```sh
docker exec paseo-notify-jenkins sh -ec '
  cd "$JENKINS_HOME/jobs/paseo-notify-synthetic-failure/builds/1"
  grep -E "^(Paseo Notify HTTP|Finished:)" log
  test -s archive/jenkins-failure.png'
```

Look for both `Paseo Notify HTTP 201` and `Finished: FAILURE`. Open the Inbox error event and check that the PNG shows expected PASS and observed FAIL. After verification, run `docker rm -f paseo-notify-jenkins` to remove this disposable container and its credential copy.

## Troubleshooting

- **401 from Paseo Notify:** confirm the caller file was installed and the plugin reloaded. Keep the generated curl config matched to that caller; do not print or paste the token.
- **Attachment rejected:** confirm `policy.allowedAttachmentTypes` contains `image/png` in `callers/jenkins.json`, then reload Paseo Notify.
- **No notification:** the job requires `/run/secrets/jenkins.curl` and a non-empty screenshot. Copy the file before the 30-second wait expires and check that Jenkins UID `1002` can read it.
- **Chromium cannot start:** use the supplied non-root image and its installed browser dependencies. The check was run with Chromium's default launch options.
