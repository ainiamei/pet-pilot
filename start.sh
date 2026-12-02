#!/bin/zsh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR"

# Stop standalone DesktopPet or previous PetPilot instance cleanly so Dock stays single-instance
pkill -x "DesktopPet" 2>/dev/null || true
pkill -f "pet-pilot/.local-app/PetPilot.app" 2>/dev/null || true
pkill -f "pet-pilot/node_modules/electron" 2>/dev/null || true
sleep 0.25

node "$SCRIPT_DIR/build/prepare-dev.cjs"
npm run build

APP_BUNDLE="$SCRIPT_DIR/.local-app/PetPilot.app"
if [[ ! -d "$APP_BUNDLE" ]]; then
  APP_BUNDLE="$SCRIPT_DIR/node_modules/electron/dist/Electron.app"
fi

open -a "$APP_BUNDLE" --args "$SCRIPT_DIR"
echo "🐾 PetPilot (灵爪超级个人助手) 已常驻 Dock 启动！"
echo "   - 程序坞 (Dock)：专属星猫灵爪图标常驻高亮、支持右键菜单与状态角标"
echo "   - 桌面右下角：具身桌面宠物伴侣（Option+Space 快捷指令 / Option+V 离线语音 / Option+Q 划词）"
