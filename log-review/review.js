(function (root) {
  "use strict";

  const topics = [
    ["连接被拒绝", /拒绝连接|连接被拒|连接失败|econnrefused|connection refused/i],
    ["请求超时", /超时|timeout|timed out/i],
    ["存储空间不足", /磁盘|空间不足|存储|enospc/i],
    ["权限不足", /权限|拒绝访问|eacces/i],
    ["其他异常", /其他异常|其它异常/]
  ];
  const guidance = {
    "连接被拒绝": {
      meaning: "连接请求被拒绝，日志本身没有说明是哪一端拒绝。可能与依赖尚未就绪或服务中断有关。",
      check: "先比对同一服务的就绪记录和首次失败时间，再检查后续请求是否成功。若持续失败，按业务依赖范围升级给服务负责人。"
    },
    "请求超时": {
      meaning: "操作未在预期时间内结束。处理排队、依赖响应慢或等待上限过短都可能产生这一现象。",
      check: "先用同一请求的开始与结束记录核对实际耗时，再比对同期的排队时间、慢查询和依赖响应。缺少请求标识时不要把不同操作当作同一次重试。"
    },
    "存储空间不足": {
      meaning: "写入可能受到存储容量、文件数量或配额限制，不能仅凭一条记录断言整个磁盘已满。",
      check: "查看对应存储卷的历史容量、文件数量与配额告警，并核对业务写入是否持续失败。清理前应确认备份与保留要求。"
    },
    "权限不足": {
      meaning: "当前操作被拒绝，可能涉及服务身份、资源权限或策略变动。拒绝本身不代表入侵。",
      check: "核对事发时的服务身份、目标资源和授权变更记录。先确认操作是否符合预期，不要为消除报错直接扩大权限。"
    },
    "其他异常": {
      meaning: "记录有错误或警告级别，但现有关键词不足以确定类别。",
      check: "查看对应行前后的服务名、错误码与请求标识，按同一事件整理相邻记录，再判断影响范围。"
    }
  };

  function timelineText(report) {
    return report.timeline.map(event => "L" + event.row + " · " +
      (event.time || "时间未知") + " · " + event.label).join("\n") || "没有可列出的异常节点。";
  }

  function documentText(report, audience = "technical") {
    const lines = ["# 日志复核报告", "", "## 统计事实", report.summary, report.recovery.message];
    if (audience === "technical") {
      lines.push("", "## 关键节点（原文行序，每类首尾及相关连接记录）", timelineText(report), "", "## 复核依据与建议");
      if (report.unknownRows.length) lines.push("未识别行示例 " + report.unknownRows.map(row => "L" + row).join("、"));
      for (const item of report.findings) {
        lines.push("- " + item.name + "，错误 " + item.errors + " 条，警告 " + (item.count - item.errors) +
          " 条。证据示例 " + item.rows.map(row => "L" + row).join("、") + "。" + item.advice);
      }
    } else {
      lines.push("", "## 建议");
      if (report.findings.length) {
        const first = report.findings[0];
        lines.push("按错误数优先复核“" + first.name + "”。" + first.advice);
      } else lines.push("核对日志覆盖范围和业务监控。");
    }
    lines.push("", "## 局限", "仅根据输入记录和本地规则汇总。频次不代表严重性，根因和业务影响仍需核实。");
    return lines.join("\n");
  }

  function answer(question, report, previous = "") {
    const text = question.trim().replace(/[!！。？?~～\s]+$/u, "");
    const reply = (message, focus = previous, rows = []) => ({ message, focus, rows });
    if (/^(你好|您好|嗨|哈喽|早上好|下午好|晚上好|hi|hello|hey)[呀啊吗嘛哇哈]*([，, ]*能帮我看看吗)?$/i.test(text))
      return reply("你好！我可以帮你读日志、找出对应行号，或解释某类错误。");
    if (/^(谢谢|谢了|多谢|thanks)/i.test(text)) return reply("不客气！");
    if (/^(帮助|help|你是谁|你能做什么|你会什么|如何使用)/i.test(text))
      return reply("我是离线日志助手。可以问“有多少错误”“先看哪一项”，再追问“在哪几行”“怎么办”。我只能解释已提供的日志统计。");
    if (!report) return reply("还没有分析结果。请先提供日志并运行分析，再询问错误、警告或证据行号。", "");

    const { counts, findings, summary } = report;
    if (/时间线|先后顺序|时间轴/.test(text))
      return reply(timelineText(report), "", report.timeline.map(entry => entry.row));
    if (/报告|汇报/.test(text))
      return reply(documentText(report, /管理|领导|简报/.test(text) ? "brief" : "technical"), "");
    const matches = topics.filter(([, pattern]) => pattern.test(text));
    if (matches.length > 1) return reply("问题涉及多类异常，请先选一项：" + matches.map(([name]) => name).join("、") + "。", "");
    const name = matches[0]?.[0];
    let database = /数据库|\b(?:db|database|postgres(?:ql)?|mysql)\b/i.test(text);
    const order = text.match(/第\s*([一二三四五1-5])\s*[项类个]/);
    const location = /哪.*行|行号|证据|在哪/;
    const handling = /怎么办|怎么处理|怎么解决|下一步|怎么查|如何处理|处置建议/;
    const explain = /原因|为什么|什么意思|解释|怎么回事/;
    const impact = /严重|风险|影响/;
    const recovery = /恢复|多久|还正常|可用性/;
    const follow = /这一项|这个|它|出现几次|有几次/;
    const priority = /优先|先看|先查|先处理|最严重|重点/;
    const focusName = previous.replace(/^数据库\//, "");
    if (recovery.test(text) && !order && (!name || name === "连接被拒绝") &&
        (name || database || !previous || previous === "恢复" || focusName === "连接被拒绝")) {
      return reply(report.recovery.message, "恢复", report.recovery.rows);
    }
    let target;
    const candidates = database ? findings.filter(item => item.database.count) : findings;
    if (name) {
      target = findings.find(item => item.name === name);
      if (!target) return reply("已识别的错误和警告中没有归为“" + name + "”的记录。", "");
    } else if (order) {
      const position = Number(order[1]) || "一二三四五".indexOf(order[1]) + 1;
      target = findings[position - 1];
      if (!target) return reply("当前报告只有 " + findings.length + " 类异常。", "");
    } else if (priority.test(text)) {
      target = database ? [...candidates].sort((left, right) => right.database.errors - left.database.errors ||
        right.database.count - left.database.count || left.database.rows[0] - right.database.rows[0])[0] : findings[0];
    } else if (/未识别|无法识别/.test(text)) {
      return reply(counts.unknown ? "有 " + counts.unknown + " 条记录无法识别级别，未纳入归类。请检查时间戳、行首级别或 JSON 的 level 字段。" : "没有未识别级别的记录。", "", report.unknownRows);
    } else if (database) {
      if (candidates.length > 1) return reply("日志中明确提到数据库的异常有多类，请选择：" +
        candidates.map(item => item.name).join("、") + "。", "");
      target = candidates[0];
    } else if ([location, handling, explain, impact, recovery, follow].some(pattern => pattern.test(text))) {
      if (previous === "恢复") return reply(report.recovery.message + "建议核对同一实例后续的健康监控。", previous, report.recovery.rows);
      database = previous.startsWith("数据库/");
      target = findings.find(item => item.name === focusName);
      if (!target && findings.length === 1) target = findings[0];
      if (!target && findings.length) return reply("请先选一类异常，例如“第一项”或“" + findings[0].name + "”。", "");
    } else if (/摘要|多少|几条|统计|概况|总结|分析|异常|警告|错误|问题|情况/.test(text)) {
      return reply(summary + (findings.length ? "\n" + findings.map((item, index) =>
        (index + 1) + ". " + item.name + " · " + item.count + " 条").join("\n") : ""), "");
    } else {
      return reply("离线版只支持日志复核与简单问候。可以试试“汇总异常”或“先看哪一项”。");
    }
    if (database && !target?.database.count) return reply("没有同时匹配数据库和该异常类别的记录，无法据此定位。", "");
    if (!target) return reply(summary, "");
    if (database) target = { ...target, ...target.database };
    const nextFocus = (database ? "数据库/" : "") + target.name;
    const evidence = target.rows.map(row => "L" + row).join("、");
    const prefix = priority.test(text) && !name && !order
      ? "按错误数、再按总次数排序，建议先复核" : "";
    const details = prefix + "“" + (database ? "数据库 · " : "") + target.name + "”共 " + target.count + " 条，其中错误 " +
      target.errors + " 条、警告 " + (target.count - target.errors) + " 条。";
    const limit = target.count > target.rows.length ? "前 " + target.rows.length + " 条" : "";
    const facts = details + "\n" + limit + "证据行 " + evidence + "。";
    const guide = guidance[target.name];
    if (recovery.test(text)) {
      return reply("“" + target.name + "”缺少可直接关联的恢复依据，无法确认是否恢复或持续多久。" +
        "单独的连接成功记录无法证明相应业务操作已完成。", nextFocus, target.rows);
    }
    if (handling.test(text)) return reply("复核“" + target.name + "”：" + guide.check, nextFocus, target.rows);
    if (explain.test(text)) return reply(guide.meaning + "具体原因还需要关联证据。", nextFocus, target.rows);
    if (impact.test(text)) return reply(details + "频率不代表严重性。需结合受影响的用户范围、失败比例和持续时间，当前无法确定业务影响。", nextFocus, target.rows);
    if (location.test(text)) return reply(facts, nextFocus, target.rows);
    return reply(facts + "\n" + target.advice + "仅凭这些记录无法确定根因或业务影响。", nextFocus, target.rows);
  }

  if (typeof module !== "undefined") module.exports = { answer, documentText };
  else root.ReviewQuestions = { answer, documentText };
})(globalThis);
