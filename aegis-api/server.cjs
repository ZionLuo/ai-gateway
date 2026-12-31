"use strict";

const http = require("node:http");
const { randomBytes, timingSafeEqual } = require("node:crypto");
const engine = require("./engine.cjs");
const securityService = require("./security-service.cjs");

const DEFAULT_PORT = 8789;
const DEFAULT_MAX_BODY = 4 * 1024 * 1024;
const DEFAULT_MODEL = "aegis-pro";
const SESSION_TTL = 30 * 60 * 1000;
const MAX_SESSIONS = 64;

function createAegisServer(options = {}) {
  const key = (options.apiKey || ("sk-" + randomBytes(24).toString("hex"))).trim();
  const model = (options.model || DEFAULT_MODEL).trim();
  const aliases = new Set([model, ...(options.modelAliases || [])].filter(Boolean));
  const maxBody = options.maxBody || DEFAULT_MAX_BODY;
  const maxMessages = options.maxMessages || 100;
  const upstream = {
    baseUrl: (options.upstreamBaseUrl || "").trim(),
    apiKey: (options.upstreamApiKey || "").trim(),
    model: (options.upstreamModel || "").trim(),
    timeoutMs: options.upstreamTimeoutMs || 180000,
    fetchImpl: options.fetchImpl || fetch,
    toolFetch: options.toolFetch || options.fetchImpl || fetch
  };
  const upstreamReady = Boolean(upstream.baseUrl && upstream.apiKey && upstream.model);
  const sessions = new Map();

  function expireSessions() {
    const now = Date.now();
    for (const [id, session] of sessions) {
      if (session.expires <= now) sessions.delete(id);
    }
  }
  const timer = setInterval(expireSessions, 60000);
  timer.unref();

  function authorized(request) {
    const header = String(request.headers.authorization || "");
    let token = header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
    if (!token) token = String(request.headers["x-api-key"] || "").trim();
    const provided = Buffer.from(token);
    const expected = Buffer.from(key);
    return provided.length === expected.length && timingSafeEqual(provided, expected);
  }

  function sendJson(response, status, data, extraHeaders = {}) {
    if (response.headersSent || response.destroyed) return;
    response.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...extraHeaders
    });
    response.end(JSON.stringify(data));
  }

  function sendError(response, status, message, type = "invalid_request_error", code = null, extraHeaders = {}) {
    sendJson(response, status, {
      error: { message, type, param: null, code: code || String(status) }
    }, extraHeaders);
  }

  async function readJson(request) {
    if (!/^application\/json(?:\s*;|$)/i.test(request.headers["content-type"] || "")) {
      throw Object.assign(new Error("请使用 application/json。"), { status: 415, code: "unsupported_media_type" });
    }
    const chunks = [];
    let size = 0;
    for await (const part of request) {
      size += part.length;
      if (size > maxBody) {
        throw Object.assign(new Error("请求超过 4 MiB。"), { status: 413, code: "request_too_large" });
      }
      chunks.push(part);
    }
    try {
      return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
    } catch {
      throw Object.assign(new Error("请求必须是有效的 UTF-8 JSON。"), { status: 400, code: "invalid_json" });
    }
  }

  function validateModel(body) {
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw Object.assign(new Error("请求体必须是 JSON 对象。"), { status: 400 });
    }
    if (typeof body.model !== "string" || !body.model.trim()) {
      throw Object.assign(new Error("缺少 model 字段。"), { status: 400, code: "missing_model" });
    }
    if (!aliases.has(body.model.trim())) {
      throw Object.assign(new Error("模型不存在：" + body.model.trim()), { status: 404, code: "model_not_found" });
    }
    if (body.stream !== undefined && typeof body.stream !== "boolean") {
      throw Object.assign(new Error("stream 必须是布尔值。"), { status: 400, code: "invalid_stream" });
    }
  }

  function validateChat(body) {
    validateModel(body);
    if (!Array.isArray(body.messages) || body.messages.length < 1 || body.messages.length > maxMessages) {
      throw Object.assign(new Error("messages 必须是 1–" + maxMessages + " 条消息。"), { status: 400, code: "invalid_messages" });
    }
    for (const message of body.messages) {
      if (!message || typeof message !== "object" || typeof message.role !== "string") {
        throw Object.assign(new Error("messages 中的每条消息必须包含 role。"), { status: 400, code: "invalid_messages" });
      }
      const text = engine.extractText(message.content);
      if (text.length > 2 * 1024 * 1024) {
        throw Object.assign(new Error("单条消息过长。"), { status: 413, code: "message_too_large" });
      }
    }
    if (body.log !== undefined && (typeof body.log !== "string" || body.log.length > 2 * 1024 * 1024)) {
      throw Object.assign(new Error("log 必须是不超过 2 MiB 的文本。"), { status: 400, code: "invalid_log" });
    }
  }

  function validateResponses(body) {
    validateModel(body);
    const input = body.input;
    if (typeof input !== "string" && !(Array.isArray(input) && input.length)) {
      throw Object.assign(new Error("input 必须是非空文本或消息数组。"), { status: 400, code: "invalid_input" });
    }
    if (typeof input === "string" && input.length > 2 * 1024 * 1024) {
      throw Object.assign(new Error("input 过长。"), { status: 413, code: "input_too_large" });
    }
    if (typeof body.instructions !== "undefined" && typeof body.instructions !== "string") {
      throw Object.assign(new Error("instructions 必须是文本。"), { status: 400, code: "invalid_instructions" });
    }
  }

  function chatUsage(usage) {
    if (!usage || typeof usage !== "object") {
      return { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
    }
    return usage;
  }

  function splitText(text, size = 96) {
    const chars = Array.from(String(text || ""));
    const parts = [];
    for (let index = 0; index < chars.length; index += size) parts.push(chars.slice(index, index + size).join(""));
    return parts.length ? parts : [""];
  }

  function startSse(response, extraHeaders = {}) {
    response.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no",
      "X-Content-Type-Options": "nosniff",
      ...extraHeaders
    });
  }

  function sseWrite(response, data) {
    if (!response.destroyed) response.write("data: " + (typeof data === "string" ? data : JSON.stringify(data)) + "\n\n");
  }

  function eventWrite(response, event, data, sequence) {
    if (response.destroyed) return;
    if (typeof sequence === "number") data = { ...data, sequence_number: sequence };
    response.write("event: " + event + "\ndata: " + JSON.stringify(data) + "\n\n");
  }

  function isUsefulOffline(prepared) {
    return Boolean(prepared.report) || /^(你好|不客气|我是离线日志助手)/.test(prepared.offlineText);
  }

  function offlineChatResponse(prepared, stream) {
    const id = engine.chatResponseId();
    const created = Math.floor(Date.now() / 1000);
    if (!stream) {
      return {
        id, object: "chat.completion", created, model,
        choices: [{ index: 0, message: { role: "assistant", content: prepared.offlineText }, finish_reason: "stop" }],
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
      };
    }
    return { id, created };
  }

  async function streamOfflineChat(response, prepared, id, created) {
    startSse(response, { "X-Aegis-Mode": "offline" });
    sseWrite(response, {
      id, object: "chat.completion.chunk", created, model,
      choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }]
    });
    for (const part of splitText(prepared.offlineText)) {
      sseWrite(response, {
        id, object: "chat.completion.chunk", created, model,
        choices: [{ index: 0, delta: { content: part }, finish_reason: null }]
      });
    }
    sseWrite(response, {
      id, object: "chat.completion.chunk", created, model,
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
    });
    sseWrite(response, "[DONE]");
    response.end();
  }

  async function handleChat(request, response, body) {
    validateChat(body);
    const prepared = await engine.prepareRequest(body, { mode: "chat", explicitLog: body.log });
    const stream = body.stream === true;
    if (!upstreamReady) {
      if (!isUsefulOffline(prepared)) {
        return sendError(response, 503, "尚未配置上游模型；当前仅支持离线日志规则和简单问候。", "server_error", "upstream_not_configured", { "X-Aegis-Mode": "offline" });
      }
      if (!stream) {
        return sendJson(response, 200, offlineChatResponse(prepared, false), { "X-Aegis-Mode": "offline" });
      }
      const ids = offlineChatResponse(prepared, true);
      return streamOfflineChat(response, prepared, ids.id, ids.created);
    }

    const controller = new AbortController();
    response.once("close", () => { if (!response.writableEnded) controller.abort(); });
    let upstreamCall;
    try {
      upstreamCall = await engine.callUpstream(upstream, body, prepared.enhancedMessages, stream, controller.signal);
    } catch {
      return sendError(response, 502, "上游模型暂时不可用，请稍后重试。", "upstream_error", "upstream_unavailable");
    }
    const { response: upstreamResponse, cleanup } = upstreamCall;
    try {
      if (!upstreamResponse.ok) {
        await upstreamResponse.body?.cancel().catch(() => {});
        return sendError(response, 502, "上游模型返回失败，未自动重试。", "upstream_error", "upstream_http_" + upstreamResponse.status);
      }
      if (!stream) {
        let data;
        try {
          data = await upstreamResponse.json();
        } catch {
          return sendError(response, 502, "上游模型返回了无法解析的响应。", "upstream_error", "invalid_upstream_response");
        }
        if (!data || typeof data !== "object" || data.error || !Array.isArray(data.choices)) {
          return sendError(response, 502, "上游模型返回了无效响应。", "upstream_error", "invalid_upstream_response");
        }
        data.model = model;
        data.usage = chatUsage(data.usage);
        return sendJson(response, 200, data, { "X-Aegis-Mode": "enhanced" });
      }

      const contentType = String(upstreamResponse.headers.get("content-type") || "");
      if (!contentType.includes("text/event-stream")) {
        let data;
        try { data = await upstreamResponse.json(); } catch { data = null; }
        const text = engine.textFromChatCompletion(data);
        if (!text) return sendError(response, 502, "上游模型未返回可用的流式内容。", "upstream_error", "invalid_upstream_response");
        const id = engine.chatResponseId();
        const created = Math.floor(Date.now() / 1000);
        startSse(response, { "X-Aegis-Mode": "enhanced" });
        sseWrite(response, { id, object: "chat.completion.chunk", created, model,
          choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] });
        sseWrite(response, { id, object: "chat.completion.chunk", created, model,
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: chatUsage(data?.usage) });
        sseWrite(response, "[DONE]");
        return response.end();
      }

      startSse(response, { "X-Aegis-Mode": "enhanced" });
      let doneSent = false;
      let failed = false;
      for await (const raw of engine.sseData(upstreamResponse.body)) {
        if (raw === "[DONE]") {
          sseWrite(response, "[DONE]");
          doneSent = true;
          break;
        }
        let chunk;
        try { chunk = JSON.parse(raw); } catch { continue; }
        if (!chunk || typeof chunk !== "object") continue;
        if (chunk.error) {
          failed = true;
          sseWrite(response, { error: { message: "上游流式响应中断。", type: "upstream_error", param: null, code: "upstream_stream_error" } });
          break;
        }
        chunk.model = model;
        sseWrite(response, chunk);
      }
      if (failed || !doneSent) sseWrite(response, "[DONE]");
      response.end();
    } catch {
      if (!response.headersSent) return sendError(response, 502, "上游模型连接中断。", "upstream_error", "upstream_stream_error");
      if (!response.destroyed) {
        sseWrite(response, { error: { message: "上游流式响应中断。", type: "upstream_error", param: null, code: "upstream_stream_error" } });
        sseWrite(response, "[DONE]");
        response.end();
      }
    } finally {
      cleanup();
    }
  }

  function responseObject({ id, messageId, status, text, usage, previousResponseId, createdAt }) {
    const completed = status === "completed";
    return {
      id,
      object: "response",
      created_at: createdAt,
      status,
      background: false,
      error: null,
      incomplete_details: null,
      instructions: null,
      max_output_tokens: null,
      model,
      output: completed ? [{
        id: messageId,
        type: "message",
        status: "completed",
        role: "assistant",
        content: [{ type: "output_text", text, annotations: [] }]
      }] : [],
      parallel_tool_calls: false,
      previous_response_id: previousResponseId || null,
      reasoning: { effort: null, summary: null },
      store: false,
      temperature: 1,
      text: { format: { type: "text" } },
      tool_choice: "auto",
      tools: [],
      top_p: 1,
      truncation: "disabled",
      usage: completed ? (usage || { input_tokens: 0, output_tokens: 0, total_tokens: 0,
        input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } }) : null,
      user: null,
      metadata: {}
    };
  }

  function storeResponseSession(id, messages, store) {
    if (store === false) return;
    const trimmed = engine.trimMessages(messages.filter(message =>
      message.role === "user" || message.role === "assistant"
    ), 40);
    sessions.delete(id);
    sessions.set(id, { messages: trimmed, expires: Date.now() + SESSION_TTL });
    while (sessions.size > MAX_SESSIONS) sessions.delete(sessions.keys().next().value);
  }

  function withPreviousContext(body) {
    if (!body.previous_response_id || typeof body.previous_response_id !== "string") return body;
    expireSessions();
    const session = sessions.get(body.previous_response_id);
    if (!session) return body;
    const prior = session.messages.map(message => ({ role: message.role, content: message.content }));
    let current;
    if (typeof body.input === "string") current = [{ role: "user", content: body.input }];
    else if (Array.isArray(body.input)) current = body.input;
    else current = [];
    return { ...body, input: [...prior, ...current] };
  }

  async function handleResponses(request, response, originalBody) {
    validateResponses(originalBody);
    const body = withPreviousContext(originalBody);
    const prepared = await engine.prepareRequest(body, { mode: "responses" });
    const stream = originalBody.stream === true;
    const id = engine.responseId();
    const messageId = "msg_" + randomBytes(12).toString("hex");
    const createdAt = Math.floor(Date.now() / 1000);
    const previousResponseId = typeof originalBody.previous_response_id === "string" ? originalBody.previous_response_id : null;

    async function finishNonStream(text, usage) {
      const obj = responseObject({ id, messageId, status: "completed", text, usage, previousResponseId, createdAt });
      storeResponseSession(id, [...prepared.messages, { role: "assistant", content: text }], originalBody.store);
      return sendJson(response, 200, obj, { "X-Aegis-Mode": upstreamReady ? "enhanced" : "offline" });
    }

    async function streamResponse(textChunks, usagePromise) {
      startSse(response, { "X-Aegis-Mode": upstreamReady ? "enhanced" : "offline" });
      let seq = 0;
      const created = responseObject({ id, messageId, status: "in_progress", text: "", usage: null, previousResponseId, createdAt });
      eventWrite(response, "response.created", { type: "response.created", response: created }, seq++);
      eventWrite(response, "response.in_progress", { type: "response.in_progress", response: created }, seq++);
      const item = { id: messageId, type: "message", status: "in_progress", role: "assistant", content: [] };
      eventWrite(response, "response.output_item.added", { type: "response.output_item.added", output_index: 0, item }, seq++);
      const part = { type: "output_text", text: "", annotations: [] };
      eventWrite(response, "response.content_part.added", { type: "response.content_part.added", item_id: messageId, output_index: 0, content_index: 0, part }, seq++);
      let fullText = "";
      let failure = false;
      try {
        for await (const partText of textChunks()) {
          if (!partText) continue;
          fullText += partText;
          eventWrite(response, "response.output_text.delta", { type: "response.output_text.delta", item_id: messageId, output_index: 0, content_index: 0, delta: partText }, seq++);
        }
      } catch {
        failure = true;
        eventWrite(response, "error", { type: "error", message: "上游流式响应中断。" }, seq++);
      }
      const usage = await Promise.resolve(usagePromise).catch(() => null);
      if (!failure) {
        eventWrite(response, "response.output_text.done", { type: "response.output_text.done", item_id: messageId, output_index: 0, content_index: 0, text: fullText }, seq++);
        eventWrite(response, "response.content_part.done", { type: "response.content_part.done", item_id: messageId, output_index: 0, content_index: 0,
          part: { type: "output_text", text: fullText, annotations: [] } }, seq++);
        const completedItem = { id: messageId, type: "message", status: "completed", role: "assistant",
          content: [{ type: "output_text", text: fullText, annotations: [] }] };
        eventWrite(response, "response.output_item.done", { type: "response.output_item.done", output_index: 0, item: completedItem }, seq++);
        const completed = responseObject({ id, messageId, status: "completed", text: fullText, usage,
          previousResponseId, createdAt });
        storeResponseSession(id, [...prepared.messages, { role: "assistant", content: fullText }], originalBody.store);
        eventWrite(response, "response.completed", { type: "response.completed", response: completed }, seq++);
      }
      response.end();
    }

    if (!upstreamReady) {
      if (!isUsefulOffline(prepared)) {
        return sendError(response, 503, "尚未配置上游模型；当前仅支持离线日志规则和简单问候。", "server_error", "upstream_not_configured", { "X-Aegis-Mode": "offline" });
      }
      if (!stream) return finishNonStream(prepared.offlineText, null);
      return streamResponse(async function* () {
        for (const part of splitText(prepared.offlineText)) yield part;
      }, null);
    }

    const controller = new AbortController();
    response.once("close", () => { if (!response.writableEnded) controller.abort(); });
    let upstreamCall;
    try {
      upstreamCall = await engine.callUpstream(upstream, body, prepared.enhancedMessages, stream, controller.signal);
    } catch {
      return sendError(response, 502, "上游模型暂时不可用，请稍后重试。", "upstream_error", "upstream_unavailable");
    }
    const { response: upstreamResponse, cleanup } = upstreamCall;
    try {
      if (!upstreamResponse.ok) {
        await upstreamResponse.body?.cancel().catch(() => {});
        return sendError(response, 502, "上游模型返回失败，未自动重试。", "upstream_error", "upstream_http_" + upstreamResponse.status);
      }
      if (!stream) {
        let data;
        try { data = await upstreamResponse.json(); } catch { return sendError(response, 502, "上游模型返回了无法解析的响应。", "upstream_error", "invalid_upstream_response"); }
        if (!data || typeof data !== "object" || data.error || !Array.isArray(data.choices)) {
          return sendError(response, 502, "上游模型返回了无效响应。", "upstream_error", "invalid_upstream_response");
        }
        return finishNonStream(engine.textFromChatCompletion(data), engine.mapUsage(data.usage));
      }

      const contentType = String(upstreamResponse.headers.get("content-type") || "");
      if (!contentType.includes("text/event-stream")) {
        let data;
        try { data = await upstreamResponse.json(); } catch { data = null; }
        const text = engine.textFromChatCompletion(data);
        if (!text) return sendError(response, 502, "上游模型未返回可用的流式内容。", "upstream_error", "invalid_upstream_response");
        return streamResponse(async function* () { yield text; }, engine.mapUsage(data?.usage));
      }

      let resolvedUsage;
      const usagePromise = new Promise(resolve => { resolvedUsage = resolve; });
      let streamFailed = false;
      return streamResponse(async function* () {
        try {
          for await (const raw of engine.sseData(upstreamResponse.body)) {
            if (raw === "[DONE]") break;
            let chunk;
            try { chunk = JSON.parse(raw); } catch { continue; }
            if (!chunk || typeof chunk !== "object") continue;
            if (chunk.error) { streamFailed = true; throw new Error("upstream_stream_error"); }
            if (chunk.usage && resolvedUsage) resolvedUsage(engine.mapUsage(chunk.usage));
            const delta = chunk.choices?.[0]?.delta?.content ?? chunk.choices?.[0]?.text ?? "";
            if (typeof delta === "string" && delta) yield delta;
          }
        } finally {
          if (resolvedUsage) resolvedUsage(null);
        }
      }, usagePromise).catch(async error => {
        if (streamFailed) return;
        throw error;
      }).finally(() => cleanup());
    } catch (error) {
      cleanup();
      if (!response.headersSent) return sendError(response, 502, "上游模型连接中断。", "upstream_error", "upstream_stream_error");
      if (!response.destroyed) response.end();
    }
  }

  const server = http.createServer({ requestTimeout: 30000, headersTimeout: 15000 }, async (request, response) => {
    try {
      const url = new URL(request.url, "http://localhost");
      if (request.method === "GET" && url.pathname === "/health") {
        return sendJson(response, 200, {
          status: "ok",
          model,
          mode: upstreamReady ? "enhanced" : "offline",
          endpoints: ["/v1/models", "/v1/chat/completions", "/v1/responses", "/v1/security/check"]
        });
      }
      if (!authorized(request)) {
        return sendError(response, 401, "API Key 无效。", "authentication_error", "invalid_api_key");
      }
      if (request.method === "GET" && url.pathname === "/v1/models") {
        return sendJson(response, 200, {
          object: "list",
          data: [{ id: model, object: "model", created: Math.floor(Date.now() / 1000), owned_by: "aegis" }]
        });
      }
      if (request.method === "POST" && url.pathname === "/v1/security/check") {
        const body = await readJson(request);
        const result = await securityService.performSecurityCheck(body, {
          fetchImpl: upstream.fetchImpl,
          toolFetch: upstream.toolFetch,
          allowlist: options.allowlist || process.env.AEGIS_ALLOWED_DOMAINS || "example.com",
          upstreamBaseUrl: upstream.baseUrl,
          upstreamApiKey: upstream.apiKey,
          upstreamModel: upstream.model,
          upstreamTimeoutMs: upstream.timeoutMs
        });
        return sendJson(response, 200, result, { "X-Aegis-Mode": "security-check" });
      }
      if ((request.method === "POST" && (url.pathname === "/v1/chat/completions" || url.pathname === "/v1/responses"))) {
        const body = await readJson(request);
        if (url.pathname === "/v1/chat/completions") return await handleChat(request, response, body);
        return await handleResponses(request, response, body);
      }
      if (["/v1/models", "/v1/chat/completions", "/v1/responses", "/v1/security/check"].includes(url.pathname)) {
        return sendError(response, 405, "请求方法不支持。", "invalid_request_error", "method_not_allowed");
      }
      return sendError(response, 404, "接口不存在。", "invalid_request_error", "not_found");
    } catch (error) {
      if (!error || typeof error !== "object") error = new Error("request_failed");
      if (!response.headersSent && !response.destroyed) {
        const status = Number.isInteger(error.status) ? error.status : 500;
        return sendError(response, status, error.message && status < 500 ? error.message : "请求处理失败。",
          status >= 500 ? "server_error" : "invalid_request_error", error.code || null);
      }
    }
  });
  server.maxConnections = 64;
  server.on("close", () => { clearInterval(timer); sessions.clear(); });
  return { server, key, model };
}

