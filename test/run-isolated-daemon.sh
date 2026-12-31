#!/usr/bin/env bash
set -euo pipefail

PASEO_HOME="$(mktemp -d /tmp/paseo-notify-ci.XXXXXX)"
export PASEO_NOTIFY_TEST_HOME="$PASEO_HOME"
export PASEO_NOTIFY_TEST_CLI_VERSION="${PASEO_NOTIFY_TEST_CLI_VERSION:-0.20.3}"
export PASEO_NOTIFY_TEST_ENDPOINT="${PASEO_NOTIFY_TEST_ENDPOINT:-127.0.0.1:16767}"
export PASEO_NOTIFY_TEST_HTTP_PORT="${PASEO_NOTIFY_TEST_HTTP_PORT:-16766}"
cleanup() {
  paseo daemon stop --home "$PASEO_HOME" >/dev/null 2>&1 || true
  rm -rf -- "$PASEO_HOME"
}
trap cleanup EXIT

paseo() {
  npm exec --yes --package "@getpaseo/cli@$PASEO_NOTIFY_TEST_CLI_VERSION" -- paseo "$@"
}

case "${1:-daemon}" in
  daemon|web|desktop|android) ;;
  *) exit 2 ;;
esac
paseo --version
paseo daemon config set daemon.listen "$PASEO_NOTIFY_TEST_ENDPOINT" --home "$PASEO_HOME"
paseo daemon config set daemon.relay.enabled false --home "$PASEO_HOME"
paseo daemon config set pluginsEnabled true --home "$PASEO_HOME"

FIXTURE_TOKEN="$(node -e 'process.stdout.write("pn_fix001." + require("node:crypto").randomBytes(32).toString("base64url"))')"
PASEO_NOTIFY_FIXTURE_TOKEN="$FIXTURE_TOKEN" node --input-type=module <<'NODE'
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const home = process.env.PASEO_NOTIFY_TEST_HOME;
const token = process.env.PASEO_NOTIFY_FIXTURE_TOKEN;
const port = Number(process.env.PASEO_NOTIFY_TEST_HTTP_PORT ?? "16766");
const tokenHash = `sha256:${createHash("sha256").update(token, "utf8").digest("hex")}`;
const directory = join(home, "paseo-notify");
const callersDir = join(directory, "callers");
mkdirSync(directory, { recursive: true, mode: 0o700 });
mkdirSync(callersDir, { recursive: true, mode: 0o700 });
writeFileSync(join(directory, "config.json"), JSON.stringify({
  schemaVersion: 2,
  attachments: { allowedCategories: { image: ["png", "jpeg"], pdf: ["pdf"], text: ["log"] } },
  conversation: { cwd: home, provider: "fixture/model" },
  listen: { host: "127.0.0.1", port },
}), { mode: 0o600 });
writeFileSync(join(callersDir, "fixture.json"), JSON.stringify({
  schemaVersion: 2,
  keys: [{ id: "fix001", tokenHash }],
  policy: {
    allowedAttachmentCategories: { image: true, pdf: true, text: true },
    conversation: { enabled: true },
  },
  defaults: {
    tags: ["ci"],
  },
}), { mode: 0o600 });
NODE

package_file="$(npm pack --loglevel=error --ignore-scripts --pack-destination "$PASEO_HOME")"
tar -xzf "$PASEO_HOME/$package_file" -C "$PASEO_HOME"
cp package-lock.json "$PASEO_HOME/package/package-lock.json"
npm --prefix "$PASEO_HOME/package" ci --omit=dev --ignore-scripts --no-audit --no-fund --loglevel=error
if [[ "${1:-daemon}" != daemon ]]; then
  paseo daemon config set features.webUi.enabled true --home "$PASEO_HOME"
fi
paseo daemon start --home "$PASEO_HOME" --timeout 60
paseo plugin install "$PASEO_HOME/package" --home "$PASEO_HOME"
if [[ "${1:-daemon}" == daemon ]]; then
  PASEO_NOTIFY_FIXTURE_TOKEN="$FIXTURE_TOKEN" npm run test:daemon
else
  PASEO_NOTIFY_FIXTURE_TOKEN="$FIXTURE_TOKEN" node test/clients/seed.mjs
  case "$1" in
    web|desktop) node test/clients/screens.mjs "$1" ;;
    android) bash test/clients/mobile.sh "$1" ;;
  esac
fi
