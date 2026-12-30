const test = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const { createAegisServer } = require("./server.cjs");

const sampleLog = [
  "09:14:02 ERROR 数据库连接被拒绝 PRIVATE",
  "09:14:07 INFO 数据库连接成功",
  "09:15:16 WARN 数据库报表查询超时 PRIVATE"
].join("\n");

function sseResponse(chunks, usage = null) {
  const encoder = new TextEncoder();
  const payloads = chunks.map(chunk => typeof chunk === "string" ? chunk :
    "data: " + JSON.stringify(chunk) + "\n\n");
  payloads.push("data: [DONE]\n\n");
  return new Response(new ReadableStream({
    start(controller) {
      for (const payload of payloads) controller.enqueue(encoder.encode(payload));
      if (usage) {
        controller.enqueue(encoder.encode("data: " + JSON.stringify({
          id: "usage-only", model: "deepseek-chat", choices: [], usage
        }) + "\n\n"));
      }
      controller.close();
    }
  }), { headers: { "content-type": "text/event-stream" } });
}

function upstreamJson(content, usage = { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 }) {
  return Response.json({
    id: "chatcmpl-upstream",
    object: "chat.completion",
    created: 1,
    model: "deepseek-chat",
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
    usage
  });
}

async function fixture(context, options = {}) {
  const calls = [];
  const fetchImpl = options.fetchImpl || (async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return upstreamJson("已收到。");
  });
  const { server, key, model } = createAegisServer({
    apiKey: "sk-test-key",
    model: "aegis-pro",
    upstreamBaseUrl: "http://upstream.test/v1",
    upstreamApiKey: "upstream-secret",
    upstreamModel: "deepseek-chat",
    fetchImpl,
    ...options
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  context.after(() => new Promise(resolve => server.close(resolve)));
  const root = "http://127.0.0.1:" + server.address().port;
  async function request(path, body, headers = {}) {
    return fetch(root + path, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        ...(headers.Authorization === null ? {} : { Authorization: "Bearer " + key }),
        ...headers
      },
      ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) })
    });
  }
  return { root, key, model, calls, request };
}

test("鉴权、模型目录与健康检查不泄露密钥", async context => {
  const { root, request, key } = await fixture(context);
  const health = await request("/health", undefined, { Authorization: null });
  assert.equal(health.status, 200);
  const healthText = await health.text();
  assert.match(healthText, /enhanced/);
  assert.doesNotMatch(healthText, new RegExp(key));
  assert.equal((await request("/v1/models", undefined, { Authorization: null })).status, 401);
  assert.equal((await request("/v1/models", undefined, { Authorization: "Bearer wrong" })).status, 401);
  const models = await (await request("/v1/models")).json();
  assert.equal(models.object, "list");
  assert.equal(models.data[0].id, "aegis-pro");
  assert.doesNotMatch(JSON.stringify(models), new RegExp(key));
});

