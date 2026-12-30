# ai-gateway

基于 [new-api](https://github.com/Calcium-Ion/new-api) 的 LLM API 中转站（境内服务器 / 对外提供服务）。
Caddy 自动 HTTPS，Docker Compose 一键起，配置与数据分离（数据不进仓库）。

## 目录

```
docker-compose.yml        生产编排（new-api + caddy）
docker-compose.dev.yml    本地联调（只起 new-api，3000 端口）
Caddyfile                 反代 + 自动 HTTPS + 管理接口保护（默认注释）
.env.example              配置模板（复制成 .env 后填写，.env 不入库）
scripts/bootstrap.sh      新服务器一次性初始化（Docker、防火墙）
scripts/deploy.sh         拉代码 + 拉镜像 + 重启 + 健康检查
scripts/backup.sh         备份 data/，保留 7 份
scripts/healthcheck.sh    探活，可接 cron 告警
.github/workflows/deploy.yml  push main 自动部署（需配 SSH Secrets）
docs/COMPLIANCE.md        境内对外合规清单（上线前必读）
```

## 上线顺序

1. **先办备案**：域名 ICP 备案（境内服务器 80/443 未备案会被云厂商拦截）。经营性收费还需要增值电信业务经营许可证。详见 `docs/COMPLIANCE.md`。
2. 服务器初始化（Ubuntu，root）：
   ```bash
   sudo bash scripts/bootstrap.sh
   ```
3. 拉代码并配置：
   ```bash
   mkdir -p ~/ai-gateway && git clone <repo> ~/ai-gateway && cd ~/ai-gateway
   cp .env.example .env
   # 编辑 .env：DOMAIN / ACME_EMAIL / SESSION_SECRET=$(openssl rand -hex 32)
   chmod 600 .env
   ```
4. 启动：
   ```bash
   bash scripts/deploy.sh
   ```
5. 浏览器打开 `https://<DOMAIN>` 进入管理后台，**立刻改默认管理员密码**（默认 `root/123456`）。
6. 后台配置：渠道（上游 API）→ 模型映射 → 令牌/用户 → 关闭公开注册 → 限流与额度。
7. 加 cron：
   ```cron
   0 3 * * * cd ~/ai-gateway && bash scripts/backup.sh >> backups/backup.log 2>&1
   */5 * * * * cd ~/ai-gateway && bash scripts/healthcheck.sh >> /var/log/ai-gateway-health.log 2>&1
   ```

## 本地开发

```bash
cp .env.example .env
docker compose -f docker-compose.dev.yml up -d
# 打开 http://localhost:3000
curl -s http://localhost:3000/api/status
```

本地数据在 `data-dev/`，已被 gitignore，不会误提交。

## 自动部署（可选）

在 GitHub 仓库 Settings → Secrets 添加：`SSH_HOST`、`SSH_USER`、`SSH_KEY`（专用 deploy key），
然后 push 到 `main` 即触发 `.github/workflows/deploy.yml`。

## 回滚

- 配置回滚：`git revert <commit> && bash scripts/deploy.sh`
- 镜像回滚：把 `.env` 里的 `NEW_API_IMAGE` 改回上一个 tag，再 `bash scripts/deploy.sh`
- 数据回滚：从 `backups/` 取对应日期压缩包解压回 `data/` 后重启

## 安全要点

- `.env`、`data/` 永远不要提交；仓库保持 **private**。
- 生产管理后台建议在 `Caddyfile` 里启用「IP 白名单」或「Basic Auth」（文件里有注释好的模板）。
- 服务器只开 22/80/443，SSH 仅密钥登录。
- 镜像 tag 固定，不用 `latest` 长期裸跑。