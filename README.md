# ai-gateway

基于 [sub2api](https://github.com/Wei-Shaw/sub2api) 的 LLM API 中转站（境内服务器 / 对外提供服务）。
sub2api = Go 后端 + Vue3 面板 + PostgreSQL + Redis；Caddy 自动 HTTPS；配置与数据分离（数据不进仓库）。

## 目录

```
docker-compose.yml        生产：sub2api + postgres + redis + caddy
docker-compose.dev.yml    本地联调：sub2api + postgres + redis（8080 端口，数据在 data-dev/）
Caddyfile                 反代 + 自动 HTTPS + 后台接口保护（默认注释）
.env.example              配置模板（复制成 .env 后填写，.env 不入库）
scripts/bootstrap.sh      新服务器一次性初始化（Docker、防火墙）
scripts/deploy.sh         拉代码 + 拉镜像 + 重启 + 健康检查
scripts/backup.sh         pg_dump + data/ 打包，保留 7 份
scripts/healthcheck.sh    探活（/health），可接 cron 告警
.github/workflows/deploy.yml  push main 自动部署（需配 SSH Secrets）
docs/COMPLIANCE.md        境内对外合规清单（上线前必读）
docs/PAYMENT.md           支付：支付宝官方直连（公钥模式）配置
docs/PAYMENT-VIBEPAY.md   支付：即刻收（Vibe Pay）档位充值方案（个人可开）
aegis-api/                只读防御模型增强层（OpenAI Chat + Responses API）
log-review/               本地日志分析与复核工作台
```

## 上线顺序

1. **先办备案**：域名 ICP 备案（境内服务器 80/443 未备案会被云厂商拦截）。经营性收费还需要增值电信业务经营许可证；面向境内公众提供生成式 AI 服务需向省级网信办备案/登记。详见 `docs/COMPLIANCE.md`。
2. 服务器初始化（Ubuntu，root）：
   ```bash
   sudo bash scripts/bootstrap.sh
   ```
3. 拉代码并配置：
   ```bash
   mkdir -p ~/ai-gateway && git clone <repo> ~/ai-gateway && cd ~/ai-gateway
   cp .env.example .env
   # 编辑 .env：DOMAIN / ACME_EMAIL / POSTGRES_PASSWORD / REDIS_PASSWORD / JWT_SECRET / TOTP_ENCRYPTION_KEY
   # （密钥生成：openssl rand -hex 32）
   chmod 600 .env
   ```
4. 启动：
   ```bash
   bash scripts/deploy.sh
   ```
5. 浏览器打开 `https://<DOMAIN>` → 首次进入 **SetupWizard 安装向导**（或自动完成初始化），用 `.env` 里的 `ADMIN_EMAIL` / `ADMIN_PASSWORD` 登录后台（留空则随机密码打印在 `docker compose logs sub2api`）。
6. 后台配置：上游账号（OAuth 订阅账号 / API Key 类型渠道）→ 分组/定价 → 用户注册策略（建议**关掉公开注册**或加邀请码）→ 限流与并发 → 支付（只接**支付宝官方直连**，公钥模式，见 `docs/PAYMENT.md`）。
7. 加 cron：
   ```cron
   0 3 * * * cd ~/ai-gateway && bash scripts/backup.sh >> backups/backup.log 2>&1
   */5 * * * * cd ~/ai-gateway && bash scripts/healthcheck.sh >> /var/log/ai-gateway-health.log 2>&1
   ```

## 本地开发

```bash
docker-compose -f docker-compose.dev.yml up -d
# 打开 http://localhost:8080  （dev 管理员：admin@example.com / Admin@123456，仅本地）
curl -s http://localhost:8080/health
```

本地数据在 `data-dev/`，已被 gitignore，不会误提交。

## 专用模型 API（Aegis）

`aegis-api/` 把普通 OpenAI 兼容上游模型包装成可通过 `sk-` 调用的只读防御分析模型：

- 对外模型名默认 `aegis-pro`，支持 `/v1/models`、`/v1/chat/completions`、`/v1/responses`。
- 本地先做只读日志规则预分析，再把统计、证据行号和防御提示交给上游模型。
- 开发 compose 映射 `127.0.0.1:8789`；生产 compose 只在 Docker 内网暴露，不写宿主机端口。
- 只提供只读防御分析，不提供主动扫描或渗透能力；详见 `aegis-api/README.md`。

本地直连运行（不配置上游时为离线规则模式）：

```powershell
$env:AEGIS_API_KEY = "sk-local-change-me"
node aegis-api/server.cjs
```

接入 sub2api 时，在后台创建 OpenAI 兼容渠道：Base URL 填 `http://aegis-api:8789/v1`，API Key 填 `.env` 的 `AEGIS_API_KEY`，模型填 `aegis-pro`。

## 免费体验模型（SKT 适配器）

`skt-adapter/` 把 all.adot.ai 的匿名 agent 包成 OpenAI 兼容 API（模型 `b2c-core-agent`，默认「英文作答 → 翻成中文」）。

- 生产 compose 只在 Docker 内网暴露 `skt-adapter:8787`，不映射宿主机、不加 Caddy 路由。
- 在 sub2api 后台新建 OpenAI 兼容渠道：Base URL `http://skt-adapter:8787/v1`，API Key 填 `.env` 的 `SKT_ADAPTER_API_KEY`，模型填 `b2c-core-agent`。
- 默认链路调用上游两次（英文回答 + 翻译成中文），实测单次 3–8s；适配器内部总超时 170s（`SKT_ADAPTER_REQUEST_TIMEOUT_MS`），渠道超时请设 180s 以上。
- `SKT_ADAPTER_FORCE_ENGLISH=0` 会变成「上游原文直接翻中文」：实测翻译步会改写答案甚至翻错，不建议。
- `SKT_ADAPTER_TRANSLATE_TO=` 留空则关闭翻译、直接返回上游原语言（英文/韩文不定）：最快且不改写，但语言混杂。
- 上游是第三方匿名入口，不稳定，建议低并发、可随时停用。

## 支付（支付宝官方直连）

只接**支付宝官方直连**（公钥模式），不接易支付等第三方聚合——第三方要提交身份证等资料，信息暴露面大；官方直连的密钥自己生成，只把应用公钥交给支付宝。

- 前置：**营业执照（企业或个体工商户）** + 已备案域名（支付宝签约要核对主体）；对外收费还需经营性 ICP 许可证，见 `docs/COMPLIANCE.md`。
- 后台路径：设置 → 支付设置 → 启用支付 → 启用的服务商只勾「支付宝官方」→ 前台「支付宝」来源选「支付宝官方」→ 服务商管理 → 添加服务商 → 填 AppID / 应用私钥 / 支付宝公钥。
- 加签方式选「公钥」，不要选「公钥证书」（sub2api 只支持公钥模式）；应用必须已上线、签约当面付 / 电脑网站支付 / 手机网站支付；沙箱密钥不能用。
- 回调地址：`https://<DOMAIN>/api/v1/payment/webhook/alipay`（系统按站点域名自动生成，Caddy 已给 HTTPS）。
- 完整步骤、支付流程、排错表：`docs/PAYMENT.md`。
- 没有营业执照时：走支付宝「即刻收」（Vibe Pay 智能收款套件，个人账号可开）按档位充值，方案见 `docs/PAYMENT-VIBEPAY.md`；当前内置支付已关闭（`payment_enabled=false`）。

## 自动部署（可选）

在 GitHub 仓库 Settings → Secrets 添加：`SSH_HOST`、`SSH_USER`、`SSH_KEY`（专用 deploy key），
然后 push 到 `main` 即触发 `.github/workflows/deploy.yml`。

## 回滚

- 配置回滚：`git revert <commit> && bash scripts/deploy.sh`
- 镜像回滚：把 `.env` 里的 `SUB2API_IMAGE` 改回上一个 tag，再 `bash scripts/deploy.sh`
- 数据回滚：`gunzip -c backups/db-<时间>.sql.gz | docker compose exec -T postgres psql -U sub2api -d sub2api`，再 `docker compose restart sub2api`

## 安全要点

- `.env`、`data/`、`postgres_data/`、`redis_data/` 永远不要提交；仓库保持 **private**。
- 生产管理后台接口（`/api/v1/admin*`）建议在 `Caddyfile` 里启用「IP 白名单」或「Basic Auth」（文件里有注释好的模板）。
- 管理员账号密码用强密码并开启 2FA（TOTP）。
- 服务器只开 22/80/443，SSH 仅密钥登录；postgres/redis 不映射到宿主机。
- 镜像 tag 固定，不用 `latest` 长期裸跑。

## Vibe Pay 买断接入（服务端适配器）

`vibe-pay-buyout/` 是服务端适配器，用于接入 Vibe Pay direct 买断商品。默认商品配置：

```text
VIBE_PAY_OUT_PRODUCT_ID=DIRECT_0818ab29b9ce3042b8744ef1b01fa900
```

适配器只调用服务端前缀 `alipay.aipay.nowpaydirect.`：

- `charge.query`：按 `outProductId` 和 `externalBuyerId` 查询商品/购买状态
- `purchase.consult`：查询用户在该商品上的购买权益

`externalBuyerId` 必须使用应用内用户 ID，不要使用邮箱或 API key。

适配器内部接口（仅 Docker 内网）：

- `GET /v1/purchase/status?externalBuyerId=<user-id>`
- `POST /v1/purchase/consult`
- `GET /v1/purchase/charge`

启用前必须在服务器 `.env` 填写 Vibe Pay 网关地址和密钥，并生成内部调用 key：

```env
VIBE_PAY_BASE_URL=<vibe-pay-gateway-base-url>
VIBE_PAY_API_KEY_UPSTREAM=<vibe-pay-gateway-key>
VIBE_PAY_API_KEY=<internal-key>
VIBE_PAY_OUT_PRODUCT_ID=DIRECT_0818ab29b9ce3042b8744ef1b01fa900
```

适配器不会自动把模型请求变成已购买权益；接入业务层仍应在模型调用前先查此状态，再决定是否放行买断权益。适配器默认只在内网暴露，不要直接用 Caddy 暴露到公网。
