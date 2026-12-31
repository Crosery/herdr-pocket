/**
 * Markdown, self-contained HTML, history persistence, delta comparison, and
 * scorecard adapter helpers for the 7-Scenario Real Benchmark Matrix (S1–S7).
 *
 * Output policy:
 *   - Zero Emoji anywhere in rendered tables or HTML cards.
 *   - Zero `<script>` tags, zero external URLs, zero external brand words.
 *   - Safe for direct embedding inside `capture-connected-redbox-report.mjs`
 *     and `product-scorecard.mjs`.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { round2 } from "./scorecard/rubric.mjs";

export const SCENARIO_BENCHMARK_SCHEMA_VERSION = 1;
export const DEFAULT_LATEST_REL = "docs/benchmarks/scenario-benchmark-latest.json";
export const DEFAULT_HISTORY_REL = "docs/benchmarks/scenario-benchmark-history.json";

/**
 * Computes version/run deltas between current and previous scenario benchmark reports.
 */
export function compareScenarioReports(current, previous) {
  if (!previous || typeof previous !== "object") return null;
  const prevComposite = previous.composite?.score ?? null;
  const currComposite = current.composite?.score ?? null;
  const compositeDelta =
    typeof currComposite === "number" && typeof prevComposite === "number"
      ? round2(currComposite - prevComposite)
      : null;

  const prevById = new Map((previous.scenarios ?? []).map((s) => [s.id, s]));
  const scenarios = {};
  for (const s of current.scenarios ?? []) {
    const prev = prevById.get(s.id);
    const prevScore =
      prev && prev.status === "measured" && typeof prev.score === "number" ? prev.score : null;
    const currScore =
      s.status === "measured" && typeof s.score === "number" ? s.score : null;
    const delta =
      typeof currScore === "number" && typeof prevScore === "number"
        ? round2(currScore - prevScore)
        : null;
    let direction = "na";
    if (delta !== null) {
      if (delta > 0.05) direction = "up";
      else if (delta < -0.05) direction = "down";
      else direction = "flat";
    } else if (currScore !== null && prevScore === null) {
      direction = "new";
    }
    scenarios[s.id] = { previousScore: prevScore, currentScore: currScore, delta, direction };
  }

  return {
    previousVersion: previous.version ?? "unknown",
    previousCommit: previous.commit ?? "unknown",
    previousFinishedAt: previous.finishedAt ?? null,
    compositePrevious: prevComposite,
    compositeCurrent: currComposite,
    compositeDelta,
    scenarios,
  };
}

