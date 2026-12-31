"use strict";

const dns = require("node:dns/promises");
const net = require("node:net");

const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_MAX_BODY = 64 * 1024;
const DEFAULT_MAX_REDIRECTS = 3;

function publicError(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

function isPrivateIPv4(address) {
  const parts = address.split(".").map(Number);
  if (parts.length !== 4 || parts.some(part => !Number.isInteger(part))) return true;
  const [a, b] = parts;
  return a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) ||
    (a === 198 && (b === 18 || b === 19));
}

function isPrivateIPv6(address) {
  const value = address.toLowerCase().split("%")[0];
  return value === "::" || value === "::1" || value.startsWith("fc") ||
    value.startsWith("fd") || /^fe[89ab]/.test(value) ||
    value.startsWith("ff") || value.startsWith("fec0");
}

function isPublicAddress(address) {
  const family = net.isIP(address);
  if (family === 4) return !isPrivateIPv4(address);
  if (family === 6) return !isPrivateIPv6(address);
  return false;
}

function normalizeHostname(value) {
  return String(value || "").trim().toLowerCase().replace(/\.$/, "");
}

function allowedHostname(hostname, allowlist) {
  const host = normalizeHostname(hostname);
  return Boolean(host) && allowlist.some(entry => {
    const suffix = normalizeHostname(entry);
    return host === suffix || host.endsWith("." + suffix);
  });
}

function parseAllowedDomains(value) {
  if (Array.isArray(value)) return value.flatMap(parseAllowedDomains);
  return String(value || "").split(",").map(normalizeHostname).filter(Boolean);
}

function validateUrl(raw, allowlist) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw publicError(400, "invalid_url", "url 必须是有效的 http/https URL。");
  }
  if (!["http:", "https:"].includes(url.protocol)) {
    throw publicError(400, "unsupported_protocol", "只允许 http 或 https。");
  }
  if (url.username || url.password) {
    throw publicError(400, "url_credentials_not_allowed", "URL 不允许包含用户名或密码。");
  }
  if (!allowedHostname(url.hostname, allowlist)) {
    throw publicError(403, "host_not_allowed", "目标域名不在授权白名单内。");
  }
  return url;
}

async function resolveAndValidate(hostname, options = {}) {
  const host = normalizeHostname(hostname);
  if (!host || net.isIP(host)) {
    if (!isPublicAddress(host)) throw publicError(403, "private_address", "目标地址不在允许范围内。");
    return [host];
  }
  let records;
  try {
    records = await (options.lookup || dns.lookup)(host, { all: true });
  } catch {
    throw publicError(400, "dns_resolution_failed", "目标域名无法解析。");
  }
  const addresses = [...new Set((records || []).map(record =>
    typeof record === "string" ? record : record.address).filter(Boolean))];
  if (!addresses.length) throw publicError(400, "dns_resolution_failed", "目标域名没有可用地址。");
  if (addresses.some(address => !isPublicAddress(address))) {
    throw publicError(403, "private_address", "目标解析到内网、回环或保留地址，已拒绝。");
  }
  return addresses;
}

function validateTarget(target, allowlist) {
  if (typeof target !== "string" || !target.trim()) {
    throw publicError(400, "missing_target", "缺少 target。");
  }
  const raw = target.trim();
  if (raw.includes("://")) return { target: raw, url: validateUrl(raw, allowlist) };
  const host = normalizeHostname(raw);
  if (!host || !allowedHostname(host, allowlist)) {
    throw publicError(403, "host_not_allowed", "目标域名不在授权白名单内。");
  }
  const hasPort = host.includes(":") && !net.isIPv6(host);
  return { target: raw, host: hasPort ? host.slice(0, host.lastIndexOf(":")) : host };
}

async function readLimited(response, maxBytes) {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      size += value.length;
      if (size > maxBytes) {
        chunks.push(value.slice(0, Math.max(0, maxBytes - (size - value.length))));
        break;
      }
      chunks.push(value);
    }
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  return Buffer.concat(chunks).slice(0, maxBytes);
}

async function fetchWithRedirects(initialUrl, options = {}) {
  const allowlist = options.allowlist || [];
  const fetchImpl = options.fetchImpl || fetch;
  const redirect = options.redirect || "manual";
  if (redirect !== "manual") throw new Error("redirect must remain manual");
  const timeoutMs = options.timeoutMs || DEFAULT_TIMEOUT_MS;
  const maxBody = options.maxBody || DEFAULT_MAX_BODY;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const headers = {
    "User-Agent": "Aegis-Readonly-Security-Check/1.0",
    Accept: "text/html,application/json;q=0.9,*/*;q=0.1",
    ...(options.headers || {})
  };
  let current = validateUrl(initialUrl, allowlist);
  for (let hop = 0; hop <= maxRedirects; hop++) {
    await resolveAndValidate(current.hostname, options);
    const response = await fetchImpl(current, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
      headers
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => {});
      if (!location) throw publicError(502, "invalid_redirect", "上游返回了没有 Location 的重定向。");
      if (hop === maxRedirects) throw publicError(502, "too_many_redirects", "重定向次数过多。");
      current = new URL(location, current);
      validateUrl(current.href, allowlist);
      continue;
    }
    const body = await readLimited(response, maxBody);
    return { response, url: current, body };
  }
  throw publicError(502, "too_many_redirects", "重定向次数过多。");
}

async function resolveAssetTool(domain, allowlist, options = {}) {
  const checked = validateTarget(domain, allowlist);
  const addresses = await resolveAndValidate(checked.url?.hostname || checked.host, options);
  return { target: checked.target, addresses };
}

async function httpFingerprintTool(url, allowlist, options = {}) {
  const result = await fetchWithRedirects(url, { ...options, allowlist });
  return {
    target: result.url.href,
    status_code: result.response.status,
    headers: Object.fromEntries([...result.response.headers.entries()]
      .filter(([name]) => name !== "set-cookie")
      .map(([name, value]) => [name, value.slice(0, 2048)])),
    body_sample: result.body.toString("utf8").slice(0, 4096)
  };
}

const TOOL_DEFINITIONS = [
  {
    name: "resolve_asset",
    description: "只读解析白名单域名，返回公网 IP 地址。",
    parameters: {
      type: "object",
      properties: { domain: { type: "string" } },
      required: ["domain"],
      additionalProperties: false
    }
  },
  {
    name: "http_fingerprint",
    description: "对白名单 URL 执行单次只读 HTTP GET，返回状态码、响应头和小段正文样本。",
    parameters: {
      type: "object",
      properties: { url: { type: "string" } },
      required: ["url"],
      additionalProperties: false
    }
  }
];

async function executeTool(name, args, context) {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    throw publicError(400, "invalid_tool_args", "工具参数必须是对象。");
  }
  if (name === "resolve_asset") {
    return resolveAssetTool(args.domain, context.allowlist, context);
  }
  if (name === "http_fingerprint") {
    return httpFingerprintTool(args.url, context.allowlist, context);
  }
  throw publicError(400, "tool_not_allowed", "工具不在只读白名单内。");
}

module.exports = {
  DEFAULT_MAX_BODY,
  DEFAULT_MAX_REDIRECTS,
  DEFAULT_TIMEOUT_MS,
  TOOL_DEFINITIONS,
  allowedHostname,
  executeTool,
  fetchWithRedirects,
  httpFingerprintTool,
  isPrivateIPv4,
  isPrivateIPv6,
  isPublicAddress,
  normalizeHostname,
  parseAllowedDomains,
  resolveAndValidate,
  resolveAssetTool,
  validateTarget,
  validateUrl
};