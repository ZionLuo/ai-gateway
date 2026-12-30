#!/usr/bin/env bash
# 新服务器一次性初始化（Ubuntu 22.04/24.04，root 执行）
# 用法：sudo bash scripts/bootstrap.sh
set -euo pipefail

echo "==> 安装 Docker Engine + Compose 插件（阿里云镜像源）"
apt-get update -y
apt-get install -y ca-certificates curl gnupg
install -m 0755 -d /etc/apt/keyrings
curl -fsSL https://mirrors.aliyun.com/docker-ce/linux/ubuntu/gpg | gpg --dearmor -o /etc/apt/keyrings/docker.gpg
chmod a+r /etc/apt/keyrings/docker.gpg
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] https://mirrors.aliyun.com/docker-ce/linux/ubuntu $(. /etc/os-release && echo "${VERSION_CODENAME}") stable" > /etc/apt/sources.list.d/docker.list
apt-get update -y
apt-get install -y docker-ce docker-ce-cli containerd.io docker-compose-plugin

systemctl enable --now docker

echo "==> 防火墙：只放行 22 / 80 / 443"
if command -v ufw >/dev/null 2>&1; then
  ufw allow 22/tcp
  ufw allow 80/tcp
  ufw allow 443/tcp
  ufw --force enable
fi

cat <<'EOF'

完成。下一步：
  1) mkdir -p ~/ai-gateway && git clone <你的仓库地址> ~/ai-gateway
  2) cd ~/ai-gateway && cp .env.example .env && 编辑 .env（域名/邮箱/SESSION_SECRET）
  3) bash scripts/deploy.sh
EOF