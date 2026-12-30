"use strict";
const { categories } = require("./analyzer.js");

const model = "deepseek-v4-pro";
const endpoint = "https://api.deepseek.com/chat/completions";

function toFacts(stats) {
  const valid = value => Number.isSafeInteger(value) && value >= 0 && value <= 50000;
  if (!stats || Object.keys(stats).length !== 3 || !valid(stats.unknown) || !valid(stats.other) ||
      !Array.isArray(stats.groups) || stats.groups.length !== categories.length ||
      !stats.groups.every(pair => Array.isArray(pair) && pair.length === 2 && pair.every(valid))) {
    throw new TypeError("统计格式不正确。");
  }
  const total = stats.groups.flat().reduce((sum, value) => sum + value, stats.unknown + stats.other);
  if (total < 1 || total > 50000) throw new TypeError("统计数量超限。");
  const facts = { 非空行数: total, 未识别: stats.unknown, 其他级别: stats.other, 分类: [] };
  categories.forEach((category, index) => {
    const [errors, warnings] = stats.groups[index];
    if (errors + warnings) facts.分类.push({ 类别: category, 错误: errors, 警告: warnings });
  });
  return facts;
}

async function opinion(stats, key, { transport = fetch, signal } = {}) {
  const facts = toFacts(stats);
  if (!key) throw new Error("missing_key");
  const deadline = AbortSignal.timeout(45000);
  const response = await transport(endpoint, {
    method: "POST", redirect: "error",
    signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + key },
    body: JSON.stringify({
      model, stream: false, thinking: { type: "disabled" }, max_tokens: 750,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: "你是只读运维日志复核员。输入只有分类计数。输出一个中文 JSON 对象，严格含 hypothesis、verify、limit 三个键，每个值是一句不超过120字的纯文本。hypothesis 表达待验证的可能解释或信息不足，verify 提出仅查看现有记录的最小核对步骤，limit 说明无法确定的事项。不要编造原因、时间、行号、业务影响、服务名称、操作结果或恢复状态。不要给命令、链接、代码或主动操作。频率不代表严重性。" },
        { role: "user", content: JSON.stringify(facts) }
      ]
    })
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error("http_" + response.status);
  }
  const data = await response.json();
  const choice = data?.choices?.[0];
  if (choice?.finish_reason !== "stop" || typeof choice.message?.content !== "string") throw new Error("incomplete");
  let result;
  try { result = JSON.parse(choice.message.content); } catch { throw new Error("invalid_output"); }
  const fields = ["hypothesis", "verify", "limit"];
  if (!result || Object.keys(result).length !== fields.length || !fields.every(field => {
    const value = result[field];
    return typeof value === "string" && value.trim() && value.length <= 240 &&
      !value.includes(key) && !/https?:\/\/|[<>\x00-\x1f]|sk-[a-z0-9_-]{12,}/i.test(value);
  })) throw new Error("invalid_output");
  return { model, hypothesis: result.hypothesis, verify: result.verify, limit: result.limit };
}

module.exports = { toFacts, opinion };