if (require.main === module) {
  const portArg = process.argv.slice(2).find(arg => arg.startsWith("--port="));
  const port = portArg ? Number(portArg.slice("--port=".length)) : Number(process.env.AEGIS_PORT || DEFAULT_PORT);
  const host = process.env.AEGIS_HOST || "127.0.0.1";
  const configuredKey = (process.env.AEGIS_API_KEY || "").trim();
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    console.error("AEGIS_PORT / --port 必须是 1024–65535 的整数。");
    process.exitCode = 1;
  } else if (!configuredKey && !process.stdout.isTTY) {
    console.error("非交互启动必须通过 AEGIS_API_KEY 配置 API Key，避免把临时密钥写入日志。");
    process.exitCode = 1;
  } else {
    const upstreamBaseUrl = process.env.AEGIS_UPSTREAM_BASE_URL || "";
    const upstreamApiKey = process.env.AEGIS_UPSTREAM_API_KEY || "";
    const upstreamModel = process.env.AEGIS_UPSTREAM_MODEL || "";
    const aliases = (process.env.AEGIS_MODEL_ALIASES || "").split(",").map(value => value.trim()).filter(Boolean);
    if (Boolean(upstreamBaseUrl) !== Boolean(upstreamApiKey) || (upstreamBaseUrl && !upstreamModel)) {
      console.error("上游配置不完整：AEGIS_UPSTREAM_BASE_URL、AEGIS_UPSTREAM_API_KEY、AEGIS_UPSTREAM_MODEL 需要同时设置。");
      process.exitCode = 1;
    } else {
      const { server, key, model } = createAegisServer({
        apiKey: configuredKey || undefined,
        model: process.env.AEGIS_MODEL || DEFAULT_MODEL,
        modelAliases: aliases,
        upstreamBaseUrl,
        upstreamApiKey,
        upstreamModel,
        upstreamTimeoutMs: Number(process.env.AEGIS_UPSTREAM_TIMEOUT_MS || 180000) || 180000
      });
      server.on("error", error => {
        console.error("Aegis API 启动失败：" + (error.code || "unknown"));
        process.exitCode = 1;
      });
      server.listen(port, host, () => {
        const base = "http://" + host + ":" + port;
        console.log("Aegis API  " + base + "/v1");
        console.log("模型  " + model + " · " + (upstreamBaseUrl && upstreamApiKey && upstreamModel ? "上游增强模式" : "离线规则模式"));
        console.log("健康检查  " + base + "/health");
        if (!configuredKey) {
          console.log("本次临时 API Key（仅本次运行有效，请勿分享）：");
          console.log(key);
        } else {
          console.log("API Key 已由 AEGIS_API_KEY 配置（不显示）。");
        }
        console.log("按 Ctrl+C 退出。");
      });
    }
  }
}

module.exports = { createAegisServer };