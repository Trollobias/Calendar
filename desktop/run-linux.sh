#!/usr/bin/env bash
# ==============================================================================
# Calendar Filler & Sorter - Local Linux Desktop Launcher
# Runs everything 100% locally on your Linux machine (No external servers needed).
# Stores database locally in: ~/.local/share/calendar-sorter/calendar-sorter.db
# ==============================================================================
set -e

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$DIR"

# Ensure local XDG data directory exists for local SQLite database
DATA_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/calendar-sorter"
mkdir -p "$DATA_DIR"
export SQLITE_DB_PATH="$DATA_DIR/calendar-sorter.db"
export PORT="${PORT:-3344}"
export NODE_ENV="production"

echo "=== Starting Calendar Filler & Sorter (Local Desktop Mode) ==="
echo "Project root: $DIR"
echo "Local SQLite database: $SQLITE_DB_PATH"
echo "Local server: http://127.0.0.1:$PORT"

# Free port if already in use by a previous background instance
if command -v fuser >/dev/null 2>&1; then
  fuser -k "${PORT}/tcp" 2>/dev/null || true
elif command -v lsof >/dev/null 2>&1; then
  lsof -ti :"${PORT}" | xargs kill -9 2>/dev/null || true
fi
sleep 0.2

# 1. Automatically install dependencies if node_modules is missing
if [ ! -d "node_modules" ]; then
  echo "First run detected: Installing project dependencies..."
  npm install
fi

# 2. Ensure production bundle is built
if [ ! -f "dist/index.html" ]; then
  echo "Building client assets (npm run build)..."
  npm run build
fi

# 3. Start local Node engine in background
if [ -f "./node_modules/.bin/tsx" ]; then
  ./node_modules/.bin/tsx server.ts &
else
  npx tsx server.ts &
fi
SERVER_PID=$!

# Trap SIGINT / SIGTERM / EXIT to clean up background server process
cleanup() {
  echo "Shutting down local server (PID: $SERVER_PID)..."
  kill $SERVER_PID 2>/dev/null || true
  exit 0
}
trap cleanup SIGINT SIGTERM EXIT

# 4. Wait until local server responds on health check
echo "Waiting for local engine..."
ENGINE_READY=0
for i in $(seq 1 30); do
  if curl -s "http://127.0.0.1:$PORT/api/health" > /dev/null 2>&1; then
    echo "Local engine ready!"
    ENGINE_READY=1
    break
  fi
  sleep 0.3
done

if [ "$ENGINE_READY" -ne 1 ]; then
  echo "Error: Local backend engine failed to start. Check terminal output above."
  exit 1
fi

# 5. Launch standalone window using available desktop browser or app wrapper
URL="http://127.0.0.1:$PORT"

if command -v electron >/dev/null 2>&1; then
  echo "Opening native Electron window..."
  electron desktop/main.cjs
elif command -v brave-browser >/dev/null 2>&1; then
  echo "Opening standalone Brave application window..."
  brave-browser --app="$URL"
elif command -v google-chrome >/dev/null 2>&1; then
  echo "Opening standalone Chrome application window..."
  google-chrome --app="$URL"
elif command -v chromium >/dev/null 2>&1; then
  echo "Opening standalone Chromium application window..."
  chromium --app="$URL"
elif command -v xdg-open >/dev/null 2>&1; then
  echo "Opening in default browser..."
  xdg-open "$URL"
else
  echo "Application ready at: $URL"
fi

# Wait for server process
wait $SERVER_PID
