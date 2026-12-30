const test = require("node:test");
const assert = require("node:assert/strict");
const { analyze, statistics } = require("./analyzer.js");
const { answer, documentText } = require("./review.js");
const { toFacts } = require("./advisor.cjs");

const mixed = [
  "14:30:01 ERROR database timeout PRIVATE",
  "14:30:02 WARN connection refused",
  "14:30:03 ERROR 数据库连接被拒绝",
  "14:30:05 INFO database connected",
  "14:31:00 WARN api timeout",
  "14:31:01 INFO healthy",
  "PRIVATE"
].join("\n");

test("问候与无日志指引", () => {
  for (const text of ["你好", "你好呀", "你好，能帮我看看吗", "Hello!"]) {
    assert.match(answer(text).message, /^你好/);
    assert.deepEqual(answer(text).rows, []);
  }
  assert.match(answer("怎么办").message, /先提供日志/);
});

test("数据库和请求类型分开筛选，连续 5 轮只引用当前主题", async () => {
  const report = await analyze(mixed);
  let focus = "";
  for (const [question, rows] of [
    ["数据库超时在哪一行", [1]], ["在哪几行", [1]], ["怎么办", [1]],
    ["数据库连接失败", [3]], ["它严重吗", [3]], ["请求超时", [1, 5]],
    ["第一项", [1, 5]], ["第二项", [2, 3]], ["未识别", [7]]
  ]) {
    const result = answer(question, report, focus);
    assert.deepEqual(result.rows, rows, question);
    focus = result.focus;
  }
  assert.match(answer("数据库", report).message, /多类/);
  assert.match(answer("超时和权限", report).message, /多类/);
  const unrelated = await analyze("WARN http timeout");
  assert.deepEqual(answer("数据库超时", unrelated).rows, []);
});

test("原文顺序、时间线、恢复证据和独立简报", async () => {
  const report = await analyze(mixed);
  assert.deepEqual(report.timeline.map(event => event.row), [1, 2, 3, 4, 5]);
  assert.deepEqual(report.recovery.rows, [3, 4]);
  assert.equal(report.recovery.seconds, 2);
  assert.match(answer("恢复了吗", report).message, /不能据此判断当前/);
  assert.deepEqual(answer("时间线", report).rows, [1, 2, 3, 4, 5]);
  assert.match(documentText(report), /证据示例/);
  assert.doesNotMatch(documentText(report, "brief"), /关键节点/);
  assert.doesNotMatch(JSON.stringify(report) + documentText(report), /PRIVATE/);
  assert.doesNotMatch(JSON.stringify(toFacts(statistics(report))), /PRIVATE|14:30|L1|数据库/);
});

test("同一主题区分证据、含义、建议和影响，连接成功不能证明查询恢复", async () => {
  const report = await analyze(mixed);
  const { focus } = answer("数据库超时在哪一行", report);
  for (const [input, expected] of [
    ["哪些行", /证据行 L1/], ["什么意思", /预期时间/], ["怎么办", /慢查询/],
    ["严重吗", /频率不代表严重性/], ["恢复了吗", /无法确认是否恢复/],
    ["数据库超时恢复了吗", /无法确认是否恢复/]
  ]) {
    const reply = answer(input, report, focus);
    assert.match(reply.message, expected);
    assert.deepEqual(reply.rows, [1]);
  }
});

test("不将普通健康检查、否定语句或较早的恢复当作本次成功", async () => {
  for (const message of ["service ready", "database not connected", "database connected failed", "healthy"]) {
    const report = await analyze("ERROR db connection refused\nINFO " + message);
    assert.deepEqual(report.recovery.rows, [1]);
  }
  const later = await analyze("ERROR database connection refused\nINFO database connected\nERROR 数据库连接被拒绝");
  assert.deepEqual(later.recovery.rows, [3]);
  assert.match(later.recovery.message, /未见明确/);
});

test("跨日、乱序、缺时间、时区不同和无效日期不混算", async () => {
  for (const [first, last, seconds] of [
    ["2026-04-12T23:59:59Z", "2026-04-13T00:00:02Z", 3],
    ["10:14:00.001", "10:14:00.301", 0.3],
    ["09:15:02", "09:15:01", null], ["", "", null], ["23:59:59", "00:00:02", null],
    ["2026-02-30T10:00:00Z", "2026-03-03T10:00:01Z", null],
    ["2026-04-12T12:00:01Z", "2026-04-12T12:00:02+08:00", null]
  ]) {
    const json = JSON.stringify({ ts: last, severity: "info", msg: "数据库连接成功" });
    const result = await analyze(first + " ERROR database connection refused\n" + json);
    assert.equal(result.recovery.seconds, seconds, first);
  }
});

test("独立标签集覆盖 5 类、4 个级别、两种输入格式和中英文", async () => {
  const labels = [
    ["连接被拒绝", "ECONNREFUSED", "连接被拒绝"],
    ["请求超时", "ETIMEDOUT", "请求超时"],
    ["存储空间不足", "no space left on device", "磁盘空间不足"],
    ["权限不足", "permission denied", "权限不足"],
    ["其他异常", "unavailable", "未就绪"]
  ];
  for (const [name, english, chinese] of labels) {
    for (const level of ["ERROR", "warn", "INFO", "other"]) {
      for (const message of [english, chinese]) {
        for (const line of [level + " " + message, JSON.stringify({ level, message })]) {
          const result = await analyze(line);
          const expectFinding = level === "ERROR" || level === "warn";
          assert.equal(result.findings[0]?.name, expectFinding ? name : undefined, line);
          assert.equal(result.counts.unknown, level === "other" ? 1 : 0, line);
        }
      }
    }
  }
});
