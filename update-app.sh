#!/bin/bash
# Fast in-place update of the installed app's core modules.
# Use a full `pnpm tauri build` for binary/engine/Info.plist changes.
set -euo pipefail

APP="/Applications/Cortex.app"
BINARY="src-tauri/target/release/cortex"

if [ ! -f "$APP/Contents/Info.plist" ] || [ ! -d "$APP/Contents/Resources/resources/core" ]; then
  echo "未找到完整的 $APP；请先执行完整打包，而不是用本脚本创建假 App。" >&2
  exit 1
fi
if [ ! -f "$BINARY" ]; then
  echo "未找到构建产物 $BINARY；请先执行 pnpm tauri build。" >&2
  exit 1
fi

echo "Updating $APP ..."
# Backup the binary before replacing it.
cp -f "$APP/Contents/MacOS/cortex" "$APP/Contents/MacOS/cortex.bak" 2>/dev/null || true
cp -f "$BINARY" "$APP/Contents/MacOS/cortex"

# lib.rs reads Resources/resources/core. Copy every local core module,
# including output-gate.mjs and the run-*.mjs engine modules.
CORE_DIR="$APP/Contents/Resources/resources/core"
mkdir -p "$CORE_DIR"
cp -f server/*.mjs "$CORE_DIR/"

# Keep the legacy path in sync for older builds that still read it.
LEGACY_CORE_DIR="$APP/Contents/Resources/core"
mkdir -p "$LEGACY_CORE_DIR"
cp -f server/*.mjs "$LEGACY_CORE_DIR/"

if ! codesign --force --deep --sign - "$APP"; then
  echo "codesign 失败。请先退出 Cortex 后重试，或执行完整重新打包。" >&2
  exit 1
fi
xattr -cr "$APP" 2>/dev/null || true

echo "Core modules updated:"
ls -1 "$CORE_DIR"/*.mjs
echo "提示：本次未更新 engine/扩展/独立 Node/Info.plist；这些变化请用完整 tauri build。"
