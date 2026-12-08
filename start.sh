#!/bin/zsh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR"

# Stop standalone DesktopPet or previous PetPilot instance cleanly so Dock stays single-instance
pkill -x "DesktopPet" 2>/dev/null || true
pkill -f "/Applications/PetPilot.app/Contents/MacOS" 2>/dev/null || true
pkill -f "pet-pilot/.local-app/PetPilot.app" 2>/dev/null || true
pkill -f "pet-pilot/node_modules/electron" 2>/dev/null || true
sleep 0.25

node "$SCRIPT_DIR/build/prepare-dev.cjs"
npm run build

# Prefer single canonical /Applications/PetPilot.app (preserves macOS TCC Accessibility & Screen Recording permissions permanently!)
CANONICAL_APP="/Applications/PetPilot.app"
USER_DATA_DIR="$HOME/Library/Application Support/PetPilot"
if [[ -d "$CANONICAL_APP" ]]; then
  mkdir -p "$USER_DATA_DIR"
  printf '{\n  "workspaceRoot": "%s",\n  "updatedAt": %s000\n}\n' "$SCRIPT_DIR" "$(date +%s)" > "$USER_DATA_DIR/canonical-workspace.json"
  APP_BUNDLE="$CANONICAL_APP"
else
  APP_BUNDLE="$SCRIPT_DIR/.local-app/PetPilot.app"
  if [[ ! -d "$APP_BUNDLE" ]]; then
    APP_BUNDLE="$SCRIPT_DIR/node_modules/electron/dist/Electron.app"
  fi
fi

if [[ "$APP_BUNDLE" == "$CANONICAL_APP" && -f "$CANONICAL_APP/Contents/Resources/app/bootstrap.cjs" ]]; then
  open -a "$APP_BUNDLE"
else
  open -a "$APP_BUNDLE" --args "$SCRIPT_DIR"
fi

echo "🐾 PetPilot (灵爪超级个人助手) 已通过 [$APP_BUNDLE] 常驻 Dock 启动！"
echo "   - 固定单一签名路径：/Applications/PetPilot.app（系统隐私权限一次授权永久有效）"
echo "   - 桌面右下角：具身桌面宠物伴侣（Option+Space 快捷指令 / Option+V 离线语音 / Option+Q 划词）"
