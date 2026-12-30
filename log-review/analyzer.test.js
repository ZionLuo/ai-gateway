const test = require("node:test");
const assert = require("node:assert/strict");
const { analyze } = require("./analyzer");

test("level parsing, CRLF evidence lines, no input echoed into report/events", async () => {
  const events = [];
  const result = await analyze([
    "2026-01-01T10:30:55.200Z [ERROR] connection refused PRIVATE",
    "", '{"severity":"warning","msg":"ETIMEDOUT PRIVATE"}', "INFO error in example",
    "random ERROR PRIVATE", "{bad json", "[10:11:12] FATAL: 连接被拒绝", "DEBUG timeout"
  ].join("\r\n"), e => events.push(e));
  assert.deepEqual(result.counts, { error: 2, warn: 1, other: 2, unknown: 2 });
  assert.deepEqual(result.findings.map(f => f.rows), [[1, 7], [3]]);
  assert.deepEqual(events.filter(e => e.ms !== undefined).map(e => e.index), [0, 1, 2]);
  assert.doesNotMatch(JSON.stringify([events, result]), /PRIVATE/);
});

test("unrecognized rows never give an all-clear", async () => {
  const result = await analyze('{"level":15}\nrandom\n{broken');
  assert.equal(result.counts.unknown, 3);
  assert.match(result.summary, /无法判断/);
  assert.equal((await analyze("INFO ok")).findings.length, 0);
});

test("bounded reports and progress for a large file", async () => {
  let pauses = 0;
  const progress = [];
  const result = await analyze("ERROR ENOSPC\n".repeat(50000), event => {
    if (event.index === 0 && event.done > 0 && event.done < event.total) progress.push(event.done);
  }, async () => pauses++);
  assert.equal(result.findings[0].count, 50000);
  assert.equal(result.findings[0].name, "存储空间不足");
  assert.deepEqual(result.findings[0].rows, [1, 2, 3, 4, 5]);
  assert.ok(pauses > 2);
  assert.ok(progress.includes(4096));
});

test("rejects empty, binary, oversized and overlong input", async () => {
  await assert.rejects(analyze("  \n "), /粘贴/);
  await assert.rejects(analyze("test\0"), /纯文本/);
  await assert.rejects(analyze("啊".repeat(700000)), /MiB/);
  await assert.rejects(analyze("a\n".repeat(50001)), /50,000/);
});
