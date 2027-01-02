import { parseBudget } from "../perf-proof.mjs";
import { RELEASE_FAMILY_FLOOR } from "./score.mjs";
// The report is a view over the unrounded measurements, not another scorer.
const escape = value => String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const number = n => Number.isFinite(n) ? n.toLocaleString("zh-CN", { maximumFractionDigits: 4 }) : "缺测";
const names = { capability: "功能能力", reliability: "可靠性", experience: "用户体验", performance: "性能", architecture: "架构" };
const css = `
:root{color-scheme:light dark;--bg:#fcfafb;--panel:#fff;--edge:#e9e1e5;--text:#2b2228;--muted:#706671;--pass:#03685c;--block:#b2214f}
@media(prefers-color-scheme:dark){:root{--bg:#151317;--panel:#201c21;--edge:#403640;--text:#f5eff3;--muted:#c1b4be;--pass:#72dbbc;--block:#ff96ac}}
body{margin:0;background:var(--bg);color:var(--text);font:15px/1.6 system-ui,sans-serif;font-variant-numeric:tabular-nums}
main{max-width:1120px;margin:auto;padding:4vw}h1,h2{line-height:1.3}h2{margin-top:2em;font-size:1.24rem}
strong{font-size:clamp(1.6rem,5vw,3rem);letter-spacing:-.03em}p,li{overflow-wrap:anywhere;color:var(--muted)}
section{border:1px solid var(--edge);border-radius:14px;overflow:auto;background:var(--panel)}
table{border-spacing:0;border-collapse:collapse;min-width:100%;white-space:nowrap}th,td{text-align:right;padding:.65rem 1rem}
th:first-child,td:first-child{text-align:left}tr+tr,thead{border-bottom:1px solid var(--edge)}
tbody tr:first-child{border-bottom:1px solid var(--edge)}tbody tr:last-child{border:none}th{color:var(--muted);font-weight:500}
.good{color:var(--pass)}.bad{color:var(--block)}.value{font-weight:650}details{padding:1em 0}summary{cursor:pointer}
`;

function row(label, before, after, detail, lowerBetter = false) {
  const complete = [before, after].every(Number.isFinite);
  const delta = complete ? after - before : null;
  const change = typeof lowerBetter === "number" ?
    Math.abs(before - lowerBetter) - Math.abs(after - lowerBetter) : lowerBetter ? -delta : delta;
  const tone = !complete ? "bad" : change === 0 ? "" : change > 0 ? "good" : "bad";
  return `<tr><td>${escape(label)}</td><td>${number(before)}</td><td class="value">${number(after)}</td>
    <td class="${tone}">${delta > 0 ? "+" : ""}${number(delta)}</td><td>${escape(detail)}</td></tr>`;
}
function table(title, rows, last) {
  return `<h2>${title}</h2><section><table><thead><tr><th>项目</th><th>基线</th><th>候选</th><th>变化</th><th>${last}</th></tr></thead>
    <tbody>${rows.join("")}</tbody></table></section>`;
}
function items(title, values = []) {
  if (!values.length) return "";
  return `<details><summary>${title} · ${values.length}</summary><ul>${values.map(s => "<li>" + escape(s) + "</li>").join("")}</ul></details>`;
}

export function renderHardcoding(inventory) {
  if (!inventory) return "<h2>硬编码 · JS / TS</h2><p>缺测</p>";
  const rows = Object.entries(inventory.rules).map(([rule,c]) => row(rule,c.before,c.after,
    "新增 " + c.added + " / 移除 " + c.removed + (c.blocking ? " · 新增阻断" : " · 需复核"),true));
  return table("硬编码 · JS / TS · " + number(inventory.files) + " 个文件", rows, "按位置与上下文匹配，不抵消")
    + items("新增阻断明细", inventory.violations.map(v => v.file + ":" + v.line + ":" + v.column + " · " + v.rule));
}

const categories = new Map(Object.entries({
  timeout: "超时", assertion: "断言失败", reference: "引用错误", module: "模块未找到",
  syntax: "语法错误", type: "类型错误", "invalid event stream": "事件流不完整",
  skipped: "跳过", todo: "待实现", cancelled: "取消", ERR_CHILD_PROCESS_STDIO_MAXBUFFER: "输出超限",
}));

export function renderRegressionFailures(before, after) {
  const index = side => new Map(Object.entries(side.groups ?? {}).flatMap(([group, files]) =>
    files.map(file => [group + " / " + file.file, file])));
  const baseline = index(before), rows = [];
  for (const [path, file] of index(after)) {
    if (file.ok) continue;
    const errors = (file.cases ?? []).filter(c => c.status !== "passed");
    const detail = errors.map(c => "L" + c.line + " " +
      (categories.get(c.failure ?? c.status) ?? "失败") + " · " + c.name);
    if (file.error || !file.complete) detail.unshift(categories.get(file.error) ?? "测量未完成");
    rows.push(row(path, baseline.get(path)?.durationMs, file.durationMs,
      detail.join("；") || "进程或套件失败", true));
  }
  if (!rows.length) return "";
  return '<details open><summary>回归阻断 · ' + rows.length + ' 个文件</summary>' +
    table("文件用时（毫秒，不计分）", rows, "用例声明行及失败类型") + "</details>";
}