function escapeMdCell(value) {
  return String(value ?? "").replaceAll("|", "\\|").replace(/\r?\n/g, " ");
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function formatScore(score) {
  return typeof score === "number" && Number.isFinite(score) ? score.toFixed(1) : "N/A (0.0)";
}

function formatDuration(ms) {
  const value = Math.max(0, Math.round(Number(ms) || 0));
  return value >= 1000 ? `${(value / 1000).toFixed(2)}s` : `${value}ms`;
}

function formatDelta(delta) {
  if (typeof delta !== "number" || !Number.isFinite(delta)) return "-";
  if (Math.abs(delta) < 0.05) return "0.0 (持平)";
  return `${delta > 0 ? "+" : ""}${delta.toFixed(1)}`;
}

/**
 * Renders the Boss-ready Markdown 7-Scenario Benchmark Table with the exact required columns:
 *   场景编号 | 场景名称 | 权重 | 实测得分 | 等级 | 实跑用例(通过/总数) | 耗时 | 实测证据与扣分原因
 */
export function renderScenarioMarkdownTable(report, comparison = report?.comparison ?? null) {
  const { version, commit, finishedAt, durationMs, composite, scenarios } = report;
  const lines = [];
  const shortSha = String(commit ?? "unknown").slice(0, 8);
  const deltaText =
    comparison && comparison.compositeDelta !== null
      ? ` | 较 ${comparison.previousVersion} (${String(comparison.previousCommit).slice(0, 8)}): **${formatDelta(comparison.compositeDelta)}**`
      : "";
  const integrityNote = composite.incomplete
    ? `未完整实测（覆盖权重 ${composite.measuredWeight}/${composite.totalWeight}%，跳过 ${composite.skippedIds.join(", ")} 严格按 0 分计入总分，等级封顶 ${composite.grade}，incomplete=true, normalized=false）`
    : `7/7 场景全实测（权重 ${composite.measuredWeight}/${composite.totalWeight}%，incomplete=false, normalized=false，零跳过归一化）`;

  lines.push(`## Atmamis 分场景真实 Benchmark 评分总表 · ${version} (\`${shortSha}\`)`);
  lines.push("");
  lines.push(
    `- **加权总分**：**${formatScore(composite.score)} / 100**（等级 **${composite.grade}** · ${composite.gradeLabel}）${deltaText}`,
  );
  lines.push(`- **评测口径**：${integrityNote}`);
  lines.push(
    `- **执行统计**：实跑场景 ${scenarios.filter((s) => s.status === "measured").length}/${scenarios.length} | 实跑用例 ${report.passedCases}/${report.totalCases} | 总耗时 ${formatDuration(durationMs)} | 完成时间 ${finishedAt}`,
  );
  lines.push("");
  lines.push("| 场景编号 | 场景名称 | 权重 | 实测得分 | 等级 | 实跑用例(通过/总数) | 耗时 | 实测证据与扣分原因 |");
  lines.push("|----------|----------|------|----------|------|---------------------|------|--------------------|");

  for (const s of scenarios) {
    const casesStr = s.status === "measured" ? `${s.passedCases}/${s.totalCases}` : "0/0 (未实跑)";
    const durStr = s.status === "measured" ? formatDuration(s.durationMs) : "-";
    const cmp = comparison?.scenarios?.[s.id];
    const scoreCell =
      cmp && typeof cmp.delta === "number" && Math.abs(cmp.delta) >= 0.05
        ? `**${formatScore(s.score)}** (${formatDelta(cmp.delta)})`
        : `**${formatScore(s.score)}**`;
    lines.push(
      `| ${escapeMdCell(s.id)} | ${escapeMdCell(s.title)} | ${s.weight}% | ${scoreCell} | ${escapeMdCell(s.grade)} | ${escapeMdCell(casesStr)} | ${escapeMdCell(durStr)} | ${escapeMdCell(s.evidence)} |`,
    );
  }

  const totalDeductionScenarios = scenarios
    .filter((s) => s.status !== "measured" || (typeof s.score === "number" && s.score < 99.95))
    .map((s) => `${s.id}(${formatScore(s.score)})`);
  const summaryEvidence =
    totalDeductionScenarios.length > 0
      ? `实测扣分/未测项: ${totalDeductionScenarios.join(", ")}`
      : "全部 7 大场景满分通过，无扣分项";

  lines.push(
    `| **总计** | **7 大真实产品场景加权总评** | **${composite.totalWeight}%** | **${formatScore(composite.score)}** | **${composite.grade}** | **${report.passedCases}/${report.totalCases}** | **${formatDuration(durationMs)}** | ${escapeMdCell(summaryEvidence)} |`,
  );
  lines.push("");

  const deductionLines = [];
  for (const s of scenarios) {
    if (s.status !== "measured" || (Array.isArray(s.deductions) && s.deductions.length > 0)) {
      const lost = round2(((100 - (typeof s.score === "number" ? s.score : 0)) / 100) * s.weight);
      deductionLines.push(
        `- **${s.id} · ${s.title}**（得分 ${formatScore(s.score)}，拖累总分 -${lost.toFixed(2)} 分）：${(s.deductions ?? []).join("；") || "未实测"}`,
      );
    }
  }
  if (deductionLines.length > 0) {
    lines.push("### 扣分原因与待治理清单");
    lines.push("");
    lines.push(...deductionLines);
    lines.push("");
  }

  return `${lines.join("\n")}\n`;
}

/**
 * Renders a 100% self-contained, CSP-safe HTML `<section>` fragment for embedding into
 * `capture-connected-redbox-report.mjs` or `product-scorecard.mjs` delivery reports.
 */
export function renderScenarioHtmlSection(report, comparison = report?.comparison ?? null) {
  const { version, commit, finishedAt, durationMs, composite, scenarios } = report;
  const shortSha = String(commit ?? "unknown").slice(0, 8);
  const rowsHtml = scenarios
    .map((s) => {
      const casesStr = s.status === "measured" ? `${s.passedCases}/${s.totalCases}` : "0/0 (未实跑)";
      const durStr = s.status === "measured" ? formatDuration(s.durationMs) : "-";
      const badgeClass =
        s.status !== "measured"
          ? "sb-badge-warn"
          : s.score >= 92
            ? "sb-badge-ok"
            : s.score >= 74
              ? "sb-badge-mid"
              : "sb-badge-warn";
      return `        <tr>
          <td><strong>${escapeHtml(s.id)}</strong></td>
          <td>${escapeHtml(s.title)}</td>
          <td>${s.weight}%</td>
          <td><strong>${escapeHtml(formatScore(s.score))}</strong></td>
          <td><span class="sb-badge ${badgeClass}">${escapeHtml(s.grade)}</span></td>
          <td>${escapeHtml(casesStr)}</td>
          <td>${escapeHtml(durStr)}</td>
          <td>${escapeHtml(s.evidence)}</td>
        </tr>`;
    })
    .join("\n");

  const deltaBadge =
    comparison && comparison.compositeDelta !== null
      ? ` · 环比 ${escapeHtml(formatDelta(comparison.compositeDelta))}`
      : "";

  return `<section class="atmamis-scenario-benchmark-card" data-benchmark-version="${escapeHtml(version)}" data-benchmark-commit="${escapeHtml(shortSha)}">
  <style>
    .atmamis-scenario-benchmark-card { border:1px solid #e4e4e7; border-radius:14px; padding:18px 20px; background:#ffffff; color:#18181b; margin:16px 0; }
    .atmamis-scenario-benchmark-card h3 { margin:0 0 6px; font-size:16px; }
    .atmamis-scenario-benchmark-card .sb-meta { margin:0 0 12px; font-size:12.5px; color:#52525b; }
    .atmamis-scenario-benchmark-card table { width:100%; border-collapse:collapse; font-size:12.5px; }
    .atmamis-scenario-benchmark-card th, .atmamis-scenario-benchmark-card td { border:1px solid #e4e4e7; padding:8px 9px; text-align:left; vertical-align:top; word-break:break-word; }
    .atmamis-scenario-benchmark-card th { background:#f8fafc; font-weight:600; }
    .atmamis-scenario-benchmark-card tfoot td { background:#fff1f2; font-weight:600; }
    .atmamis-scenario-benchmark-card .sb-badge { display:inline-block; padding:1px 7px; border-radius:999px; font-weight:600; font-size:11.5px; }
    .atmamis-scenario-benchmark-card .sb-badge-ok { background:#ecfdf5; color:#047857; }
    .atmamis-scenario-benchmark-card .sb-badge-mid { background:#eff6ff; color:#1d4ed8; }
    .atmamis-scenario-benchmark-card .sb-badge-warn { background:#fff1f2; color:#be123c; }
    [data-theme="dark"] .atmamis-scenario-benchmark-card { background:#18181b; color:#f4f4f5; border-color:#3f3f46; }
    [data-theme="dark"] .atmamis-scenario-benchmark-card th { background:#27272a; }
    [data-theme="dark"] .atmamis-scenario-benchmark-card th, [data-theme="dark"] .atmamis-scenario-benchmark-card td { border-color:#3f3f46; }
    [data-theme="dark"] .atmamis-scenario-benchmark-card tfoot td { background:#3b1622; }
  </style>
  <h3>分场景真实 Benchmark 矩阵评分（${escapeHtml(version)} · ${escapeHtml(shortSha)}）</h3>
  <p class="sb-meta">加权总分 <strong>${escapeHtml(formatScore(composite.score))} / 100</strong>（Grade <strong>${escapeHtml(composite.grade)}</strong> · ${escapeHtml(composite.gradeLabel)}${deltaBadge}） | 覆盖权重 ${composite.measuredWeight}/${composite.totalWeight}% | incomplete=${String(composite.incomplete)} | normalized=${String(composite.normalized)} | 总耗时 ${escapeHtml(formatDuration(durationMs))} | ${escapeHtml(finishedAt)}</p>
  <table>
    <thead>
      <tr><th>场景编号</th><th>场景名称</th><th>权重</th><th>实测得分</th><th>等级</th><th>实跑用例(通过/总数)</th><th>耗时</th><th>实测证据与扣分原因</th></tr>
    </thead>
    <tbody>
${rowsHtml}
    </tbody>
    <tfoot>
      <tr>
        <td>总计</td>
        <td>7 大真实产品场景加权总评</td>
        <td>${composite.totalWeight}%</td>
        <td>${escapeHtml(formatScore(composite.score))}</td>
        <td>${escapeHtml(composite.grade)}</td>
        <td>${report.passedCases}/${report.totalCases}</td>
        <td>${escapeHtml(formatDuration(durationMs))}</td>
        <td>${escapeHtml(composite.incomplete ? `未完整实测 (${composite.skippedIds.join(", ")})` : "7/7 全实测，零跳过归一化")}</td>
      </tr>
    </tfoot>
  </table>
</section>`;
}

/**
 * Strips verbose per-check details into a compact history ledger record.
 */
export function buildCompactScenarioHistoryEntry(report) {
  return {
    schemaVersion: report.schemaVersion,
    version: report.version,
    commit: report.commit,
    branch: report.branch,
    finishedAt: report.finishedAt,
    durationMs: report.durationMs,
    composite: report.composite,
    passedCases: report.passedCases,
    totalCases: report.totalCases,
    scenarios: report.scenarios.map((s) => ({
      id: s.id,
      key: s.key,
      title: s.title,
      weight: s.weight,
      status: s.status,
      ok: s.ok,
      score: s.score,
      grade: s.grade,
      passedCases: s.passedCases,
      totalCases: s.totalCases,
      durationMs: s.durationMs,
      deductions: s.deductions,
    })),
  };
}

export function loadPreviousScenarioBenchmark(historyPath, currentCommit = "") {
  const abs = resolve(historyPath);
  if (!existsSync(abs)) return null;
  try {
    const parsed = JSON.parse(readFileSync(abs, "utf8"));
    const entries = Array.isArray(parsed?.entries) ? parsed.entries : [];
    if (entries.length === 0) return null;
    const distinct = [...entries].reverse().find((e) => e.commit !== currentCommit);
    return distinct ?? entries[entries.length - 1];
  } catch {
    return null;
  }
}

export function loadLatestScenarioBenchmark(rootDir, latestRel = DEFAULT_LATEST_REL) {
  const abs = resolve(rootDir, latestRel);
  if (!existsSync(abs)) return null;
  try {
    const parsed = JSON.parse(readFileSync(abs, "utf8"));
    if (parsed && Array.isArray(parsed.scenarios) && parsed.composite) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

export function writeLatestScenarioBenchmark(latestPath, report) {
  const abs = resolve(latestPath);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  return abs;
}

export function recordScenarioBenchmarkHistory(historyPath, report) {
  const abs = resolve(historyPath);
  let history = { schemaVersion: SCENARIO_BENCHMARK_SCHEMA_VERSION, entries: [] };
  if (existsSync(abs)) {
    try {
      const existing = JSON.parse(readFileSync(abs, "utf8"));
      if (existing && Array.isArray(existing.entries)) {
        history = existing;
      }
    } catch {
      // Recover cleanly from corrupt history JSON.
    }
  }
  const entry = buildCompactScenarioHistoryEntry(report);
  const idx = history.entries.findIndex(
    (item) => item.version === entry.version && item.commit === entry.commit,
  );
  if (idx >= 0) history.entries[idx] = entry;
  else history.entries.push(entry);

  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, `${JSON.stringify(history, null, 2)}\n`, "utf8");
  return history;
}

export function toScorecardAiBenchSummary(report) {
  if (!report || !report.composite || !Array.isArray(report.scenarios)) {
    return null;
  }
  return {
    schemaVersion: report.schemaVersion,
    version: report.version,
    commit: report.commit,
    finishedAt: report.finishedAt,
    compositeScore: report.composite.score,
    grade: report.composite.grade,
    incomplete: report.composite.incomplete,
    normalized: report.composite.normalized,
    passed: report.passed,
    failed: report.failed,
    total: report.total,
    results: report.results,
    scenarios: report.scenarios.map((s) => ({
      id: s.id,
      title: s.title,
      weight: s.weight,
      status: s.status,
      score: s.score,
      grade: s.grade,
      passedCases: s.passedCases,
      totalCases: s.totalCases,
    })),
  };
}
