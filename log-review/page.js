"use strict";
const $ = id => document.getElementById(id);
const source = $("source");
const steps = [...document.querySelectorAll("#progress li")];
const demo = [
  "09:14:00 INFO  服务启动",
  "09:14:01 INFO  加载配置完成",
  "09:14:02 ERROR 数据库连接被拒绝",
  "09:14:03 WARN  等待依赖服务就绪",
  "09:14:04 ERROR 数据库连接被拒绝",
  "09:14:07 INFO  数据库连接成功",
  "09:14:08 INFO  开始处理请求",
  "09:15:16 WARN  数据库报表查询超时",
  "09:15:18 INFO  报表查询完成",
  "09:15:21 INFO  健康检查通过",
  "09:16:00 INFO  写入统计完成",
  "09:16:30 INFO  健康检查通过"
].join("\n");

const formatMs = ms => ms < 0.1 ? "< 0.1 ms" : ms < 1000 ? ms.toFixed(1) + " ms" : (ms / 1000).toFixed(2) + " s";
const frame = () => document.hidden ? Promise.resolve() : new Promise(resolve => requestAnimationFrame(() => resolve()));
let busy = false;
let start = 0;
let offsets = [];
let report = null;
let focus = "";
let consulting;

function evidenceButton(row) {
  const button = document.createElement("button");
  button.className = "lineLink";
  button.textContent = "L" + row;
  button.setAttribute("aria-label", "查看原文第 " + row + " 行");
  button.onclick = () => selectRow(row);
  return button;
}

function showMessage(text, rows = [], sent = false) {
  const entry = document.createElement("p");
  entry.className = sent ? "sent" : "received";
  entry.textContent = text;
  if (rows.length) {
    const links = document.createElement("span");
    links.className = "evidence";
    links.append(...rows.map(evidenceButton));
    entry.append(links);
  }
  const thread = $("thread");
  thread.append(entry);
  while (thread.childElementCount > 40) thread.firstElementChild.remove();
  thread.scrollTop = thread.scrollHeight;
}

function clearChat() {
  focus = "";
  $("thread").replaceChildren();
  $("question").value = "";
  showMessage(report ? "已读取 " + report.total + " 条非空记录。可以问“第二项是什么”，再追问“怎么办”。"
    : "你好！先分析一份日志，就能在这里追问异常、行号和恢复情况。");
}

function ask(question) {
  const text = question.trim();
  if (!text || busy) return;
  const result = ReviewQuestions.answer(text, report, focus);
  focus = result.focus;
  showMessage(text, [], true);
  showMessage(result.message, result.rows);
  $("question").value = "";
  $("question").focus();
}

function present(result) {
  report = result;
  clearChat();
  $("events").hidden = !result.timeline.length;
  for (const item of result.timeline) {
    const entry = document.createElement("div");
    entry.className = "event";
    const time = document.createElement("time");
    time.textContent = item.time || "时间未知";
    const label = document.createElement("span");
    label.textContent = item.label;
    entry.append(evidenceButton(item.row), time, label);
    $("timeline").append(entry);
  }
  $("recovery").textContent = result.recovery.message;
  $("recovery").hidden = result.recovery.rows.length === 0;
  $("technical").disabled = $("brief").disabled = $("consult").disabled = false;
  $("preview").textContent = result.summary + "其他级别 " + result.counts.other + " 条。" +
    result.findings.map(item => item.name + "（错误 " + item.errors + " / 警告 " + (item.count - item.errors) + "）").join("、");
}

