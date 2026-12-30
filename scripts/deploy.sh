#!/usr/bin/env bash
# 服务器上执行：拉最新代码 -> 拉镜像 -> 重启 -> 健康检查
set -euo pipefail
cd "$(dirname "$0")/.."

COMPOSE="${COMPOSE:-docker compose}"

if [[ ! -f .env ]]; then
  echo "缺少 .env：请先 cp .env.example .env 并填写" >&2
  exit 1
fi

echo "==> git pull"
git pull --ff-only

echo "==> pull images"
$COMPOSE pull

echo "==> up -d"
$COMPOSE up -d --remove-orphans

echo "==> status"
$COMPOSE ps

echo "==> 健康检查 (127.0.0.1:3000/api/status)"
for i in $(seq 1 20); do
  if curl -fsS --max-time 3 http://127.0.0.1:3000/api/status >/dev/null 2>&1; then
    echo "OK"
    exit 0
  fi
  sleep 2
done
echo "健康检查超时，查看日志：$COMPOSE logs --tail=100" >&2
exit 1