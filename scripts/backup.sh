#!/usr/bin/env bash
# 备份：PostgreSQL 逻辑备份 + data/ 目录；保留最近 7 份
# 建议 cron：0 3 * * * cd ~/ai-gateway && bash scripts/backup.sh >> backups/backup.log 2>&1
set -euo pipefail
cd "$(dirname "$0")/.."

COMPOSE="${COMPOSE:-docker compose}"

set -a
# shellcheck disable=SC1091
. ./.env
set +a

DB_USER="${POSTGRES_USER:-sub2api}"
DB_NAME="${POSTGRES_DB:-sub2api}"
DATA_DIR="${DATA_DIR:-./data}"
BACKUP_DIR="${BACKUP_DIR:-./backups}"

mkdir -p "$BACKUP_DIR"
TS="$(date +%Y%m%d-%H%M%S)"

DB_OUT="$BACKUP_DIR/db-$TS.sql.gz"
$COMPOSE exec -T postgres pg_dump -U "$DB_USER" -d "$DB_NAME" --no-owner | gzip > "$DB_OUT"
echo "$(date '+%F %T') db   -> $DB_OUT"

if [[ -d "$DATA_DIR" ]]; then
  DATA_OUT="$BACKUP_DIR/data-$TS.tar.gz"
  tar -czf "$DATA_OUT" -C "$(dirname "$DATA_DIR")" "$(basename "$DATA_DIR")"
  echo "$(date '+%F %T') data -> $DATA_OUT"
fi

# 只保留最近 7 份
ls -1t "$BACKUP_DIR"/db-*.sql.gz 2>/dev/null | tail -n +8 | xargs -r rm -f
ls -1t "$BACKUP_DIR"/data-*.tar.gz 2>/dev/null | tail -n +8 | xargs -r rm -f

# 恢复数据库：gunzip -c backups/db-YYYYMMDD-HHMMSS.sql.gz | docker compose exec -T postgres psql -U sub2api -d sub2api