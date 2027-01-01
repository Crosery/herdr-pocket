import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { REPO_ROOT } from "../lib.mjs";
import { renderScenarioHtmlSection } from "../benchmarkReporters.mjs";
import { collectPair } from "./lab.mjs";
import { renderPairHtml } from "./report.mjs";
import { compare, RELEASE_FAMILY_FLOOR } from "./score.mjs";

const signed = n => (n > 0 ? "+" : "") + n.toFixed(2);
export function formatPair(meta, result) {
  const { before, after, delta, blockers } = result;
  const lines = [
    "## 发布质量 " + (result.ok ? "通过" : "阻断") + " · " + meta.baseline.tag + " → " + meta.head.slice(0, 12),
    "", "**" + before.score + " → " + after.score + " / 100 (" + signed(delta) + ")** · " +
      (meta.dirty ? "含未提交输入 · " : "") + "同机同规则重测；缺测计零，不等于线上或真机验收。",
    "", "配对总用时：" + meta.durationMs + " ms（含依赖准备、构建、三轮性能、回归、硬编码扫描）；" +
      "非产品响应延迟。", "", "每组至少 " + RELEASE_FAMILY_FLOOR + " 分；单项评分下降或任一硬门禁失败均阻断。",
    "", "| 分组 | 基线 | 当前 | 变化 |", "|---|---:|---:|---:|",
    ...Object.keys(after.families).map(f => "| " + f + " | " + before.families[f] + " | " +
      after.families[f] + " | " + signed(after.families[f] - before.families[f]) + " |"),
    "", "| 维度 | 基线 | 当前 | 变化 | 当前证据 |", "|---|---:|---:|---:|---|",
  ];
  for (const [i, row] of after.dimensions.entries()) {
    const old = before.dimensions[i];
    lines.push("| " + (row.title ?? row.id) + " | " + old.score + " | " + row.score +
      " | " + signed(row.score - old.score) + " | " + (row.measured ? row.evidence : "缺测") + " |");
  }
  lines.push("", "### 性能预算（各轮读数的中位数；任一轮越线即失败）", "",
    "| 项目 | 预算 | 基线 | 当前 | 当前各轮 |", "|---|---|---:|---:|---|");
  for (const m of after.metrics) {
    const prev = before.metrics.find(p => p.scenario === m.scenario && p.metric === m.metric);
    lines.push("| " + m.scenario + " · " + m.metric + " | " + m.budget + " | " + (prev?.median ?? "缺测") +
      " | " + (m.median ?? "缺测") + " | " + (m.ok ? "" : "FAIL ") + m.values.join(" / ") + " |");
  }
  lines.push("", "### 回环请求和实耗（毫秒）", "",
    "| 项目 | 基线 | 当前 |", "|---|---:|---:|");
  for (const key of ["p50", "p95", "p99", "p100"]) {
    lines.push("| 设备列表 " + key + " | " + before.inventory[key] + " | " + after.inventory[key] + " |");
  }
  for (const [key, value] of Object.entries(after.phases)) {
    lines.push("| " + key + " | " + before.phases[key] + " | " + value + " |");
  }
  lines.push("", "### 硬编码 · JS / TS", "");
  if (!meta.hardcoding) lines.push("缺测");
  else {
    lines.push("扫描文件：" + meta.hardcoding.files, "", "| 规则 | 基线 | 候选 | 新增 | 移除 | 口径 |", "|---|---:|---:|---:|---:|---|");
    for (const [name, count] of Object.entries(meta.hardcoding.rules)) {
      lines.push([name,count.before,count.after,count.added,count.removed,count.blocking?"新增阻断":"需复核"].join(" | "));
    }
  }
  lines.push("", "飞书私聊：本轮未对外发信。受控场景不算真链路，另需授权运行 benchmark:assistant-im。");
  lines.push("", "阻断：" + (blockers.join("、") || "无"),
    "回归用例：新失败 " + result.newlyFailing.length + "，恢复 " + result.recovered.length +
    "，缺失 " + result.removed.length + "，测量不完整文件 " + result.unmeasuredFiles.length +
    "，其中未观测的基线用例 " + result.unobserved.length + "，已观测非通过 " + result.failures.length + "。", "");
  for (const [label, names] of [["本次新增失败", result.newlyFailing], ["本次缺失", result.removed],
    ["测量不完整文件", result.unmeasuredFiles], ["未观测到的基线用例", result.unobserved],
    ["恢复", result.recovered], ["候选非通过", result.failures]]) {
    if (names.length) lines.push("### " + label, "", ...names.map(name => "- " + name.replaceAll("<", "&lt;")), "");
  }
  return lines.join("\n");
}

function write(path, content) {
  const out = resolve(REPO_ROOT, path);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, content);
}

export function benchmark(options = {}) {
  const pair = collectPair(options);
  const quality = compare(pair);
  const { out, meta, before, after } = pair;
  const table = formatPair(meta, quality);
  // Preserve the scenario summary contract used by existing scorecard
  // readers; only quality.ok represents the paired gate.
  const { passed, failed, total, results } = after.probe.report;
  const { finishedAt } = meta;
  const evidence = { meta, quality, before, after, passed, failed, total, results, finishedAt };
  const json = JSON.stringify(evidence, null, 2) + "\n";
  writeFileSync(join(out, "result.json"), json, { flag: "wx" });
  writeFileSync(join(out, "result.md"), table, { flag: "wx" });
  writeFileSync(join(out, "result.html"), renderPairHtml(evidence), { flag: "wx" });
  const hashes = readdirSync(out, { recursive: true }).sort().filter(f => statSync(join(out, f)).isFile())
    .map(f => createHash("sha256").update(readFileSync(join(out, f))).digest("hex") + "  " + f);
  writeFileSync(join(out, "SHA256SUMS"), hashes.join("\n") + "\n", { flag: "wx" });
  if (!options["no-persist"]) {
    const latest = join(REPO_ROOT, "dist/benchmarks/latest.json");
    writeFileSync(latest + "." + meta.runId, json, { flag: "wx" });
    renameSync(latest + "." + meta.runId, latest);
  }
  if (options.json) write(options.json, json);
  if (options.markdown) write(options.markdown, table);
  if (options["html-fragment"]) {
    const safe = table.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
    write(options["html-fragment"], "<section><pre>" + safe + "</pre></section>\n" +
      renderScenarioHtmlSection(after.probe.report, null));
  }
  if (!options.quiet) console.log(table + "\n" + relative(REPO_ROOT, out) + "/result.html");
  return quality.ok ? 0 : 1;
}
