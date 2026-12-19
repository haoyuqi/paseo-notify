#!/usr/bin/env bash
set -euo pipefail
# Build the upstream client without signing or provisioning a physical device.
cd .paseo-client
export ONNXRUNTIME_NODE_INSTALL=skip APP_VARIANT=production
npm ci --no-fund --no-audit
npm run build:app-deps
cd packages/app
npx expo prebuild --platform ios --no-install
(cd ios && pod install)
device=$(xcrun simctl list devices available -j | jq -r '[.devices[][] | select(.name | startswith("iPhone"))][0].udid')
test "$device" != null
xcrun simctl boot "$device"
xcrun simctl bootstatus "$device" -b
xcodebuild -quiet -workspace ios/Paseo.xcworkspace -scheme Paseo -configuration Release \
  -destination "platform=iOS Simulator,id=$device" -derivedDataPath "$RUNNER_TEMP/DerivedData" \
  CODE_SIGNING_ALLOWED=NO ONLY_ACTIVE_ARCH=YES build
xcrun simctl install "$device" "$RUNNER_TEMP/DerivedData/Build/Products/Release-iphonesimulator/Paseo.app"
