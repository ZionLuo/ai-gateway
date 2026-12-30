const test = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const { createReviewServer } = require("./server.cjs");
const { opinion } = require("./advisor.cjs");

const sample = { other: 1, unknown: 0, groups: [[0, 1], [1, 0], [0, 0], [0, 0], [0, 0]] };
const expected = { hypothesis: "信息不足。", verify: "核对原始记录。", limit: "无法判断根因。" };
function upstream(data) {
  return Response.json({ choices: [{ finish_reason: "stop",
    message: { content: JSON.stringify(data), reasoning_content: "NEVER_ECHO" } }] });
}

async function fixture(context, options) {
  const { server, key } = createReviewServer(options);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  context.after(() => new Promise(resolve => server.close(resolve)));
  const root = "http://127.0.0.1:" + server.address().port;
  function post(body, route = "/v1/review", extra = {}) {
    return fetch(root + route, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + key, ...extra },
      body: JSON.stringify(body)
    });
  }
  return { root, post };
}

test("默认离线，页面及接口不提供服务端文件", async context => {
  const { root, post } = await fixture(context);
  const page = await (await fetch(root)).text();
  assert.match(page, /connect-src 'none'/);
  assert.match(page, /id="expert" hidden/);
  assert.equal((await fetch(root + "/advisor.cjs")).status, 401);
  assert.equal((await post(sample, "/v1/opinion")).status, 503);
  assert.equal((await post({}, "/v1/review", { Authorization: "" })).status, 401);
  assert.equal((await post({}, "/v1/review", { Origin: "https://example.invalid" })).status, 403);
  assert.equal((await post({ question: "你好", url: "invalid" })).status, 400);
  assert.equal((await post({ question: "你好", log: "  " })).status, 422);
});

test("会话隔离、更换日志、清空失效", async context => {
  const { post } = await fixture(context);
  const first = await (await post({ question: "数据库超时", log: "WARN other\nERROR database timeout PRIVATE" })).json();
  const second = await (await post({ question: "你好呀" })).json();
  assert.notEqual(first.session, second.session);
  assert.match(second.answer, /^你好/);
  assert.doesNotMatch(JSON.stringify(first), /PRIVATE/);
  assert.deepEqual(first.rows, [2]);
  const query = async (session, question, log) => (await post({ question, session, log })).json();
  assert.deepEqual((await query(second.session, "在哪几行")).rows, []);
  assert.deepEqual((await query(first.session, "怎么处理")).rows, [2]);
  assert.deepEqual((await query(first.session, "超时在哪里", "INFO ok")).rows, []);
  assert.equal((await post({ session: first.session, clear: true })).status, 200);
  assert.equal((await post({ session: first.session, question: "你好" })).status, 404);
  assert.match((await query(second.session, "你好")).answer, /^你好/);
});

test("在线复核仅发送枚举类别和数字，拒绝文本，忽略推理字段", async context => {
  const calls = [];
  const { root, post } = await fixture(context, { officialKey: "test-only-value", transport: async (url, options) => {
    calls.push({ url, options });
    return upstream(expected);
  } });
  const page = await (await fetch(root)).text();
  assert.match(page, /connect-src 'self'/);
  assert.doesNotMatch(page, /id="expert" hidden|test-only-value/);
  const data = await (await post({ log: "ERROR db timeout PRIVATE\nWARN connection refused\nINFO ok", question: "PRIVATE" })).json();
  assert.deepEqual(data.statistics, sample);
  assert.equal(calls.length, 0);
  for (const bad of [{ ...sample, log: "PRIVATE" }, { ...sample, other: -1 }, { ...sample, unknown: "PRIVATE" },
    { ...sample, groups: [[1, "PRIVATE"], ...sample.groups.slice(1)] }, { ...sample, unknown: 50000 }]) {
    assert.equal((await post(bad, "/v1/opinion")).status, 400);
  }
  const result = await (await post(data.statistics, "/v1/opinion", { Origin: root })).json();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://api.deepseek.com/chat/completions");
  assert.equal(calls[0].options.redirect, "error");
  assert.doesNotMatch(calls[0].options.body, /PRIVATE|test-only-value|db timeout/);
  assert.deepEqual(JSON.parse(JSON.parse(calls[0].options.body).messages[1].content), {
    非空行数: 3, 未识别: 0, 其他级别: 1, 分类: [
      { 类别: "连接被拒绝", 错误: 0, 警告: 1 }, { 类别: "请求超时", 错误: 1, 警告: 0 }
    ]
  });
  assert.deepEqual(result, { model: "deepseek-v4-pro", ...expected });
});

test("模型复核失败不会自动重试或回显原始错误", async context => {
  let attempts = 0;
  const { post } = await fixture(context, { officialKey: "test-only-value", transport: async () => {
    attempts++;
    return new Response("NEVER_ECHO", { status: 503 });
  } });
  const result = await post(sample, "/v1/opinion");
  assert.equal(result.status, 502);
  assert.doesNotMatch(await result.text(), /NEVER_ECHO/);
  assert.equal(attempts, 1);
  for (const data of [{}, { ...expected, verify: "<b>x</b>" }, { ...expected, limit: "test-only-value" }]) {
    await assert.rejects(opinion(sample, "test-only-value", { transport: async () => upstream(data) }), /invalid_output/);
  }
});
