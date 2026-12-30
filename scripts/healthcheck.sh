#!/usr/bin/env bash
# 探活脚本（可 cron 每 5 分钟跑一次，失败返回非 0 便于接告警）
set -euo pipefail
cd "$(dirname "$0")/.."
PORT="$(grep -E '^SERVER_PORT=' .env 2>/dev/null | cut -d= -f2- || true)"
URL="${1:-http://127.0.0.1:${PORT:-8080}/health}"
code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 8 "$URL" || true)
if [[ "$code" == "200" ]]; then
  echo "$(date '+%F %T') OK $URL"
else
  echo "$(date '+%F %T') FAIL $URL (http=$code)" >&2
  exit 1
fi