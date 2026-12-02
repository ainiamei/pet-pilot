#!/bin/zsh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR"

# Stop standalone v2.0 DesktopPet or previous PetPilot instance so pets don't overlap
pkill -x "DesktopPet" 2>/dev/null || true
pkill -f "pet-pilot/node_modules/electron" 2>/dev/null || true
sleep 0.2

if [[ ! -f "$SCRIPT_DIR/resources/bin/mac-driver" || "$SCRIPT_DIR/drivers-native/mac/mac-driver.swift" -nt "$SCRIPT_DIR/resources/bin/mac-driver" ]]; then
  npm run build:mac-driver
fi

npm run build
open -n -a "$SCRIPT_DIR/node_modules/electron/dist/Electron.app" --args "$SCRIPT_DIR"
echo "🐾 PetPilot (灵爪超级个人助手) 已启动！"
echo "   - 桌面右下角：具身桌面宠物伴侣（支持 Option+单击 或 Option+Space 唤醒、拖入文件投喂、举牌审批）"
echo "   - 主窗口：类 Codex 全能工作台（支持终端、文件读写、三级混合 Computer Use 屏幕操控与视觉回放）"
