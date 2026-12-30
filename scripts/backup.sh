#!/usr/bin/env bash
# 备份 data/（含 SQLite 数据库），保留最近 7 份
# 建议 cron：0 3 * * * cd ~/ai-gateway && bash scripts/backup.sh >> backups/backup.log 2>&1
set -euo pipefail
cd "$(dirname "$0")/.."

DATA_DIR="$(grep -E '^DATA_DIR=' .env 2>/dev/null | cut -d= -f2- || true)"
DATA_DIR="${DATA_DIR:-./data}"
BACKUP_DIR="${BACKUP_DIR:-./backups}"

mkdir -p "$BACKUP_DIR"
TS="$(date +%Y%m%d-%H%M%S)"
OUT="$BACKUP_DIR/data-$TS.tar.gz"

if command -v sqlite3 >/dev/null 2>&1 && [[ -f "$DATA_DIR/one-api.db" ]]; then
  # 在线一致性备份
  sqlite3 "$DATA_DIR/one-api.db" ".backup '$BACKUP_DIR/tmp-$TS.db'"
  tar -czf "$OUT" -C "$BACKUP_DIR" "tmp-$TS.db"
  rm -f "$BACKUP_DIR/tmp-$TS.db"
else
  tar -czf "$OUT" -C "$(dirname "$DATA_DIR")" "$(basename "$DATA_DIR")"
fi

# 只保留最近 7 份
ls -1t "$BACKUP_DIR"/data-*.tar.gz 2>/dev/null | tail -n +8 | xargs -r rm -f
echo "$(date '+%F %T') backup -> $OUT"