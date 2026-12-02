#!/bin/zsh
set -euo pipefail

pkill -f "pet-pilot/.local-app/PetPilot.app" 2>/dev/null || pkill -f "pet-pilot/node_modules/electron" 2>/dev/null || pkill -x "PetPilot" 2>/dev/null || true
echo "👋 PetPilot 已退出。"
