"use strict";

const { timingSafeEqual } = require("node:crypto");
const engine = require("./engine.cjs");
const security = require("./security-check.cjs");
const tools = require("./security-tools.cjs");

function parseAllowlist(value) {
  if (Array.isArray(value)) return tools.parseAllowedDomains(value);
  return tools.parseAllowedDomains(value || process.env.AEGIS_ALLOWED_DOMAINS || "example.com");
}

async function performSecurityCheck(body, options = {}) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw security.securityError(400, "invalid_body", "请求体必须是 JSON 对象。");
  }
  const target = typeof body.target === "string" ? body.target.trim() : "";
  if (!target) throw security.securityError(400, "missing_target", "缺少 target。");
  const allowlist = parseAllowlist(options.allowlist);
  const targetInfo = tools.validateTarget(target, allowlist);
  const authorizationId = typeof body.authorization_id === "string" ? body.authorization_id.trim() : "";
  if (!authorizationId) {
    throw security.securityError(403, "authorization_required", "需要 authorization_id 才能执行授权范围内的检查。");
  }
  const checkTarget = targetInfo.url ? targetInfo.url.href : targetInfo.host;
  const config = {
    baseUrl: options.upstreamBaseUrl || process.env.AEGIS_UPSTREAM_BASE_URL || "",
    apiKey: options.upstreamApiKey || process.env.AEGIS_UPSTREAM_API_KEY || "",
    model: options.upstreamModel || process.env.AEGIS_UPSTREAM_MODEL || "",
    timeoutMs: Number(options.upstreamTimeoutMs || process.env.AEGIS_UPSTREAM_TIMEOUT_MS || 30000) || 30000,
    fetchImpl: options.fetchImpl || fetch
  };
  if (!config.baseUrl || !config.apiKey || !config.model) {
    throw security.securityError(503, "upstream_not_configured", "尚未配置模型上游。");
  }
  const userPrompt = typeof body.prompt === "string" && body.prompt.trim()
    ? body.prompt.trim()
    : `检查 ${checkTarget} 的 HTTP 安全配置；只使用只读工具，并给出证据与修复建议。`;
  if (userPrompt.length > 20000) throw security.securityError(413, "prompt_too_large", "prompt 过长。");
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 45000);
  timeout.unref?.();
  try {
    const messages = [
      { role: "system", content: security.SECURITY_PROMPT },
      { role: "user", content: `授权 ID：${authorizationId}\n目标：${checkTarget}\n任务：${userPrompt}` }
    ];
    const toolsUsed = [];
    const toolEvidence = [];
    const first = await security.modelJson(config, security.upstreamSecurityPayload(body, messages, config.model, true), controller.signal);
    const calls = security.normalizeToolCalls(first.message);
    if (calls.length === 0) {
      const text = security.messageText(first.message);
      const parsed = security.extractJsonObject(text);
      return security.validateResult(parsed);
    }
    const call = calls.find(item => item.name === "http_fingerprint" && (typeof item.arguments === "string" ? item.arguments.includes("url") : item.arguments?.url)) || calls[0];
    const args = security.parseArguments(call.arguments);
    const checkedArgs = security.validateToolArgs(call.name, args);
    let result;
    try {
      result = await tools.executeTool(call.name, checkedArgs, {
        allowlist,
        lookup: options.lookup,
        fetchImpl: options.toolFetch || options.fetchImpl || fetch,
        timeoutMs: 5000,
        maxBody: 64 * 1024
      });
    } catch (error) {
      if (error?.status) throw error;
      throw security.securityError(502, "tool_execution_failed", "只读工具执行失败。");
    }
    toolsUsed.push(call.name);
    toolEvidence.push({ tool: call.name, result });
    messages.push({
      role: "assistant",
      content: null,
      tool_calls: [{
        id: call.id,
        type: "function",
        function: { name: call.name, arguments: JSON.stringify(checkedArgs) }
      }]
    });
    messages.push({
      role: "tool",
      tool_call_id: call.id,
      content: JSON.stringify(result).slice(0, 9000)
    });
    messages.push({
      role: "user",
      content: "请根据以上只读工具证据输出最终 JSON；不要添加未获得证据支持的结论。"
    });
    const finalPayload = security.upstreamSecurityPayload(body, messages, config.model, false);
    const final = await security.modelJson(config, finalPayload, controller.signal);
    const parsed = security.extractJsonObject(security.messageText(final.message));
    const out = security.validateResult(parsed);
    out.tools_used = [...new Set([...out.tools_used, ...toolsUsed])];
    if (!out.target) out.target = checkTarget;
    if (!out.findings.length) {
      out.findings = toolEvidence.flatMap(item => {
        const headers = item.result?.headers || {};
        const missingHsts = item.tool === "http_fingerprint" && !headers["strict-transport-security"];
        return missingHsts ? [{
          type: "missing_security_header",
          evidence: "HTTP 响应头中未发现 strict-transport-security",
          confidence: "high",
          recommendation: "对 HTTPS 站点启用 HSTS，并设置合理的 max-age。"
        }] : [];
      });
    }
    return out;
  } finally {
    clearTimeout(timeout);
  }
}

function authorizedSecurity(request, key) {
  const header = String(request.headers.authorization || "");
  let token = header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
  if (!token) token = String(request.headers["x-api-key"] || "").trim();
  const a = Buffer.from(token);
  const b = Buffer.from(key);
  return a.length === b.length && timingSafeEqual(a, b);
}

module.exports = { authorizedSecurity, parseAllowlist, performSecurityCheck };