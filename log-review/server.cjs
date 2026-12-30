"use strict";
const http = require("node:http");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { randomBytes, timingSafeEqual } = require("node:crypto");
const { analyze, statistics } = require("./analyzer.js");
const { answer } = require("./review.js");
const { toFacts, opinion } = require("./advisor.cjs");

const host = "127.0.0.1";
const maxSessions = 64;
const lifetime = 15 * 60 * 1000;
const maxBody = 4 * 1024 * 1024;

const assets = new Map([
  ["/", "index.html"], ["/style.css", "style.css"], ["/analyzer.js", "analyzer.js"],
  ["/review.js", "review.js"], ["/page.js", "page.js"]
]);

function createReviewServer({ officialKey = "", transport } = {}) {
  const key = "sk-" + randomBytes(32).toString("hex");
  const expected = Buffer.from("Bearer " + key);
  const sessions = new Map();
  let working = false;
  function expire() {
    const now = Date.now();
    for (const [id, state] of sessions) {
      if (state.expires <= now) sessions.delete(id);
    }
  }
  const timer = setInterval(expire, 60000);
  timer.unref();

  const server = http.createServer({ requestTimeout: 15000, headersTimeout: 10000 }, async (request, response) => {
    const begin = performance.now();
    function send(status, data) {
      response.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'"
      });
      response.end(JSON.stringify(data));
    }
    try {
      const authority = request.headers.host;
      if (request.socket.localAddress !== host ||
          (request.headers.origin && request.headers.origin !== "http://" + authority) ||
          ![host, "localhost"].some(name => authority === name + ":" + request.socket.localPort))
        return send(403, { error: "只允许本机客户端。" });
      if (request.method === "GET" && assets.has(request.url)) {
        const file = assets.get(request.url);
        let content = readFileSync(join(__dirname, file), "utf8");
        const type = file.endsWith(".js") ? "text/javascript" : file.endsWith(".css") ? "text/css" : "text/html";
        if (file === "index.html" && officialKey) {
          content = content.replace("connect-src 'none'", "connect-src 'self'")
            .replace('id="expert" hidden', 'id="expert"')
            .replace("本地处理 · 无需联网", "本地分析 · 可选在线复核")
            .replace("仅在当前页面处理 · 不上传日志 · 未调用模型", "本地分析 · 在线复核仅提交分类计数");
        }
        response.writeHead(200, { "Content-Type": type + "; charset=utf-8", "Cache-Control": "no-store",
          "X-Frame-Options": "DENY", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer" });
        return response.end(content);
      }
      if (request.method === "GET" && request.url === "/health")
        return send(200, { mode: "offline-rules", ready: true });
      const auth = Buffer.from(request.headers.authorization || "");
      if (auth.length !== expected.length || !timingSafeEqual(auth, expected))
        return send(401, { error: "本机访问密钥无效。" });
      const reviewAdvice = request.url === "/v1/opinion";
      if (request.method !== "POST" || (!reviewAdvice && request.url !== "/v1/review"))
        return send(404, { error: "接口不存在。" });
      if (!/^application\/json(?:\s*;|$)/i.test(request.headers["content-type"] || ""))
        return send(415, { error: "请使用 JSON。" });
      const chunks = [];
      let size = 0;
      for await (const part of request) {
        size += part.length;
        if (size > maxBody) return send(413, { error: "请求超过 4 MiB。" });
        chunks.push(part);
      }
      let body;
      try {
        body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
      } catch {
        return send(400, { error: "请求必须是有效的 UTF-8 JSON。" });
      }
      if (reviewAdvice) {
        if (!officialKey) return send(503, { error: "未开启在线复核。" });
        if (working) return send(429, { error: "已有复核正在进行。" });
        try { toFacts(body); } catch { return send(400, { error: "只接受固定类别的计数。" }); }
        const controller = new AbortController();
        response.once("close", () => controller.abort());
        working = true;
        try {
          const result = await opinion(body, officialKey, { transport, signal: controller.signal });
          return send(200, result);
        } catch {
          if (!response.destroyed) return send(502, { error: "未取得有效复核意见。原有统计仍可用，未自动重试。" });
          return;
        } finally {
          working = false;
        }
      }
      if (!body || typeof body !== "object" || Array.isArray(body) ||
          Object.keys(body).some(field => !["question", "log", "session", "clear"].includes(field)))
        return send(400, { error: "仅接受 question、log、session、clear。" });
      expire();
      const { question, log, session, clear } = body;
      if (session !== undefined && (typeof session !== "string" || !sessions.has(session)))
        return send(404, { error: "会话不存在或已过期。" });
      if (clear === true && session && question === undefined && log === undefined) {
        sessions.delete(session);
        return send(200, { cleared: true });
      }
      if (clear !== undefined || typeof question !== "string" || !question.trim() || question.length > 800 ||
          (log !== undefined && typeof log !== "string"))
        return send(400, { error: "请输入 1–800 字符的问题，日志须为文本。" });
      const state = sessions.get(session) || {};
      let report = state.report;
      if (log !== undefined) {
        try {
          report = await analyze(log);
        } catch {
          return send(422, { error: "日志应为非空纯文本，最多 2 MiB、50,000 行。" });
        }
      }
      const result = answer(question, report, log === undefined ? state.focus : "");
      const id = session || randomBytes(18).toString("hex");
      if (!session && sessions.size >= maxSessions) sessions.delete(sessions.keys().next().value);
      sessions.delete(id);
      sessions.set(id, { report, focus: result.focus, expires: Date.now() + lifetime });
      return send(200, {
        mode: "offline-rules", session: id, answer: result.message, rows: result.rows,
        summary: report?.summary, counts: report?.counts,
        statistics: report && statistics(report), timeline: report?.timeline, recovery: report?.recovery,
        elapsed_ms: Number((performance.now() - begin).toFixed(2))
      });
    } catch {
      if (!response.headersSent && !response.destroyed) send(500, { error: "本地处理失败。" });
    }
  });
  server.maxConnections = 12;
  server.on("close", () => { clearInterval(timer); sessions.clear(); });
  return { server, key };
}

if (require.main === module) {
  const portArg = process.argv.slice(2).find(arg => arg.startsWith("--port="));
  const port = portArg ? Number(portArg.slice("--port=".length)) : 8787;
  const assist = process.argv.includes("--assist");
  const officialKey = assist ? process.env.REVIEW_DEEPSEEK_OFFICIAL_KEY?.trim() : "";
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    console.error("请用 --port=8789 指定 1024 到 65535 之间的整数端口。");
    process.exitCode = 1;
  } else if (assist && !officialKey) {
    console.error("在线复核需要独立的 REVIEW_DEEPSEEK_OFFICIAL_KEY 官方密钥。未读取网关配置。");
    process.exitCode = 1;
  } else if (!process.stdout.isTTY) {
    console.error("请在本机交互终端中启动，避免将临时密钥写入日志。");
    process.exitCode = 1;
  } else {
    const { server, key } = createReviewServer({ officialKey });
    server.on("error", error => {
      console.error("本机服务启动失败", error.code);
      process.exitCode = 1;
    });
    server.listen(port, host, () => {
      const base = "http://" + host + ":" + port;
      console.log("本机工作台  " + base + "/  " + (assist ? "可选在线复核" : "离线模式"));
      console.log("离线日志复核 API  " + base + "/v1/review");
      console.log("仅本次运行有效，请勿分享。按 Ctrl+C 退出。");
      console.log(key);
    });
  }
}

module.exports = { createReviewServer };
