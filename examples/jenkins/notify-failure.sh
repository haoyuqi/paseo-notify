#!/bin/sh
set -eu

test -r /run/secrets/jenkins.curl
test -s "$WORKSPACE/jenkins-failure.png"

node - <<'NODE' | curl --fail-with-body --silent --show-error \
  --config /run/secrets/jenkins.curl \
  --request POST http://notify:6766/v1/notifications \
  --header 'Content-Type: application/json' \
  --data-binary @- \
  --output /dev/null --write-out 'Paseo Notify HTTP %{http_code}\n'
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const screenshot = fs.readFileSync(`${process.env.WORKSPACE}/jenkins-failure.png`);
process.stdout.write(JSON.stringify({
  eventKey: `jenkins-${randomUUID()}`,
  title: 'Synthetic Jenkins browser check failed',
  body: `Jenkins build ${process.env.BUILD_NUMBER} failed its synthetic Playwright assertion. The real Chromium failure screenshot is attached.`,
  severity: 'error',
  attachments: [{ name: 'jenkins-failure.png', mime: 'image/png', base64: screenshot.toString('base64') }],
}));
NODE
