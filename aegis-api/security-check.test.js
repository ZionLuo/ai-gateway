const test = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const { createAegisServer } = require("./server.cjs");
const tools = require("./security-tools.cjs");

async function fixture(context, options = {}) {
  const calls = [];
  const toolCalls = [];
  const toolFetchImpl = options.toolFetchImpl || (async () => new Response("<html></html>", { status: 200, headers: { "content-type": "text/html" } }));
  const fetchImpl = options.fetchImpl || (async (url, init) => {
    if (String(url).startsWith("https://example.com")) {
      toolCalls.push({ url: String(url), init });
      if (!options.toolFail) return new Response("<html></html>", { status: 200, headers: { "content-type": "text/html" } });
    }
    calls.push({ url: String(url), init, body: JSON.parse(init.body) });
    if (calls.length === 1) {
      return Response.json({ choices: [{ message: { role: "assistant", content: null,
        tool_calls: [{ id: "call_1", type: "function", function: {
          name: "http_fingerprint", arguments: JSON.stringify({ url: "https://example.com" })
        } }] } }] });
    }
    return Response.json({ choices: [{ message: { role: "assistant", content: JSON.stringify({
      target: "https://example.com", status: "completed", tools_used: ["http_fingerprint"],
      findings: [{ type: "missing_security_header", evidence: "missing HSTS", confidence: "high", recommendation: "add HSTS" }],
      limitations: ["read-only"]
    }) } }] });
  });
  const server = createAegisServer({
    apiKey: "sk-test", model: "aegis-pro", upstreamBaseUrl: "http://upstream.test/v1",
    upstreamApiKey: "secret", upstreamModel: "deepseek", fetchImpl, toolFetch: toolFetchImpl
  }).server;
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  context.after(() => new Promise(resolve => server.close(resolve)));
  const root = "http://127.0.0.1:" + server.address().port;
  return { root, calls, toolCalls };
}

test("security-tools rejects private targets and unsafe schemes", () => {
  assert.equal(tools.isPublicAddress("127.0.0.1"), false);
  assert.equal(tools.isPublicAddress("10.0.0.1"), false);
  assert.equal(tools.isPublicAddress("8.8.8.8"), true);
  assert.throws(() => tools.validateUrl("file:///etc/passwd", ["example.com"]), { code: "unsupported_protocol" });
  assert.throws(() => tools.validateUrl("https://evil.test", ["example.com"]), { code: "host_not_allowed" });
});

test("security check performs one whitelisted tool call and returns structured findings", async context => {
  const f = await fixture(context);
  const response = await fetch(f.root + "/v1/security/check", {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer sk-test" },
    body: JSON.stringify({ target: "https://example.com", authorization_id: "AUTH-1" })
  });
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.status, "completed");
  assert.deepEqual(data.tools_used, ["http_fingerprint"]);
  assert.equal(data.findings[0].type, "missing_security_header");
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[0].body.tool_choice, "auto");
  assert.equal(f.calls[1].body.tools, undefined);
});

test("security check rejects missing authorization before calling model", async context => {
  const f = await fixture(context);
  const response = await fetch(f.root + "/v1/security/check", {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer sk-test" },
    body: JSON.stringify({ target: "example.com" })
  });
  assert.equal(response.status, 403);
  assert.equal((await response.json()).error.code, "authorization_required");
  assert.equal(f.calls.length, 0);
});