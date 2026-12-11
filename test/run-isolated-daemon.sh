#!/usr/bin/env bash
set -euo pipefail

PASEO_HOME="$(mktemp -d /tmp/paseo-notify-ci.XXXXXX)"
export PASEO_NOTIFY_TEST_HOME="$PASEO_HOME"
export PASEO_NOTIFY_TEST_CLI_VERSION="${PASEO_NOTIFY_TEST_CLI_VERSION:-0.20.3}"
export PASEO_NOTIFY_TEST_ENDPOINT="${PASEO_NOTIFY_TEST_ENDPOINT:-127.0.0.1:16767}"
cleanup() {
  paseo daemon stop --home "$PASEO_HOME" >/dev/null 2>&1 || true
  rm -rf -- "$PASEO_HOME"
}
trap cleanup EXIT

paseo() {
  npm exec --yes --package "@getpaseo/cli@$PASEO_NOTIFY_TEST_CLI_VERSION" -- paseo "$@"
}

paseo --version
paseo daemon config set daemon.listen "$PASEO_NOTIFY_TEST_ENDPOINT" --home "$PASEO_HOME"
paseo daemon config set daemon.relay.enabled false --home "$PASEO_HOME"
paseo daemon config set pluginsEnabled true --home "$PASEO_HOME"

export PASEO_NOTIFY_FIXTURE_TOKEN="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("base64url"))')"
node --input-type=module <<'NODE'
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const home = process.env.PASEO_NOTIFY_TEST_HOME;
const directory = join(home, "paseo-notify");
mkdirSync(directory, { recursive: true, mode: 0o700 });
writeFileSync(join(directory, "config.json"), JSON.stringify({
  socketPath: join(directory, "submit.sock"),
  tokens: { fixture: process.env.PASEO_NOTIFY_FIXTURE_TOKEN },
}), { mode: 0o600 });
NODE
unset PASEO_NOTIFY_FIXTURE_TOKEN

package_file="$(npm pack --loglevel=error --ignore-scripts --pack-destination "$PASEO_HOME")"
tar -xzf "$PASEO_HOME/$package_file" -C "$PASEO_HOME"
paseo daemon start --home "$PASEO_HOME" --timeout 60
paseo plugin install "$PASEO_HOME/package" --home "$PASEO_HOME"
PASEO_NOTIFY_TEST_HOME="$PASEO_HOME" npm run test:daemon
