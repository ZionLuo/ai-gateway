#!/usr/bin/env bash
# 服务器上执行：拉最新代码 -> 拉镜像 -> 重启 -> 健康检查
set -euo pipefail
cd "$(dirname "$0")/.."

COMPOSE="${COMPOSE:-docker compose}"

if [[ ! -f .env ]]; then
  echo "缺少 .env：请先 cp .env.example .env 并填写" >&2
  exit 1
fi

PORT="$(grep -E '^SERVER_PORT=' .env | cut -d= -f2- || true)"
PORT="${PORT:-8080}"

echo "==> git pull"
pulled=0
for attempt in 1 2 3 4; do
  if timeout 45 git pull --ff-only; then
    pulled=1
    break
  fi
  echo "git pull failed (attempt ${attempt}/4), retry in 5s..." >&2
  sleep 5
done
if [[ "$pulled" != "1" ]]; then
  echo "git pull failed after 4 attempts (GitHub 连接不稳定？)" >&2
  exit 1
fi

echo "==> pull images"
$COMPOSE pull

echo "==> build local images"
$COMPOSE build

echo "==> up -d"
$COMPOSE up -d --remove-orphans

echo "==> status"
$COMPOSE ps

echo "==> 健康检查 (127.0.0.1:${PORT}/health)"
for i in $(seq 1 60); do
  if curl -fsS --max-time 3 "http://127.0.0.1:${PORT}/health" >/dev/null 2>&1; then
    echo "OK"
    exit 0
  fi
  sleep 2
done
echo "健康检查超时，查看日志：$COMPOSE logs --tail=100 sub2api" >&2
exit 1