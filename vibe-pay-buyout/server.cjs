"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const http = require("node:http");

const DEFAULT_PORT = 8795;
const DEFAULT_PRODUCT_ID = "DIRECT_0818ab29b9ce3042b8744ef1b01fa900";
const API_PREFIX = "alipay.aipay.nowpaydirect.";
const MAX_BODY = 64 * 1024;

function envConfig(overrides = {}) {
  return {
    host: overrides.host || process.env.VIBE_PAY_HOST || "0.0.0.0",
    port: Number(overrides.port || process.env.VIBE_PAY_PORT || DEFAULT_PORT),
    apiKey: overrides.apiKey || process.env.VIBE_PAY_API_KEY || process.env.PAYMENT_API_KEY || "",
    upstreamBaseUrl: overrides.upstreamBaseUrl || process.env.VIBE_PAY_BASE_URL || "",
    upstreamApiKey: overrides.upstreamApiKey || process.env.VIBE_PAY_API_KEY_UPSTREAM || "",
    outProductId: overrides.outProductId || process.env.VIBE_PAY_OUT_PRODUCT_ID || DEFAULT_PRODUCT_ID,
    stateFile: overrides.stateFile || process.env.VIBE_PAY_STATE_FILE || "/data/vibe-pay-state.json",
    timeoutMs: Number(overrides.timeoutMs || process.env.VIBE_PAY_TIMEOUT_MS || 15000),
    fetchImpl: overrides.fetchImpl || fetch
  };
}

function paymentError(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

async function readBody(request, maxBytes = MAX_BODY) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBytes) throw paymentError(413, "request_too_large", "请求体过大。");
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not object");
    return parsed;
  } catch {
    throw paymentError(400, "invalid_json", "请求体必须是有效的 JSON 对象。");
  }
}

function safeUserId(value) {
  if (typeof value === "number" && Number.isFinite(value)) value = String(value);
  if (typeof value !== "string") return "";
  return value.trim().slice(0, 128);
}

function parseRpcResponse(value) {
  if (!value || typeof value !== "object") return value;
  return value.data && typeof value.data === "object" ? value.data : value;
}

function extractResult(value) {
  const obj = parseRpcResponse(value);
  if (!obj || typeof obj !== "object") return {};
  const result = obj.result && typeof obj.result === "object" ? obj.result : obj;
  return result.data && typeof result.data === "object" ? result.data : result;
}

function isOkResponse(value) {
  const obj = parseRpcResponse(value);
  if (!obj) return false;
  if (obj.success === false || obj.ok === false || obj.error) return false;
  if (typeof obj.code === "number") return obj.code === 0 || obj.code === 200;
  if (typeof obj.code === "string") return ["0", "200", "ok", "success"].includes(obj.code.toLowerCase());
  return true;
}

function extractExpiry(value) {
  const result = extractResult(value);
  const candidates = [
    result.expireAt, result.expiredAt, result.expiresAt, result.validUntil,
    result.validEnd, result.endTime, result.end_at, result.validTo,
    result.purchaseExpireAt, result.purchaseExpiredAt, result.entitlementExpireAt,
    result.rightsExpireAt, result.periodEnd, result.period_end
  ];
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === null || candidate === "") continue;
    if (typeof candidate === "number") {
      const date = new Date(candidate < 1e12 ? candidate * 1000 : candidate);
      if (!Number.isNaN(date.getTime())) return date.toISOString();
    }
    if (typeof candidate === "string") {
      const date = new Date(candidate);
      if (!Number.isNaN(date.getTime())) return date.toISOString();
    }
  }
  return null;
}

function extractEntitled(value) {
  const result = extractResult(value);
  const candidates = [result.entitled, result.hasRight, result.hasRights, result.owned, result.purchased, result.paid, result.valid, result.active];
  for (const candidate of candidates) if (typeof candidate === "boolean") return candidate;
  if (typeof result.status === "string") {
    return ["active", "valid", "purchased", "paid", "completed", "success", "true"].includes(result.status.toLowerCase());
  }
  return Boolean(extractExpiry(value)) && isOkResponse(value);
}

class StateStore {
  constructor(file) {
    this.file = file;
    this.state = { orders: {}, purchases: {} };
    this.loaded = false;
    this.writeQueue = Promise.resolve();
  }
  async load() {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const parsed = JSON.parse(await fs.readFile(this.file, "utf8"));
      if (parsed && typeof parsed === "object") this.state = parsed;
    } catch {
      this.state = { orders: {}, purchases: {} };
    }
  }
  async save() {
    this.writeQueue = this.writeQueue.then(async () => {
      await fs.mkdir(path.dirname(this.file), { recursive: true });
      const tmp = this.file + ".tmp-" + process.pid;
      await fs.writeFile(tmp, JSON.stringify(this.state, null, 2), { mode: 0o600 });
      await fs.rename(tmp, this.file);
    });
    return this.writeQueue;
  }
  async setPurchase(userId, purchase) {
    await this.load(); this.state.purchases[userId] = purchase; await this.save(); return purchase;
  }
  async setOrder(orderId, order) {
    await this.load(); this.state.orders[orderId] = order; await this.save(); return order;
  }
}

