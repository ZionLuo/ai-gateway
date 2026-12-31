## 只读安全侦察 API（Aegis）

这是 Aegis API 的第一版“模型 + 固定只读工具”增强层。

### 端点

`POST /v1/security/check`

请求：

```json
{
  "target": "https://example.com",
  "authorization_id": "AUTH-2026-001",
  "prompt": "检查 HTTP 安全头和基础配置"
}
```

鉴权：`Authorization: Bearer <AEGIS_API_KEY>`。

### 第一版能力

- `resolve_asset`：解析白名单域名，返回公网 IP。
- `http_fingerprint`：单次只读 HTTP GET，返回状态码、响应头和小段正文样本。
- 模型负责选择工具、解释证据、输出结构化 finding。
- 每次请求最多一个工具调用，最多两次模型请求。
- 没有工具证据时不会产生确认性 finding。

### 安全边界

- 默认目标白名单：`AEGIS_ALLOWED_DOMAINS`（逗号分隔，支持子域名）。
- 拒绝非 HTTP(S)、URL 内凭据、回环/内网/保留 IP、白名单外域名。
- 重定向手动处理，逐跳重新校验，最多 3 次。
- HTTP 超时 5 秒，正文最多 64 KiB，不保存 `Set-Cookie`。
- 不做端口扫描、爆破、漏洞利用、认证绕过、拒绝服务或写操作。
- 该接口不以模型判断替代平台授权；必须先有 `authorization_id` 和白名单校验。

### 配置

```env
AEGIS_ALLOWED_DOMAINS=example.com,www.example.com
AEGIS_UPSTREAM_BASE_URL=https://model-router.edu-aliyun.com/v1
AEGIS_UPSTREAM_API_KEY=<secret>
AEGIS_UPSTREAM_MODEL=qwen/deepseek-v4.1-flash
AEGIS_API_KEY=sk-...
```

密钥只放本地 `.env` 或环境变量，不要提交到仓库。