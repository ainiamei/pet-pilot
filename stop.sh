#!/bin/zsh
set -euo pipefail

pkill -f "pet-pilot/.local-app/(Intovo|PetPilot)\.app" 2>/dev/null || pkill -f "pet-pilot/node_modules/electron" 2>/dev/null || pkill -x "Intovo" 2>/dev/null || true
echo "👋 Intovo 已退出。"
