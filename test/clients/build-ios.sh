#!/usr/bin/env bash
set -euo pipefail

# Build the pinned upstream app once. The plugin itself is always installed
# into a fresh daemon, never baked into the cached simulator application.
cd .paseo-client
export ONNXRUNTIME_NODE_INSTALL=skip APP_VARIANT=production
npm ci --no-fund --no-audit
npm run build:app-deps
cd packages/app
npx expo prebuild --platform ios --no-install
(cd ios && pod install)
# Xcode doesn't automatically inherit the shell's Node heap settings.
cat >>ios/.xcode.env.local <<'ENV'

export NODE_OPTIONS=--max-old-space-size=6144
export EXTRA_PACKAGER_ARGS="--max-workers 2"
ENV
xcodebuild -quiet -workspace ios/Paseo.xcworkspace -scheme Paseo -configuration Release \
  -destination 'generic/platform=iOS Simulator' -derivedDataPath "$RUNNER_TEMP/DerivedData" \
  ARCHS="$(uname -m)" CODE_SIGNING_ALLOWED=NO build
cp -R "$RUNNER_TEMP/DerivedData/Build/Products/Release-iphonesimulator/Paseo.app" "$RUNNER_TEMP/Paseo.app"
