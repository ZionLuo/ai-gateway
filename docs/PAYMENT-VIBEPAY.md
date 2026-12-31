# 支付：即刻收（Vibe Pay 智能收款套件）档位充值方案

> 现状：sub2api 内置支付已关闭（`payment_enabled=false`）——电脑网站支付等官方产品要营业执照，个人签不了。
> 替代：支付宝「**即刻收**」= AI 付的智能收款套件（Vibe Pay），**个人支付宝账号可申请**，直连模式（nowpaydirect）可自建商品档位、服务端调 OpenAPI。
> 思路：用「积分包」当**充值档位** —— 用户买一档 → 支付宝托管收银页付款 → 服务端查到积分到账 → 调 sub2api 管理 API 给用户**加余额（USD）**。
> 官方文档：<https://aipay.alipay.com/docs/vibe-pay/nowpay/direct/nowpay-direct.html>

## 0. 架构

```
用户浏览器（充值页 /billing）
   │ 1. 选档位
   ▼
vibe-pay-buyout (Docker 内网 :8795) ──RSA2 签名──▶ openapi.alipay.com  alipay.aipay.nowpaydirect.*
   │ 2. purchase.create → purchase_url / purchase_qr_code
   │ 3. 用户付款后 quota.query 查积分 total/used/remaining
   │ 4. 给 sub2api 加余额：POST /api/v1/admin/users/:id/balance
   ▼
sub2api（用户余额 + 到账记录）
```

## 1. 即刻收小程序侧（要做的事）

1. 支付宝 App 搜「**即刻收**」→ 完成**认证 + 签约**（个人支付宝账号可；费率 = 收单 JSAPI 0.6%~1% + 商品经营 0.4%）
2. 创建商品：名称如 `Moback 余额充值`
   - 收费模式选 **次数/积分包 `QUANTITY`**，`quota_unit = POINT`
   - 不要选买断 `ONE_TIME`（只能买一次）、不要选时长包 `ONE_TIME_DURATION`（会员语义）
3. 配置档位（同一商品一种模式、可多档位）：

| 档位名 | 价格 CNY | 积分 | 到账余额 USD |
|---|---|---|---|
| 10 元档 | 10 | 10 | 10 |
| 30 元档 | 30 | 30 | 30 |
| 100 元档 | 100 | 100 | 100 |
| 100 元赠送档（可选） | 100 | 110 | 110 |

4. 上架商品（`capability_status = ENABLED`）→ 商品详情页复制**商品 ID** → 填到 `VIBE_PAY_OUT_PRODUCT_ID`

## 2. 支付宝应用侧