async function rpcRequest(config, method, params, signal) {
  if (!config.upstreamBaseUrl || !config.upstreamApiKey) {
    throw paymentError(503, "vibe_pay_not_configured", "服务端尚未配置 Vibe Pay 网关地址或密钥。");
  }
  const base = String(config.upstreamBaseUrl).replace(/\/+$/, "");
  const url = base + "/" + API_PREFIX + method;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(new Error("upstream_timeout")), config.timeoutMs || 15000);
  const abort = () => controller.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  }
  try {
    const response = await (config.fetchImpl || fetch)(url, {
      method: "POST",
      redirect: "error",
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer " + config.upstreamApiKey,
        "X-API-Key": config.upstreamApiKey
      },
      body: JSON.stringify({ method: API_PREFIX + method, params })
    });
    const text = await response.text();
    let data; try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
    if (!response.ok) throw paymentError(502, "vibe_pay_http_" + response.status, "Vibe Pay 网关返回失败。");
    if (!isOkResponse(data)) throw paymentError(502, "vibe_pay_rpc_failed", "Vibe Pay 查询失败。");
    return data;
  } catch (error) {
    if (error?.status) throw error;
    if (error?.name === "AbortError" || String(error?.message || "").includes("timeout")) throw paymentError(504, "vibe_pay_timeout", "Vibe Pay 网关超时。");
    throw paymentError(502, "vibe_pay_unavailable", "Vibe Pay 网关暂时不可用。");
  } finally {
    clearTimeout(timeout);
    if (signal) signal.removeEventListener("abort", abort);
  }
}

async function queryCharge(config, userId, signal) {
  const data = await rpcRequest(config, "charge.query", { outProductId: config.outProductId, externalBuyerId: userId }, signal);
  const result = extractResult(data);
  return {
    raw: data,
    productId: String(result.outProductId || result.productId || config.outProductId),
    entitled: extractEntitled(data),
    expiresAt: extractExpiry(data)
  };
}

async function consultPurchase(config, userId, signal) {
  const data = await rpcRequest(config, "purchase.consult", { outProductId: config.outProductId, externalBuyerId: userId }, signal);
  return { raw: data, entitled: extractEntitled(data), expiresAt: extractExpiry(data) };
}

async function checkPurchase(config, store, userId, signal) {
  const charge = await queryCharge(config, userId, signal);
  if (!charge.entitled) {
    const consulted = await consultPurchase(config, userId, signal);
    return { entitled: consulted.entitled, expiresAt: consulted.expiresAt, source: "purchase.consult" };
  }
  return { entitled: true, expiresAt: charge.expiresAt, source: "charge.query" };
}

function sendJson(response, status, data) {
  if (response.headersSent || response.destroyed) return;
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
  response.end(JSON.stringify(data));
}

function requireApiKey(request, config) {
  if (!config.apiKey) return true;
  const header = String(request.headers.authorization || "");
  const token = header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : String(request.headers["x-api-key"] || "").trim();
  return token === config.apiKey;
}

function createServer(options = {}) {
  const config = envConfig(options);
  const store = options.store || new StateStore(config.stateFile);
  const server = http.createServer(async (request, response) => {
    try {
      const url = new URL(request.url, "http://localhost");
      if (request.method === "GET" && (url.pathname === "/health" || url.pathname === "/")) {
        return sendJson(response, 200, { status: "ok", service: "vibe-pay-buyout", productId: config.outProductId, configured: Boolean(config.upstreamBaseUrl && config.upstreamApiKey) });
      }
      if (!requireApiKey(request, config)) return sendJson(response, 401, { error: { code: "invalid_api_key", message: "API Key 无效。" } });
      if (request.method === "GET" && (url.pathname === "/v1/purchase/status" || url.pathname === "/v1/buyout/status")) {
        const userId = safeUserId(url.searchParams.get("externalBuyerId") || url.searchParams.get("userId"));
        if (!userId) throw paymentError(400, "missing_external_buyer_id", "缺少 externalBuyerId。");
        const result = await checkPurchase(config, store, userId);
        await store.setPurchase(userId, result);
        return sendJson(response, 200, { ...result, externalBuyerId: userId, outProductId: config.outProductId });
      }
      if (request.method === "POST" && (url.pathname === "/v1/purchase/consult" || url.pathname === "/v1/buyout/consult")) {
        const body = await readBody(request);
        const userId = safeUserId(body.externalBuyerId || body.userId);
        if (!userId) throw paymentError(400, "missing_external_buyer_id", "缺少 externalBuyerId。");
        const result = await checkPurchase(config, store, userId);
        await store.setPurchase(userId, result);
        return sendJson(response, 200, { ...result, externalBuyerId: userId, outProductId: config.outProductId });
      }
      if (request.method === "GET" && (url.pathname === "/v1/purchase/charge" || url.pathname === "/v1/buyout/charge")) {
        const userId = safeUserId(url.searchParams.get("externalBuyerId") || url.searchParams.get("userId"));
        if (!userId) throw paymentError(400, "missing_external_buyer_id", "缺少 externalBuyerId。");
        const result = await queryCharge(config, userId);
        await store.setOrder(userId, { result, checkedAt: new Date().toISOString() });
        return sendJson(response, 200, { ...result, externalBuyerId: userId, outProductId: config.outProductId });
      }
      return sendJson(response, 404, { error: { code: "not_found", message: "接口不存在。" } });
    } catch (error) {
      const status = Number.isInteger(error?.status) ? error.status : 500;
      return sendJson(response, status, { error: { code: error?.code || "payment_error", message: status < 500 ? error.message : "Vibe Pay 服务处理失败。" } });
    }
  });
  server.requestTimeout = 30000;
  server.headersTimeout = 15000;
  server.maxConnections = 32;
  return { server, config, store };
}

if (require.main === module) {
  const { server, config } = createServer();
  server.on("error", error => { console.error("Vibe Pay buyout server error: " + (error.code || "unknown")); process.exitCode = 1; });
  server.listen(config.port, config.host, () => console.log("Vibe Pay buyout API listening on http://" + config.host + ":" + config.port));
}

module.exports = { API_PREFIX, DEFAULT_PRODUCT_ID, StateStore, checkPurchase, consultPurchase, createServer, envConfig, extractEntitled, extractExpiry, queryCharge, rpcRequest };