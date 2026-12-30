# Aegis API · 只读防御模型增强层

把普通 OpenAI 兼容上游模型（如 DeepSeek）包装成可通过 `sk-` 调用的专用模型 API。

它不是训练新基础模型，也不封装自主渗透或主动执行 Agent。它的“增强”来自三层：

1. **本地只读日志预分析**：复用 `log-review/analyzer.js`，先统计级别、分类、证据行号、时间线和恢复线索。
2. **防御型系统提示**：约束模型区分事实/推测/未知、引用行号、不编造证据、只给防御与排查建议。
3. **OpenAI 兼容外观**：对外暴露一个模型名，支持 Chat Completions、Responses API、流式输出和多轮上下文。

```text
客户端 / sub2api / Desktop
        │  sk-...（本服务的 AEGIS_API_KEY）
        ▼
aegis-api :8789
        ├─ 本地规则预分析（不联网）
        ├─ 系统提示 + 证据摘要
        └─ 上游 OpenAI 兼容模型（可选）
```

## 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/health` | 健康检查，不返回密钥 |
| GET | `/v1/models` | 返回 `AEGIS_MODEL`（默认 `aegis-pro`） |
| POST | `/v1/chat/completions` | OpenAI Chat Completions，支持 `stream` |
| POST | `/v1/responses` | Codex Desktop 使用的 Responses API，支持流式事件和 `previous_response_id` |

鉴权：`Authorization: Bearer <AEGIS_API_KEY>` 或 `x-api-key: <AEGIS_API_KEY>`。

## 运行模式

### 1. 上游增强模式（推荐）

配置一个普通 OpenAI 兼容上游，本服务会把用户消息、本地只读预分析和防御提示一起发给上游。

```powershell
$env:AEGIS_API_KEY = "sk-local-change-me"
$env:AEGIS_MODEL = "aegis-pro"
$env:AEGIS_UPSTREAM_BASE_URL = "https://api.deepseek.com/v1"
$env:AEGIS_UPSTREAM_API_KEY = "<在模型供应商处签发的密钥，不要写入仓库>"
$env:AEGIS_UPSTREAM_MODEL = "deepseek-chat"
node aegis-api/server.cjs
```

上游地址也可以是完整地址，例如 `https://api.deepseek.com/v1/chat/completions`。

### 2. 离线规则模式

不配置任何 `AEGIS_UPSTREAM_*` 时，本服务仍可启动：

- 普通问候可回复。
- 日志文本可做本地规则分析并返回证据行号。
- 其他普通问题会明确返回 `503 upstream_not_configured`，不会假装模型已接入。

交互终端未设置 `AEGIS_API_KEY` 时会生成临时 key 并打印；非交互启动必须设置 `AEGIS_API_KEY`，避免把密钥写进日志。

## 接入 Codex Desktop

示例配置（密钥换成自己的，勿提交）：

```toml
model_provider = "Aegis"
model = "aegis-pro"

[model_providers.Aegis]
name = "Aegis"
base_url = "http://127.0.0.1:8789/v1"
model_catalog_url = "http://127.0.0.1:8789/v1/models"
wire_api = "responses"
requires_openai_auth = false
experimental_bearer_token = "sk-local-change-me"
```

可直接参考 `aegis-api/desktop-config.example.toml`（开发默认 key 为 `sk-dev-aegis`）。标准 OpenAI 客户端使用 `http://127.0.0.1:8789/v1` 和模型名 `aegis-pro` 即可。

## 接入 sub2api

在 sub2api 后台新增一个 OpenAI 兼容渠道：

- Base URL：`http://aegis-api:8789/v1`（同一 Docker 网络）
- API Key：环境变量 `AEGIS_API_KEY` 的值
- 模型：`aegis-pro`（与 `AEGIS_MODEL` 一致）
- 用户拿到的仍然是 sub2api 发放的 `sk-` key，上游 key 不下发。

开发 compose 会把本机调试口映射到 `127.0.0.1:8789`，未设置 `AEGIS_API_KEY` 时默认使用仅本地开发的 `sk-dev-aegis`；生产 compose 不映射端口，只允许内网访问，并强制要求自定义 `AEGIS_API_KEY`。

## 请求示例

```bash
curl http://127.0.0.1:8789/v1/chat/completions \
  -H "Authorization: Bearer $AEGIS_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "aegis-pro",
    "stream": false,
    "messages": [
      {"role": "user", "content": "09:14:02 ERROR 数据库连接被拒绝\n09:14:07 INFO 数据库连接成功\n数据库超时在哪一行？"}
    ]
  }'
```

## 数据边界与限制

- **上游增强模式会把请求消息发给配置的上游模型**；请勿粘贴真实密钥、密码或敏感生产日志。
- 需要更严格隔离时，可把日志放到非标准字段 `"log"` 中并只在 `messages` 里写问题：此时上游只收到本地统计摘要，不收到 `"log"` 原文。
- 离线模式不产生外部网络请求。
- 当前版本是文本专用：忽略工具/函数调用，不做图片/音频，不提供服务端主动扫描或主动执行封装。
- Responses API 的上下文只保存在本进程内存，闲置约 30 分钟或重启后失效；客户端应同时保留完整上下文。
- 上游请求失败返回统一的 502 错误，不自动重试，不回显上游响应正文。

## 测试

```powershell
node --test --test-isolation=none aegis-api/server.test.js
```

测试使用模拟上游，覆盖鉴权、模型目录、Chat/Responses 非流式与流式、日志预分析注入、多轮上下文、离线降级和错误脱敏。测试只连接本机回环端口，不调用外部网络。