const test = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const { createServer } = require("./server.cjs");

async function fixture(context, opts = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(init.body), headers: init.headers });
    const method = String(url).split(API).pop();
    if (String(url).endsWith("charge.query")) {
      return Response.json({ code: 0, result: { productId: "DIRECT_0818ab29b9ce3042b8744ef1b01fa900", entitled: false } });
    }
    if (String(url).endsWith("purchase.consult")) {
      return Response.json({ code: 0, result: { entitled: true, expireAt: "2030-01-01T00:00:00.000Z" } });
    }
    return Response.json({ code: 500 });
  };
  const { server } = createServer({
    host: "127.0.0.1", port: 0, apiKey: "pay-test", upstreamBaseUrl: "https://vibe.test",
    upstreamApiKey: "upstream-test", fetchImpl, stateFile: opts.stateFile || "/tmp/vibe-pay-test-state.json"
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  context.after(() => new Promise(resolve => server.close(resolve)));
  const root = "http://127.0.0.1:" + server.address().port;
  return { root, calls };
}
const API = /[^/]+$/;

test("consult calls charge.query and purchase.consult with the configured product and user id", async context => {
  const f = await fixture(context);
  const res = await fetch(f.root + "/v1/purchase/consult", {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer pay-test" },
    body: JSON.stringify({ externalBuyerId: "42" })
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.entitled, true);
  assert.equal(data.outProductId, "DIRECT_0818ab29b9ce3042b8744ef1b01fa900");
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[0].url, "https://vibe.test/alipay.aipay.nowpaydirect.charge.query");
  assert.deepEqual(f.calls[0].body.params, { outProductId: "DIRECT_0818ab29b9ce3042b8744ef1b01fa900", externalBuyerId: "42" });
  assert.equal(f.calls[1].url, "https://vibe.test/alipay.aipay.nowpaydirect.purchase.consult");
});

test("status requires an external buyer id and API key", async context => {
  const f = await fixture(context);
  assert.equal((await fetch(f.root + "/v1/purchase/status?externalBuyerId=42")).status, 401);
  const missing = await fetch(f.root + "/v1/purchase/status", { headers: { Authorization: "Bearer pay-test" } });
  assert.equal(missing.status, 400);
  assert.equal((await missing.json()).error.code, "missing_external_buyer_id");
});