test("chat 非流式：本地规则预分析进入系统提示，原始日志不重复进入摘要，模型名改写", async context => {
  const { request, calls } = await fixture(context);
  const response = await request("/v1/chat/completions", {
    model: "aegis-pro",
    messages: [{ role: "user", content: "数据库超时在哪一行？\n" + sampleLog }],
    tools: [{ type: "function", function: { name: "shell" } }],
    temperature: 0.2
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-aegis-mode"), "enhanced");
  const data = await response.json();
  assert.equal(data.model, "aegis-pro");
  assert.equal(data.choices[0].message.content, "已收到。");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://upstream.test/v1/chat/completions");
  assert.equal(calls[0].init.headers.Authorization, "Bearer upstream-secret");
  assert.equal(calls[0].body.model, "deepseek-chat");
  assert.equal(calls[0].body.temperature, 0.2);
  assert.equal(calls[0].body.tools, undefined);
  assert.equal(calls[0].body.messages[0].role, "system");
  const system = calls[0].body.messages[0].content;
  assert.match(system, /Aegis-Pro/);
  assert.match(system, /\[本地只读日志预分析\]/);
  assert.match(system, /连接被拒绝/);
  assert.match(system, /请求超时/);
  assert.match(system, /L1/);
  assert.match(system, /L3/);
  assert.match(system, /5 秒/);
  assert.doesNotMatch(system, /PRIVATE/);
  assert.match(calls[0].body.messages[1].content, /PRIVATE/);
});

test("显式 log 字段只做本地分析，不把日志原文发给上游", async context => {
  const { request, calls } = await fixture(context);
  const response = await request("/v1/chat/completions", {
    model: "aegis-pro",
    messages: [{ role: "user", content: "哪一行超时？" }],
    log: "09:00:00 ERROR 连接被拒绝 SECRET_TOKEN\n09:00:01 WARN 请求超时 SECRET_TOKEN"
  });
  assert.equal(response.status, 200);
  const upstreamBody = JSON.stringify(calls[0].body);
  assert.doesNotMatch(upstreamBody, /SECRET_TOKEN/);
  assert.match(calls[0].body.messages[0].content, /连接被拒绝/);
  assert.match(calls[0].body.messages[0].content, /请求超时/);
});
test("chat 流式：改写模型名并保留 usage 与 [DONE]", async context => {
  const { request, calls } = await fixture(context, {
    fetchImpl: async (url, init) => {
      calls.push({ url, init, body: JSON.parse(init.body) });
      return sseResponse([
        { id: "c1", model: "deepseek-chat", choices: [{ index: 0, delta: { role: "assistant", content: "" } }] },
        { id: "c1", model: "deepseek-chat", choices: [{ index: 0, delta: { content: "你好" } }] },
        { id: "c1", model: "deepseek-chat", choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } }
      ]);
    }
  });
  const response = await request("/v1/chat/completions", {
    model: "aegis-pro", stream: true,
    messages: [{ role: "user", content: "你好" }]
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /text\/event-stream/);
  const text = await response.text();
  assert.match(text, /"model":"aegis-pro"/);
  assert.doesNotMatch(text, /"model":"deepseek-chat"/);
  assert.match(text, /"content":"你好"/);
  assert.match(text, /"total_tokens":5/);
  assert.match(text, /data: \[DONE\]/);
  assert.equal(calls[0].body.stream, true);
  assert.equal(calls[0].body.stream_options.include_usage, true);
});

test("responses 非流式、instructions 与 previous_response_id 多轮上下文", async context => {
  const contents = ["第一轮回答", "第二轮回答"];
  const calls = [];
  const { request } = await fixture(context, {
    fetchImpl: async (url, init) => {
      calls.push({ url, init, body: JSON.parse(init.body) });
      return upstreamJson(contents[Math.min(calls.length - 1, contents.length - 1)]);
    }
  });
  const first = await request("/v1/responses", {
    model: "aegis-pro",
    instructions: "请保持简洁",
    input: [{ role: "user", content: [{ type: "input_text", text: "你好" }] }],
    store: true
  });
  assert.equal(first.status, 200);
  const firstData = await first.json();
  assert.equal(firstData.object, "response");
  assert.equal(firstData.status, "completed");
  assert.equal(firstData.model, "aegis-pro");
  assert.equal(firstData.output[0].content[0].text, "第一轮回答");
  assert.equal(firstData.usage.input_tokens, 12);
  assert.equal(firstData.usage.output_tokens, 5);
  assert.match(calls[0].body.messages[0].content, /Aegis-Pro/);
  assert.match(calls[0].body.messages[0].content, /请保持简洁/);

  const second = await request("/v1/responses", {
    model: "aegis-pro",
    previous_response_id: firstData.id,
    input: "接着说",
    store: false
  });
  assert.equal(second.status, 200);
  const secondData = await second.json();
  assert.equal(secondData.output[0].content[0].text, "第二轮回答");
  const secondMessages = calls[1].body.messages;
  assert.ok(secondMessages.some(message => message.role === "user" && message.content === "你好"));
  assert.ok(secondMessages.some(message => message.role === "assistant" && message.content === "第一轮回答"));
  assert.ok(secondMessages.some(message => message.role === "user" && message.content === "接着说"));
});

test("responses 流式：输出 Responses SSE 事件和 completed 结果", async context => {
  const { request } = await fixture(context, {
    fetchImpl: async () => sseResponse([
      { id: "c2", model: "deepseek-chat", choices: [{ index: 0, delta: { content: "第一段" } }] },
      { id: "c2", model: "deepseek-chat", choices: [{ index: 0, delta: { content: "第二段" } }] },
      { id: "c2", model: "deepseek-chat", choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 7, completion_tokens: 4, total_tokens: 11 } }
    ])
  });
  const response = await request("/v1/responses", {
    model: "aegis-pro", stream: true,
    input: [{ role: "user", content: "分析一下" }]
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /text\/event-stream/);
  const text = await response.text();
  for (const name of ["response.created", "response.output_item.added", "response.content_part.added",
    "response.output_text.delta", "response.output_text.done", "response.content_part.done",
    "response.output_item.done", "response.completed"]) {
    assert.match(text, new RegExp("event: " + name.replace(/\./g, "\\.")));
  }
  assert.match(text, /"delta":"第一段"/);
  assert.match(text, /"delta":"第二段"/);
  assert.match(text, /"text":"第一段第二段"/);
  assert.match(text, /"input_tokens":7/);
  assert.doesNotMatch(text, /data: \[DONE\]/);
});

test("离线模式支持问候与日志分析，普通问题明确报未配置上游", async context => {
  const { request } = await fixture(context, {
    upstreamBaseUrl: "", upstreamApiKey: "", upstreamModel: ""
  });
  const health = await (await request("/health", undefined, { Authorization: null })).json();
  assert.equal(health.mode, "offline");
  const hello = await request("/v1/chat/completions", {
    model: "aegis-pro", messages: [{ role: "user", content: "你好" }]
  });
  assert.equal(hello.status, 200);
  assert.match((await hello.json()).choices[0].message.content, /^你好/);
  const log = await request("/v1/chat/completions", {
    model: "aegis-pro", messages: [{ role: "user", content: sampleLog + "\n超时在哪里？" }]
  });
  assert.equal(log.status, 200);
  assert.equal(log.headers.get("x-aegis-mode"), "offline");
  assert.match((await log.json()).choices[0].message.content, /请求超时|L3/);
  const general = await request("/v1/chat/completions", {
    model: "aegis-pro", messages: [{ role: "user", content: "帮我写一首诗" }]
  });
  assert.equal(general.status, 503);
  assert.equal((await general.json()).error.code, "upstream_not_configured");
  const stream = await request("/v1/chat/completions", {
    model: "aegis-pro", stream: true, messages: [{ role: "user", content: "你好" }]
  });
  assert.equal(stream.status, 200);
  const text = await stream.text();
  assert.match(text, /"content":"你好/);
  assert.match(text, /data: \[DONE\]/);
  const response = await request("/v1/responses", {
    model: "aegis-pro", input: "帮我写一首诗"
  });
  assert.equal(response.status, 503);
});

test("请求校验与上游失败处理：不自动重试、不回显上游原文", async context => {
  const { request, calls } = await fixture(context, {
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return new Response("NEVER_ECHO_UPSTREAM_BODY", { status: 503 });
    }
  });
  assert.equal((await request("/v1/chat/completions", "{bad", { "Content-Type": "application/json" })).status, 400);
  assert.equal((await request("/v1/chat/completions", { model: "aegis-pro", messages: [] })).status, 400);
  assert.equal((await request("/v1/chat/completions", { model: "missing", messages: [{ role: "user", content: "hi" }] })).status, 404);
  assert.equal((await request("/v1/chat/completions", { model: "aegis-pro", messages: [{ role: "user", content: "hi" }] }, { "Content-Type": "text/plain" })).status, 415);
  const failed = await request("/v1/chat/completions", {
    model: "aegis-pro", messages: [{ role: "user", content: "你好" }]
  });
  assert.equal(failed.status, 502);
  const text = await failed.text();
  assert.doesNotMatch(text, /NEVER_ECHO_UPSTREAM_BODY/);
  assert.equal(calls.length, 1);
  assert.doesNotMatch(text, /upstream-secret/);
});