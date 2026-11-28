#!/usr/bin/env bash
# Captures a screenshot of every clickview page with headless Chrome (no
# Playwright or npm needed). Expects `make demo` running.
#
#   scripts/screenshots.sh [base-url] [out-dir]
set -euo pipefail

BASE=${1:-http://127.0.0.1:8090}
OUT=${2:-$(cd "$(dirname "$0")/.." && pwd)/docs/screenshots}
CLUSTER=${CLUSTER:-demo}
CHROME=${CHROME:-}
if [ -z "$CHROME" ]; then
  for c in "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" google-chrome chromium chromium-browser; do
    if [ -x "$c" ] || command -v "$c" >/dev/null 2>&1; then CHROME=$c; break; fi
  done
fi
[ -n "$CHROME" ] || { echo "Chrome/Chromium not found; set CHROME=/path/to/chrome"; exit 1; }
mkdir -p "$OUT"

shot() { # name page [height]
  "$CHROME" --headless=new --disable-gpu --hide-scrollbars --force-dark-mode --window-size=1500,"${3:-950}" \
    --virtual-time-budget=8000 --screenshot="$OUT/$1.png" "$BASE/#/$CLUSTER/$2" >/dev/null 2>&1
  echo "$OUT/$1.png"
}

shot 01-overview overview 1150
shot 02-nodes nodes 700
shot 03-tables tables 800
shot 04-columns columns 1000
shot 05-parts parts 800
shot 06-replication replication 1000
shot 07-queries queries 800
shot 08-merges merges 900
shot 09-querylog querylog 950
shot 10-querylog-top "querylog?view=top" 950
shot 11-console console 1000
shot 12-settings settings 900
shot 13-ttl ttl 820
shot 14-ttl-table "ttl?table=otel.otel_logs" 1100