function download(audience) {
  if (!report) return;
  const sample = $("origin").textContent === "示例数据" ? "> 示例数据，仅供体验。\n\n" : "";
  const text = sample + ReviewQuestions.documentText(report, audience);
  const url = URL.createObjectURL(new Blob([text], { type: "text/markdown;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = audience === "brief" ? "日志管理简报.md" : "日志技术复核.md";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function consult() {
  if (consulting) {
    consulting.abort();
    return;
  }
  if (!report || $("expert").hidden) return;
  const key = $("localKey").value.trim();
  $("localKey").value = "";
  if (!/^sk-[a-f0-9]{64}$/.test(key)) {
    $("advice").textContent = "请输入启动本机服务时终端显示的临时密钥。";
    return;
  }
  const controller = new AbortController();
  consulting = controller;
  $("consult").textContent = "停止等待";
  $("advice").textContent = "正在等待模型复核统计…";
  try {
    const response = await fetch("/v1/opinion", {
      method: "POST", redirect: "error", signal: controller.signal,
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + key },
      body: JSON.stringify(LogReview.statistics(report))
    });
    const result = await response.json();
    if (consulting !== controller) return;
    $("advice").textContent = response.ok
      ? ["模型意见 · " + result.model, "待验证解释：" + result.hypothesis, "建议核对：" + result.verify,
        "信息局限：" + result.limit].join("\n")
      : result.error;
  } catch {
    if (consulting === controller) $("advice").textContent = controller.signal.aborted
      ? "已停止等待。已提交的请求仍可能计费。" : "复核连接失败，离线统计不受影响。";
  } finally {
    if (consulting === controller) {
      consulting = null;
      $("consult").textContent = "发送统计";
    }
  }
}

function lock(value) {
  busy = value;
  for (const id of ["run", "open", "demo", "clear", "file"]) $(id).disabled = value;
  source.readOnly = value;
  $("question").disabled = $("ask").disabled = value;
  for (const button of $("suggestions").children) button.disabled = value;
  $("report").setAttribute("aria-busy", String(value));
}
function reset(origin) {
  report = null;
  clearChat();
  consulting?.abort();
  consulting = null;
  $("localKey").value = "";
  $("consult").textContent = "发送统计";
  $("advice").textContent = $("preview").textContent = "";
  $("events").hidden = true;
  $("timeline").replaceChildren();
  $("recovery").textContent = "";
  $("technical").disabled = $("brief").disabled = $("consult").disabled = true;
  $("origin").textContent = origin;
  $("badge").textContent = origin === "示例数据" ? "示例 · 本地规则" : "本地规则";
  $("error").hidden = true;
  $("state").textContent = source.value ? "等待分析" : "等待输入";
  $("findings").replaceChildren();
  $("hint").textContent = "分析完成后，这里将显示异常分类与对应行号。";
  $("overview").textContent = $("elapsed").textContent = "";
  for (const id of ["total", "errors", "warnings", "unknown"]) $(id).textContent = "—";
  for (const step of steps) {
    step.className = "";
    step.querySelector("small").textContent = "";
  }
  offsets = [];
}
function showError(error) {
  $("error").hidden = false;
  $("error").textContent = error.message;
}
function selectRow(row) {
  if (!offsets.length) {
    offsets.push(0);
    for (const match of source.value.matchAll(/\n/g)) offsets.push(match.index + 1);
  }
  source.focus();
  source.setSelectionRange(offsets[row - 1], offsets[row] === undefined ? source.value.length : offsets[row] - 1);
  source.scrollTop = (row - 1) * parseFloat(getComputedStyle(source).lineHeight) - source.clientHeight / 2;
  source.scrollLeft = 0;
}
function appendFinding(finding) {
  const article = document.createElement("article");
  const heading = document.createElement("div");
  const name = document.createElement("b");
  name.textContent = ($("findings").childElementCount + 1) + ". " + finding.name;
  const count = document.createElement("span");
  count.textContent = finding.errors + " 错误 · " + (finding.count - finding.errors) + " 警告";
  heading.append(name, count);
  const advice = document.createElement("p");
  advice.textContent = finding.advice;
  article.append(heading, advice);
  article.append(...finding.rows.map(evidenceButton));
  if (finding.count > finding.rows.length) article.append("仅列前 5 行");
  $("findings").append(article);
}
function update(event) {
  if (event.finding) return appendFinding(event.finding);
  if (event.summary) {
    $("overview").textContent = event.summary;
    return;
  }
  const { index, done, total, ms, counts } = event;
  $("elapsed").textContent = formatMs(performance.now() - start);
  $("state").textContent = ["正在读取日志", "正在归类异常", "正在整理证据"][index];
  steps[index].className = ms === undefined ? "active" : "done";
  steps[index].querySelector("small").textContent = ms === undefined
    ? done + " / " + total : total + [" 行", " 条", " 类"][index] + " · " + formatMs(ms);
  if (counts) {
    $("total").textContent = counts.error + counts.warn + counts.other + counts.unknown;
    $("errors").textContent = counts.error;
    $("warnings").textContent = counts.warn;
    $("unknown").textContent = counts.unknown;
  }
}
async function run() {
  if (busy) return;
  lock(true);
  reset($("origin").textContent);
  $("progress").open = true;
  $("hint").textContent = "";
  try {
    start = performance.now();
    const result = await LogReview.analyze(source.value, update, frame);
    present(result);
    $("elapsed").textContent = formatMs(performance.now() - start);
    $("state").textContent = "分析完成 · 查看摘要";
    $("hint").textContent = result.counts.unknown ? "请单独检查未识别级别的行。"
      : result.findings.length ? "行号对应输入原文，点击即可定位。" : "本次未命中错误或警告规则。";
  } catch (error) {
    reset($("origin").textContent);
    showError(error);
  } finally {
    lock(false);
  }
}
function loadSample() {
  if (source.value && source.value !== demo && !confirm("载入示例会替换当前输入，继续吗？")) return;
  source.value = demo;
  reset("示例数据");
  run();
}
$("file").onchange = async event => {
  const file = event.target.files[0];
  if (!file || busy) return;
  lock(true);
  try {
    LogReview.validateSize(file.size);
    const content = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
    if (content.includes("\0")) throw new Error("请使用 UTF-8 纯文本日志。");
    source.value = content;
    reset("本地文件");
  } catch (error) {
    showError(error instanceof TypeError ? new Error("无法解码文件，请使用 UTF-8 文本。") : error);
  } finally {
    event.target.value = "";
    lock(false);
  }
};
$("open").onclick = () => $("file").click();
$("ask").onclick = () => ask($("question").value);
$("question").onkeydown = event => {
  if (event.key === "Enter" && !event.isComposing) ask($("question").value);
};
for (const button of $("suggestions").children) button.onclick = () => ask(button.textContent);
$("newChat").onclick = clearChat;
$("consult").onclick = consult;
for (const audience of ["brief", "technical"]) $(audience).onclick = () => download(audience);
$("run").onclick = run;
$("demo").onclick = loadSample;
$("clear").onclick = () => { source.value = ""; reset(""); source.focus(); };
source.oninput = () => reset(source.value ? "手动输入" : "");
if (!source.value) loadSample();
else reset("手动输入");
