(function (root) {
  "use strict";
  const levels = new Map(Object.entries({
    fatal: "error", critical: "error", crit: "error", panic: "error",
    error: "error", err: "error", warning: "warn", warn: "warn",
    info: "other", debug: "other", notice: "other", trace: "other"
  }));
  const checks = [
    ["连接被拒绝", /\b(?:econnrefused|connection refused)\b|连接被拒绝/i,
      "核对依赖服务的就绪时间，查看后续是否出现恢复记录。"],
    ["请求超时", /\b(?:timed? out|timeout|etimedout|deadline exceeded)\b|超时/i,
      "对照同一时段的请求耗时和依赖服务负载。"],
    ["存储空间不足", /\b(?:enospc|no space left on device|disk full)\b|磁盘空间不足/i,
      "检查可用存储空间、日志增长量和保留策略。"],
    ["权限不足", /\b(?:permission denied|eacces|access denied)\b|权限不足/i,
      "核对服务账户的授权范围和近期权限变更。"],
    ["其他异常", null, "回看标记行附近的上下文，确认影响和恢复情况。"]
  ];

  const timestamp = /^(?:(\d{4}-\d\d-\d\d)[T ])?((?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)([.,]\d{1,9})?(Z|[+-]\d\d:?\d\d)?$/;
  const isDatabase = /数据库|(?:^|\b)(?:db|database|postgres(?:ql)?|mysql|mariadb)\b/i;
  const connected = /^(?:(?:database|db|postgres(?:ql)?|mysql|mariadb) (?:connected|connection (?:succeeded|established|restored))|数据库(?:连接成功|连接已恢复|已连接|连接恢复))[.。!！]?$/i;

  function readTime(value) {
    const parts = typeof value === "string" && value.length <= 40 && value.match(timestamp);
    if (!parts) return null;
    const [, date, clock, fraction = "", zone = ""] = parts;
    const day = date || "1970-01-01";
    const base = Date.parse(day + "T00:00:00Z");
    if (!Number.isFinite(base) || new Date(base).toISOString().slice(0, 10) !== day) return null;
    const normalized = (fraction.replace(",", ".")).slice(0, 4);
    const ms = Date.parse(day + "T" + clock + normalized + (zone || "Z"));
    if (!Number.isFinite(ms)) return null;
    return { label: value, ms, kind: (date ? "dated" : "clock") + zone };
  }

  function parse(line) {
    if (line.startsWith("{")) {
      try {
        const obj = JSON.parse(line);
        const level = obj.level ?? obj.severity ?? obj.log_level;
        const message = obj.message ?? obj.msg;
        return [typeof level === "string" && levels.get(level.trim().toLowerCase()) || "unknown",
          typeof message === "string" ? message : "", readTime(obj.timestamp ?? obj.time ?? obj.ts)];
      } catch { return ["unknown", ""]; }
    }
    const match = line.match(/^(?:\[?((?:\d{4}-\d\d-\d\d[T ])?\d\d:\d\d:\d\d(?:[.,]\d+)?(?:Z|[+-]\d\d:?\d\d)?)\]?\s+)?\[?([a-z]+)\]?(?=[:\s]|$)/i);
    if (!match) return ["unknown", ""];
    return [levels.get(match[2].toLowerCase()) || "unknown",
      line.slice(match[0].length).replace(/^[:\s]+/, ""), readTime(match[1])];
  }

  function newStats() {
    return { count: 0, errors: 0, rows: [] };
  }

  function record(stats, level, row) {
    stats.count++;
    if (level === "error") stats.errors++;
    if (stats.rows.length < 5) stats.rows.push(row);
  }

  function databaseEvidence(events) {
    let first;
    let success;
    let previous;
    let ordered = true;
    for (const event of events) {
      if (event.failed && (!first || success)) {
        first = event;
        success = null;
        ordered = true;
      }
      if (!first || success) continue;
      if (!event.time || event.time.kind !== first.time?.kind ||
          (event !== first && event.time.ms < previous?.ms)) ordered = false;
      previous = event.time;
      if (!event.failed) success = event;
    }
    if (!first) return { message: "未找到明确的数据库连接拒绝记录，无法判断恢复状态。", rows: [] };
    if (!success) return { message: "从 L" + first.row + " 起有数据库连接拒绝记录，后续未见明确的连接成功记录。不能据此认定故障仍在持续。", rows: [first.row] };
    const seconds = ordered ? (success.time.ms - first.time.ms) / 1000 : null;
    const span = seconds === null ? "时间缺失或不可比较，未计算间隔。" : "两条记录相隔 " + seconds + " 秒。";
    return { message: "L" + first.row + " 数据库连接被拒绝，随后 L" + success.row +
      " 记录连接成功。" + span + "无法确认是否为同一实例，也不能据此判断当前可用性。",
      rows: [first.row, success.row], seconds };
  }

  function validateSize(size) {
    if (size > 2097152) throw new Error("文件超过 2 MiB，请选取较短的时间段。");
  }

  async function analyze(input, emit = () => {}, pause = async () => {}) {
    validateSize(new TextEncoder().encode(input).length);
    if (input.includes("\0")) throw new Error("请使用 UTF-8 纯文本日志。");
    const lines = input.split(/\r\n?|\n/);
    if (!lines.at(-1)) lines.pop();
    if (lines.length > 50000) throw new Error("最多支持 50,000 行，请分段分析。");
    const counts = { error: 0, warn: 0, other: 0, unknown: 0 };
    const flagged = [];
    const groups = checks.map(([name, , advice]) => ({ name, advice, ...newStats(), database: newStats() }));
    const unknownRows = [];
    const databaseEvents = [];
    const markers = new Map();
    function mark(row, time, label) {
      markers.set(row, { row, time: time?.label || "", label });
    }
    async function stage(index, list, visit) {
      const start = performance.now();
      let checkpoint = start;
      emit({ index, done: 0, total: list.length });
      for (let i = 0; i < list.length; i++) {
        visit(list[i], i);
        // Yield between report cards, or when a batch reaches its row/time limit.
        const boundary = index === 2 || (i + 1) % 4096 === 0 ||
          ((i + 1) % 128 === 0 && performance.now() - checkpoint > 12);
        if (boundary && i + 1 < list.length) {
          emit({ index, done: i + 1, total: list.length, counts: { ...counts } });
          await pause();
          checkpoint = performance.now();
        }
      }
      emit({ index, done: list.length, total: list.length, ms: performance.now() - start, counts: { ...counts } });
    }
    await stage(0, lines, (raw, index) => {
      const line = raw.trim();
      if (!line) return;
      const [level, message, time] = parse(line);
      counts[level]++;
      const row = index + 1;
      if (level === "unknown" && unknownRows.length < 5) unknownRows.push(row);
      if (level === "error" || level === "warn") flagged.push({ level, message, row, time });
      if (level === "other" && connected.test(message.trim())) databaseEvents.push({ row, time, failed: false });
    });
    const total = Object.values(counts).reduce((sum, n) => sum + n, 0);
    if (!total) throw new Error("请先粘贴日志或选择文件。");
    await pause();
    await stage(1, flagged, ({ level, message, row, time }) => {
      const index = checks.findIndex(([, pattern]) => !pattern || pattern.test(message));
      const group = groups[index];
      record(group, level, row);
      if (isDatabase.test(message)) {
        record(group.database, level, row);
        if (index === 0) databaseEvents.push({ row, time, failed: true });
      }
      if (group.count === 1) mark(row, time, group.name);
      group.last = { row, time: time?.label || "", label: group.name };
    });
    for (const group of groups) if (group.last) markers.set(group.last.row, group.last);
    databaseEvents.sort((left, right) => left.row - right.row);
    const recovery = databaseEvidence(databaseEvents);
    for (const event of databaseEvents) {
      if (recovery.rows.includes(event.row)) mark(event.row, event.time, event.failed ? "数据库连接被拒绝" : "数据库连接成功");
    }
    const timeline = [...markers.values()].sort((left, right) => left.row - right.row);
    const findings = groups.filter(group => group.count).sort((left, right) =>
      right.errors - left.errors || right.count - left.count || left.rows[0] - right.rows[0]);
    const identified = total - counts.unknown;
    const summary = [
      "共读取 " + total + " 条非空记录，其中 " + identified + " 条可识别级别。",
      flagged.length ? "发现 " + counts.error + " 条错误、" + counts.warn + " 条警告，归为 " + findings.length + " 类。"
        : identified ? "已识别的记录中未发现错误或警告。" : "无法判断异常情况，请检查日志格式。",
      counts.unknown ? counts.unknown + " 条未识别记录未参与异常归类。" : ""
    ].join("");
    emit({ summary });
    await pause();
    await stage(2, findings, finding => emit({ finding }));
    return { total, counts, summary, findings, unknownRows, timeline, recovery };
  }
  const categories = checks.map(([name]) => name);
  function statistics(report) {
    return {
      other: report.counts.other,
      unknown: report.counts.unknown,
      groups: categories.map(name => {
        const item = report.findings.find(entry => entry.name === name);
        return item ? [item.errors, item.count - item.errors] : [0, 0];
      })
    };
  }
  const api = { analyze, validateSize, categories, statistics };
  if (typeof module !== "undefined") module.exports = api;
  else root.LogReview = api;
})(globalThis);