export function renderPairHtml({ meta, before, after, quality: q }) {
  const a = q.before, b = q.after;
  const groups = Object.entries(names).map(([id, title]) => row(title, a.families[id], b.families[id], "满分 100"));
  const slots = b.dimensions.map(d => {
    const old = a.dimensions.find(x => x.id === d.id);
    return row(d.title ?? d.id, old?.measured ? old.score : null, d.measured ? d.score : null, d.measured ? d.evidence : "缺测计零");
  });
  const costs = b.metrics.map(m => {
    const old = a.metrics.find(v => v.metric === m.metric && v.scenario === m.scenario);
    const { op, limit } = typeof m.budget === "number" ? { op: "<=", limit: m.budget } : parseBudget(m.budget);
    return row(m.scenario + " · " + m.metric, old?.median, m.median,
      [m.unit, "预算 " + m.budget, m.ok ? "通过" : "阻断", m.values.map(number).join(" / ")].filter(Boolean).join(" · "), op === "==" ? limit : op === "<=");
  });
  const elapsed = Object.entries(b.phases).map(([key, ms]) => row(key, a.phases[key], ms, "阶段耗时", true));
  for (const key of ["p50", "p95", "p99", "p100"]) {
    elapsed.push(row("设备列表 · " + key, a.inventory[key], b.inventory[key], "HTTP 回环", true));
  }
  const sample = (side) => side.probe.report?.scenarios?.find(s => s.id === "S6")?.metrics ?? {};
  const steps = (sample(after).transitions ?? []).map(s => row(s.label,
    sample(before).transitions?.find(t => t.label === s.label)?.ms, s.ms, "触发至状态呈现", true));
  const graph = after.probe.graph, prev = before.probe.graph;
  const debt = graph.dimensions.map(d => row(d.title, prev.ok ? prev.dimensions.find(x => x.id === d.id)?.debt : null,
    graph.ok ? d.debt : null, "违规边", true));
  for (const [id, label] of [["monoliths", "超过 800 行的生产文件"], ["excessLines", "累计超出行数"]]) {
    debt.push(row(label, before.probe.audits[id], after.probe.audits[id], "越低越好", true));
  }
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>发布质量对比</title><style>${css}</style><main>
  <p>${escape(meta.baseline.tag)} → ${escape(meta.head)} · ${meta.dirty ? "含未提交改动" : "干净工作树"}</p>
  <p>候选内容 SHA-256：${escape(after.input?.digest ?? "未知")} · 配对总用时 ${number(meta.durationMs)} ms（含构建及回归，不等于响应延迟）</p>
  <h1 class="${q.ok ? "good" : "bad"}">发布${q.ok ? "通过" : "阻断"}</h1>
  <strong>${number(a.score)} → ${number(b.score)} / 100</strong>
  <p>五组等权，每组至少 ${RELEASE_FAMILY_FLOOR} 分。缺测按零分计入，单项评分下降或任一硬门禁失败均阻断。耗时数据为本次同机观测，不是线上或真机验收。</p>
  ${items("阻断原因", q.blockers)}${items("候选缺失用例", q.removed)}
  ${items("测量不完整文件", q.unmeasuredFiles)}${items("未观测到的基线用例", q.unobserved)}${items("新增失败", q.newlyFailing)}${items("已恢复", q.recovered)}
  ${table("维度得分", groups, "口径")}${table("架构债务", debt, "单位")}
  ${graph.dimensions.map(d => items(escape(d.title), d.evidence)).join("")}
  ${renderRegressionFailures(before, after)}
  ${renderHardcoding(meta.hardcoding)}
  <h2>助理 · 飞书私聊</h2><p>未外发。受控场景不等于真实收发。需使用独立授权的 benchmark:assistant-im 核实机器人身份、同会话回执和无编号追问。</p>
  ${table("评分明细", slots, "候选证据")}${table("性能 · 各轮中位数", costs, "预算与每轮原值")}
  ${table("桌面交互 · 毫秒", steps, "计时范围")}
  <p>候选交互中断：${escape(sample(after).timingFailure ?? "无记录")}；内存巡检中断：${escape(sample(after).memoryFailure ?? "无记录")}。缺测以评分明细为准。</p>
  ${table("实测用时 · 毫秒", elapsed, "范围")}
  <p>运行编号 ${escape(meta.runId)} · 配套证据 result.json、SHA256SUMS</p></main></html>`;
}
