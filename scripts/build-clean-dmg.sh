#!/bin/bash
# Build the single distributable macOS DMG for Cortex. The .app bundle contains
# only Cortex code, engine, Node runtime and built-in tooling. User credentials,
# models, chats, caches and user-installed skills live in ~/.cortex and are
# never copied in.
#
# This is the only release entry point. It uses the unqualified
# src-tauri/tauri.conf.json; the verified Cortex runtime is passed through the
# inherited environment:
#
#   CORTEX_RUNTIME_ROOT   required verified Cortex runtime root
#   CORTEX_NODE_ARCHIVE   optional pre-downloaded Node tarball (sha256 checked)
#   CORTEX_DMG_OUT        optional absolute DMG output path
#
# Usage:
#   CORTEX_RUNTIME_ROOT=/abs/cortex-runtime [CORTEX_NODE_ARCHIVE=/abs/node.tgz] \
#     scripts/build-clean-dmg.sh [arm64|x64]
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

VERSION="$(node -p "require('./package.json').version")"

if [ -z "${CORTEX_RUNTIME_ROOT:-}" ]; then
  echo "[dmg] CORTEX_RUNTIME_ROOT must point at the verified Cortex runtime root" >&2
  exit 1
fi
export CORTEX_RUNTIME_ROOT
if [ -n "${CORTEX_NODE_ARCHIVE:-}" ]; then
  export CORTEX_NODE_ARCHIVE
fi

BUILD_ARCH="${1:-$(uname -m)}"
case "$BUILD_ARCH" in
  arm64|aarch64)
    ARCH="arm64"
    ARCH_LABEL="Apple Silicon（M 系列）"
    TARGET="aarch64-apple-darwin"
    LIPO_ARCH="arm64"
    ;;
  x64|x86_64|amd64)
    ARCH="x64"
    ARCH_LABEL="Intel"
    TARGET="x86_64-apple-darwin"
    LIPO_ARCH="x86_64"
    ;;
  *)
    echo "[dmg] unsupported architecture: $BUILD_ARCH (use arm64 or x64)" >&2
    exit 1
    ;;
esac
export CORTEX_TARGET_ARCH="$ARCH"

# Keep Cargo and the Tauri CLI on the same resolved target directory.
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$ROOT/src-tauri/target}"
if [[ "$CARGO_TARGET_DIR" != /* ]]; then
  CARGO_TARGET_DIR="$ROOT/$CARGO_TARGET_DIR"
  export CARGO_TARGET_DIR
fi
TARGET_DIR="$CARGO_TARGET_DIR/$TARGET/release"
APP="$TARGET_DIR/bundle/macos/Cortex.app"
OUT="${CORTEX_DMG_OUT:-$ROOT/release/Cortex-${VERSION}-macOS-${ARCH}.dmg}"
if [[ -n "${CORTEX_DMG_OUT:-}" && "$CORTEX_DMG_OUT" != /* ]]; then
  echo "[dmg] CORTEX_DMG_OUT must be an absolute path" >&2
  exit 1
fi
if [[ -e "$OUT" || -L "$OUT" ]]; then
  echo "[dmg] refusing to overwrite existing artifact: $OUT" >&2
  echo "[dmg] move it away or set CORTEX_DMG_OUT to a new absolute path" >&2
  exit 1
fi

STAGE="$(mktemp -d "${TMPDIR:-/tmp}/cortex-dmg-stage.XXXXXX")"
DMG_WORK=""
cleanup() {
  rm -rf "$STAGE"
  if [[ -n "$DMG_WORK" ]]; then
    rm -rf "$DMG_WORK"
  fi
}
trap cleanup EXIT

echo "[dmg] building Cortex.app (${ARCH})..."
PATH="$HOME/.cargo/bin:/opt/homebrew/bin:/usr/local/bin:$PATH" pnpm tauri build --target "$TARGET"

echo "[dmg] verifying architecture..."
APP_BIN_ARCHS="$(lipo -archs "$APP/Contents/MacOS/cortex")"
NODE_ARCHS="$(lipo -archs "$APP/Contents/Resources/resources/node")"
if [[ " $APP_BIN_ARCHS " != *" $LIPO_ARCH "* ]] || [[ " $NODE_ARCHS " != *" $LIPO_ARCH "* ]]; then
  echo "[dmg] architecture mismatch: app=$APP_BIN_ARCHS node=$NODE_ARCHS expected=$LIPO_ARCH" >&2
  exit 1
fi
echo "[dmg] app arch: $APP_BIN_ARCHS; node arch: $NODE_ARCHS"

echo "[dmg] staging..."
ditto "$APP" "$STAGE/Cortex.app"
ln -s /Applications "$STAGE/Applications"
find "$STAGE" -name '.DS_Store' -delete
xattr -cr "$STAGE/Cortex.app" 2>/dev/null || true
codesign --force --sign - --timestamp=none "$STAGE/Cortex.app"
codesign --verify --deep --strict --verbose=2 "$STAGE/Cortex.app"

cat > "$STAGE/使用说明.txt" <<TXT
Cortex $VERSION · macOS $ARCH_LABEL

要求 macOS 13.5 或更新版本。Node 和 Cortex Core 已随应用提供。

安装：把 Cortex.app 拖到 Applications 文件夹，再从该文件夹打开。

首次打开：此安装包为临时签名构建。确认来源可信后，如被 macOS 阻止，可前往
「系统设置 → 隐私与安全性 → 仍要打开」。能否继续由接收电脑的安全策略决定。

首次使用：在「设置 → 模型」添加你自己的模型和 API Key。如需使用外部 Agent，
在接收电脑上安装对应 CLI，再从「设置 → 外部 Agent」扫描和添加。
模型凭据、聊天、项目路径和外部 Agent 配置属于每台电脑上的用户数据。

内置能力：破甲规则、红队工具与 23 个技能、作战台数据接口、富江人格、子智能体
全部随包提供，开箱即用，无需另装插件。安装包不含任何 API Key、会话或缓存数据。
TXT

echo "[dmg] creating $OUT"
mkdir -p "$(dirname "$OUT")"
DMG_WORK="$(mktemp -d "$(dirname "$OUT")/.cortex-dmg.XXXXXX")"
hdiutil create -volname "Cortex" -srcfolder "$STAGE" -format UDZO "$DMG_WORK/Cortex.dmg"
hdiutil verify "$DMG_WORK/Cortex.dmg"
ln "$DMG_WORK/Cortex.dmg" "$OUT"
echo "[dmg] done: $OUT"