- 复用应用 **2021007142649015**（公钥模式，已有 AppID / 应用私钥 / 支付宝公钥）
- 按即刻收文档在开放平台为该应用完成**所需接口权限 / 直连接入配置**
- 网关 `https://openapi.alipay.com/gateway.do`，参数 `format=JSON`、`charset=utf-8`、`sign_type=RSA2`、`version=1.0`
- 密钥文件在本机 `文档\支付宝开放平台密钥工具\密钥20261231231817\`（应用私钥 / 应用公钥）；**支付宝公钥**在开放平台「接口加签方式」页

## 3. vibe-pay-buyout 改造

现状（上一轮写的「买断」适配器）：只有 `charge.query` / `purchase.consult` 查询；调 `VIBE_PAY_BASE_URL` + Bearer 的外部网关；不能下单、不能入账。改造：

| 新接口 | 调用的 nowpaydirect 方法 | 用途 |
|---|---|---|
| `GET /v1/recharge/tiers` | `charge.query` | 拉商品可售状态 + 档位列表（`billing_mode` / `charging_options` / `capability_status`），缓存 5 分钟 |
| `POST /v1/recharge/create` `{externalBuyerId, optionId}` | `purchase.create` | 拿 `purchase_url` / `purchase_qr_code` / `expire_time` 给前端展示 |
| `POST /v1/recharge/confirm` `{externalBuyerId}` | `quota.query` | 查积分 `total/used/remaining` → 与上次比差额 → 入账 |
| `GET /v1/recharge/status?externalBuyerId=` | `quota.query` | 前端轮询显示是否到账 |

实现要点：

1. **请求签名**：现 adapter 是发 Bearer 到外部网关；走即刻收直连改成标准支付宝 RSA2 签名：
   - 公共参数：`app_id`、`method`、`format=JSON`、`charset=utf-8`、`sign_type=RSA2`、`timestamp`、`version=1.0`、`biz_content`（JSON 串）
   - 按 key 字典序拼接 → SHA256WithRSA 用**应用私钥**签名 → `sign`
   - 响应可选：用**支付宝公钥**验签
2. **入账幂等**：state file 记 `{userId: {lastTotal, credited}}`；即时收的 `total` 是累计值只增不减 → `新增 = total − lastTotal` → 调 sub2api 加余额 → 成功后写 `lastTotal`；sub2api 该接口自身也有幂等中间件，再兜一层
3. **没有服务端支付回调**：即刻收的 `callback_url` 只是页面跳转 → 不能靠回调入账。流程：页面回来 → 前端调 `/v1/recharge/confirm` → `quota.query` → 入账；前端在 30 秒内每 2 秒轮询 `/v1/recharge/status`；另加后台定时补查（有 pending 购买意图的用户），防「用户付完关页面」掉单
4. **调 sub2api 管理 API 的凭证**：用 `.env` 的 `ADMIN_EMAIL` / `ADMIN_PASSWORD` 调 `/api/v1/auth/login` 换 JWT（过期自动重登）；或给 adapter 配一个 sub2api 的 scoped admin API key

## 4. 服务器 `.env` 新增

```env
# 即刻收（Vibe Pay 智能收款套件·直连）
VIBE_PAY_OUT_PRODUCT_ID=np_d_xxxxxxxx        # 小程序商品详情页复制的商品 ID
VIBE_PAY_APP_ID=2021007142649015
VIBE_PAY_APP_PRIVATE_KEY=                    # 应用私钥（与 2021007142649015 配对）
VIBE_PAY_ALIPAY_PUBLIC_KEY=                  # 支付宝公钥（验签用，可选）
VIBE_PAY_API_KEY=sk-change-me                # 内部调用 key（前端 / sub2api 调 adapter）
VIBE_PAY_SUB2API_BASE_URL=http://sub2api:8080
VIBE_PAY_SUB2API_ADMIN_EMAIL=                # = .env 的 ADMIN_EMAIL
VIBE_PAY_SUB2API_ADMIN_PASSWORD=             # = .env 的 ADMIN_PASSWORD
```

原来走外部网关的 `VIBE_PAY_BASE_URL` / `VIBE_PAY_API_KEY_UPSTREAM` 在切直连后可删。

## 5. sub2api 侧衔接

- 支付开关**保持关闭**（`payment_enabled=false`）→ 前台自带充值页不进
- 用「设置 → 站点设置 → 自定义菜单」加一个「**充值**」入口，指向充值页（adapter 提供页面或单独静态页，如 `https://www.moback.com.cn/billing`）
- 入账接口（已验证存在）：
  - `POST /api/v1/admin/users/{id}/balance`
  - body：`{"balance": 10, "operation": "add", "notes": "即刻收充值 ..."}`
  - 字段：`balance` 必须 > 0，`operation ∈ {set, add, subtract}`，`notes` 可选
- 换算：**1 积分 = 1 USD 余额**（现在 `BALANCE_RECHARGE_MULTIPLIER=1` 就是 1 CNY → 1 USD；要改比例在 adapter 里乘系数）

## 6. 联调步骤 / 验收

1. 小程序商品就绪 → `charge.query` 返回 `capability_status=ENABLED`、`billing_mode=QUANTITY`、`charging_options` 有档位
2. `GET /v1/recharge/tiers` 能看到档位
3. 测试用户选 10 元档 → 打开 `purchase_url` → 支付宝收银台 → 付 10 元
4. 回站内 → `/v1/recharge/confirm` → `quota.total` 变成 10 → `admin/users/:id/balance add 10` → 用户余额 +10
5. 再买一次 → `total` 20 → 只入账增量 10（不重复）
6. 同一笔 `confirm` 调两次 → 只加一次（幂等）

## 7. 注意 & 风险

- 即刻收是「卖商品 / 权益」的模型，不是任意金额充值 —— 金额由档位定死
- 没有服务端支付回调，靠 `quota.query` 主动查；一定要加定时补查，防掉单
- 费率 1.0%~1.4%；结算到签约账号的支付宝余额（首次签约收单未满 90 天为次日结算）
- 产品 2026-11 才开放直连，API 可能变 —— 以官方文档为准
- 合规：个人账号能开，但对外收费的 ICP 许可 / 税务问题依旧（见 `docs/COMPLIANCE.md`）