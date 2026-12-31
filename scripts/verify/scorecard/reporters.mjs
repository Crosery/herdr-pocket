/**
 * Markdown & self-contained HTML scorecard renderers.
 *
 * Output policy:
 *   - Zero Emoji anywhere in rendered tables or HTML cards.
 *   - Zero external brand mentions or external URLs/CDNs (100% CSP-safe for
 *     embedding inside `docs/reports/vX.Y.Z-delivery-report.html`).
 *   - Clean Light + Dark styling using Atmamis pink accent & neutral tokens.
 */

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function escapeMdCell(value) {
  return String(value ?? "").replaceAll("|", "\\|").replace(/\r?\n/g, " ");
}

function formatScore(score) {
  return typeof score === "number" && Number.isFinite(score) ? score.toFixed(1) : "N/A";
}

function formatDelta(delta, direction) {
  if (typeof delta === "number" && Number.isFinite(delta)) {
    if (Math.abs(delta) < 0.05) return "0.0 (持平)";
    const sign = delta > 0 ? "+" : "";
    return `${sign}${delta.toFixed(1)}`;
  }
  if (direction === "new") return "NEW";
  return "-";
}

function formatStatus(status) {
  if (status === "measured") return "已实测";
  if (status === "skipped") return "skipped (N/A)";
  return status;
}

/**
 * Renders the Markdown version scorecard report:
 *   1. Version summary header & composite grade/delta
 *   2. 7-dimension scorecard table
 *   3. Chrome Trace Top 5 slow events attribution table
 *   4. Top 5 next-version deduction guidance list
 *   5. D6 domain contract breakdown
 */
export function renderMarkdownReport(scorecard, comparison = null) {
  const { version, commit, generatedAt, composite, dimensions, trace, topDeductions } = scorecard;
  const lines = [];

  const compositeStr = formatScore(composite?.score);
  const deltaHeader =
    comparison && comparison.compositeDelta !== null
      ? ` | 较 ${comparison.previousVersion} (${comparison.previousCommit.slice(0, 8)}): **${formatDelta(comparison.compositeDelta)}**`
      : "";
  const normNote = composite?.incomplete
    ? `（已测权重 ${composite.measuredWeight}/${composite.totalWeight}%，未测维度 ${composite.skippedIds.join(", ")} 严格按 0 分计入总分且封顶 Grade ${composite.grade}，绝不归一化虚高）`
    : `（7 维全实测 ${composite?.measuredWeight ?? 0}/${composite?.totalWeight ?? 100}%，零归一化虚高）`;

  lines.push(`## Atmamis 产品多维量化评分看板 · ${version} (\`${String(commit).slice(0, 8)}\`)`);
  lines.push("");
  lines.push(
    `- **加权总分**：**${compositeStr} / 100**（等级 **${composite?.grade ?? "N/A"}** · ${composite?.gradeLabel ?? "未评测"}）${deltaHeader}`,
  );
  lines.push(`- **权重覆盖**：${normNote}`);
  lines.push(`- **生成时间**：${generatedAt} | **耗时**：${scorecard.durationMs}ms`);
  lines.push("");

  // 1. Fixed 7-dimension table
  lines.push("### 一、7 维版本评分总表");
  lines.push("");
  lines.push("| 维度 | 权重 | 状态 | 本版分数 | 上版分数 | 环比 Delta | 关键实测指标 | 扣分主因 |");
  lines.push("|------|------|------|----------|----------|------------|--------------|----------|");
  for (const dim of dimensions) {
    const cmp = comparison?.dimensions?.[dim.id] ?? null;
    const effW = composite?.effectiveWeights?.[dim.id];
    const weightCol =
      composite?.normalized && dim.status === "measured" && typeof effW === "number"
        ? `${dim.weight}% (折算 ${effW.toFixed(1)}%)`
        : `${dim.weight}%`;
    lines.push(
      `| ${escapeMdCell(`${dim.id} · ${dim.title}`)} | ${escapeMdCell(weightCol)} | ${escapeMdCell(formatStatus(dim.status))} | **${formatScore(dim.score)}** | ${formatScore(cmp?.previousScore)} | ${escapeMdCell(formatDelta(cmp?.delta, cmp?.direction))} | ${escapeMdCell(dim.keyMetrics)} | ${escapeMdCell(dim.primaryDeduction)} |`,
    );
  }
  lines.push("");

  // 2. Chrome Trace attribution table
  lines.push("### 二、Chromium Trace 慢事件归因（Top 5）");
  lines.push("");
  const slowEvents = trace?.summary?.topSlowEvents ?? [];
  if (slowEvents.length > 0) {
    lines.push(
      `Trace 统计：总事件 \`${trace.summary.totalEvents}\`，Long Task (>50ms) \`${trace.summary.longTaskCount}\` 次，TBT \`${trace.summary.tbtMs}ms\`，最长任务 \`${trace.summary.maxTaskMs}ms\`。`,
    );
    if (trace.artifactPath) {
      lines.push(`Trace 文件：\`${trace.artifactPath}\`（仅本地诊断存档，不纳入 Git 追踪）`);
    }
    lines.push("");
    lines.push("| 排名 | Trace 事件 | 分类 | 耗时 (ms) | 归因来源 / 细节 |");
    lines.push("|------|------------|------|-----------|-----------------|");
    slowEvents.forEach((ev, idx) => {
      lines.push(
        `| #${idx + 1} | \`${escapeMdCell(ev.name)}\` | ${escapeMdCell(ev.category || "-")} | ${ev.durationMs}ms | ${escapeMdCell(ev.detail)} |`,
      );
    });
  } else {
    lines.push("本次运行未采集 Chrome Trace（例如传入 `--skip-browser` 或未构建 `apps/desktop/dist`）。");
  }
  lines.push("");

  // 3. Top 5 deduction guidance
  lines.push("### 三、下版优化导向（扣分影响 Top 5）");
  lines.push("");
  if (topDeductions && topDeductions.length > 0) {
    lines.push("| 优先级 | 维度 | 扣分项 | 实测值 | 目标值 | 对总分扣分 | 建议优化动作 |");
    lines.push("|--------|------|--------|--------|--------|------------|--------------|");
    topDeductions.forEach((item, idx) => {
      lines.push(
        `| P${idx + 1} | ${escapeMdCell(`${item.dimensionId} · ${item.dimensionTitle}`)} | ${escapeMdCell(item.label)} | ${escapeMdCell(item.measuredDisplay)} | ${escapeMdCell(item.targetDisplay)} | -${item.weightedPointsLost.toFixed(2)} 分 | ${escapeMdCell(item.recommendation)} |`,
      );
    });
  } else {
    lines.push("所有已测维度均已达到目标基线，无显著扣分项。");
  }
  lines.push("");

  // 4. Low-dimension root-cause & headroom inventory
  const lowDims = scorecard.lowDimensionAnalysis ?? [];
  if (lowDims.length > 0) {
    lines.push("### 四、低分维度精确根因与提分空间清单（< 85 分或未实测）");
    lines.push("");
    for (const item of lowDims) {
      lines.push(
        `- **${item.dimensionId} · ${item.dimensionTitle}**（当前 **${item.score.toFixed(1)}/100**，权重 ${item.weight}%，拖累总分 **-${item.weightedPointsLost.toFixed(2)} 分**，剩余提分空间 ${item.headroomPoints.toFixed(1)} 分）：`,
      );
      for (const rc of item.rootCauses) {
        lines.push(
          `  - ${rc.label}：实测 \`${rc.measuredDisplay}\`（目标 \`${rc.targetDisplay}\`，子项 ${rc.subScore}/100，总分影响 -${rc.weightedPointsLost.toFixed(2)} 分）— ${rc.recommendation}`,
        );
      }
    }
    lines.push("");
  }

  // 5. D6 domain reliability suite summary
  const d6 = dimensions.find((d) => d.id === "D6");
  const suites = d6?.raw?.suites ?? [];
  if (suites.length > 0) {
    lines.push("### 五、领域可靠性与安全契约明细（D6）");
    lines.push("");
    lines.push("| 契约套件 | 覆盖范围 | 状态 | 用例 | 耗时 |");
    lines.push("|----------|----------|------|------|------|");
    for (const s of suites) {
      lines.push(
        `| \`${escapeMdCell(s.id)}\` | ${escapeMdCell(s.title)} | ${s.ok ? "PASS" : "FAIL"} | ${s.passed}/${s.tests} | ${s.durationMs}ms |`,
      );
    }
    lines.push("");
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

/**
 * Renders a self-contained HTML scorecard card fragment (`<section>`) that can be
 * embedded directly into `docs/reports/vX.Y.Z-delivery-report.html`.
 * Uses zero scripts, zero external resources, and supports both Light and Dark themes.
 */
export function renderHtmlCardFragment(scorecard, comparison = null) {
  const { version, commit, generatedAt, composite, dimensions, trace, topDeductions } = scorecard;
  const shortSha = String(commit ?? "unknown").slice(0, 8);
  const deltaText =
    comparison && comparison.compositeDelta !== null
      ? `较 ${comparison.previousVersion} ${formatDelta(comparison.compositeDelta)}`
      : "首次基准基线";
  const deltaClass =
    comparison && typeof comparison.compositeDelta === "number"
      ? comparison.compositeDelta > 0.05
        ? "is-up"
        : comparison.compositeDelta < -0.05
          ? "is-down"
          : "is-flat"
      : "is-flat";

  const dimRows = dimensions
    .map((dim) => {
      const cmp = comparison?.dimensions?.[dim.id] ?? null;
      const pct = typeof dim.score === "number" ? Math.max(0, Math.min(100, dim.score)) : 0;
      const tone =
        dim.status !== "measured"
          ? "is-muted"
          : dim.score >= 85
            ? "is-good"
            : dim.score >= 70
              ? "is-warn"
              : "is-bad";
      const dClass =
        cmp?.direction === "up" ? "is-up" : cmp?.direction === "down" ? "is-down" : "is-flat";
      return `      <tr>
        <td class="sc-col-dim"><strong>${escapeHtml(dim.id)}</strong> · ${escapeHtml(dim.title)}</td>
        <td class="sc-col-num">${dim.weight}%</td>
        <td class="sc-col-score">
          <span class="sc-pill ${tone}">${escapeHtml(formatScore(dim.score))}</span>
          <div class="sc-bar"><span class="sc-bar-fill ${tone}" style="width:${pct}%"></span></div>
        </td>
        <td class="sc-col-num ${dClass}">${escapeHtml(formatDelta(cmp?.delta, cmp?.direction))}</td>
        <td class="sc-col-metrics">${escapeHtml(dim.keyMetrics)}</td>
        <td class="sc-col-note">${escapeHtml(dim.primaryDeduction)}</td>
      </tr>`;
    })
    .join("\n");

  const traceRows = (trace?.summary?.topSlowEvents ?? [])
    .map(
      (ev, idx) => `      <tr>
        <td class="sc-col-num">#${idx + 1}</td>
        <td class="sc-mono">${escapeHtml(ev.name)}</td>
        <td>${escapeHtml(ev.category || "-")}</td>
        <td class="sc-col-num">${escapeHtml(ev.durationMs)}ms</td>
        <td class="sc-mono">${escapeHtml(ev.detail)}</td>
      </tr>`,
    )
    .join("\n");

  const deductionItems = (topDeductions ?? [])
    .map(
      (item, idx) => `      <li>
        <span class="sc-rank">P${idx + 1}</span>
        <strong>${escapeHtml(item.dimensionId)} · ${escapeHtml(item.label)}</strong>
        <span class="sc-loss">-${item.weightedPointsLost.toFixed(2)} 分</span>
        <div class="sc-rec-meta">实测 ${escapeHtml(item.measuredDisplay)} · 目标 ${escapeHtml(item.targetDisplay)} — ${escapeHtml(item.recommendation)}</div>
      </li>`,
    )
    .join("\n");

  return `<section class="atmamis-scorecard-card" data-scorecard-version="${escapeHtml(version)}" data-scorecard-commit="${escapeHtml(shortSha)}">
  <style>
    .atmamis-scorecard-card {
      --sc-bg: #ffffff;
      --sc-surface: #fdf7f9;
      --sc-border: #f2d5df;
      --sc-ink: #18181b;
      --sc-muted: #52525b;
      --sc-accent: #e11d48;
      --sc-accent-soft: #fff1f2;
      --sc-good: #15803d;
      --sc-good-bg: #dcfce7;
      --sc-warn: #a16207;
      --sc-warn-bg: #fef9c3;
      --sc-bad: #be123c;
      --sc-bad-bg: #ffe4e6;
      font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Segoe UI", system-ui, sans-serif;
      background: var(--sc-bg);
      color: var(--sc-ink);
      border: 1px solid var(--sc-border);
      border-radius: 16px;
      padding: 20px 22px;
      margin: 16px 0;
      box-sizing: border-box;
    }
    @media (prefers-color-scheme: dark) {
      .atmamis-scorecard-card {
        --sc-bg: #14151a;
        --sc-surface: #1d1e26;
        --sc-border: #382530;
        --sc-ink: #f4f4f5;
        --sc-muted: #a1a1aa;
        --sc-accent: #fb7185;
        --sc-accent-soft: #311722;
        --sc-good: #86efac;
        --sc-good-bg: #173326;
        --sc-warn: #fde047;
        --sc-warn-bg: #362c14;
        --sc-bad: #fda4af;
        --sc-bad-bg: #3f1822;
      }
    }
    [data-theme="dark"] .atmamis-scorecard-card {
      --sc-bg: #14151a;
      --sc-surface: #1d1e26;
      --sc-border: #382530;
      --sc-ink: #f4f4f5;
      --sc-muted: #a1a1aa;
      --sc-accent: #fb7185;
      --sc-accent-soft: #311722;
      --sc-good: #86efac;
      --sc-good-bg: #173326;
      --sc-warn: #fde047;
      --sc-warn-bg: #362c14;
      --sc-bad: #fda4af;
      --sc-bad-bg: #3f1822;
    }
    .sc-header { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 14px; padding-bottom: 14px; border-bottom: 1px solid var(--sc-border); }
    .sc-title { margin: 0; font-size: 18px; font-weight: 700; }
    .sc-sub { margin: 4px 0 0; font-size: 12px; color: var(--sc-muted); }
    .sc-hero { display: flex; align-items: baseline; gap: 10px; background: var(--sc-accent-soft); border: 1px solid var(--sc-border); border-radius: 12px; padding: 10px 16px; }
    .sc-hero-score { font-size: 28px; font-weight: 800; color: var(--sc-accent); font-variant-numeric: tabular-nums; }
    .sc-hero-grade { font-size: 13px; font-weight: 700; padding: 2px 8px; border-radius: 999px; background: var(--sc-accent); color: #ffffff; }
    .sc-hero-delta { font-size: 12px; font-weight: 600; }
    .is-up { color: var(--sc-good); }
    .is-down { color: var(--sc-bad); }
    .is-flat { color: var(--sc-muted); }
    .sc-sec-title { margin: 18px 0 8px; font-size: 14px; font-weight: 700; color: var(--sc-ink); }
    .sc-table { width: 100%; border-collapse: collapse; font-size: 12.5px; table-layout: fixed; }
    .sc-table th, .sc-table td { border-bottom: 1px solid var(--sc-border); padding: 8px 8px; text-align: left; vertical-align: top; overflow-wrap: anywhere; }
    .sc-table th { font-weight: 600; color: var(--sc-muted); background: var(--sc-surface); }
    .sc-col-num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
    .sc-pill { display: inline-block; min-width: 44px; text-align: center; padding: 2px 7px; border-radius: 999px; font-weight: 700; font-size: 12px; font-variant-numeric: tabular-nums; }
    .sc-pill.is-good { background: var(--sc-good-bg); color: var(--sc-good); }
    .sc-pill.is-warn { background: var(--sc-warn-bg); color: var(--sc-warn); }
    .sc-pill.is-bad { background: var(--sc-bad-bg); color: var(--sc-bad); }
    .sc-pill.is-muted { background: var(--sc-surface); color: var(--sc-muted); }
    .sc-bar { height: 5px; border-radius: 999px; background: var(--sc-surface); margin-top: 5px; overflow: hidden; }
    .sc-bar-fill { display: block; height: 100%; border-radius: 999px; }
    .sc-bar-fill.is-good { background: var(--sc-good); }
    .sc-bar-fill.is-warn { background: var(--sc-warn); }
    .sc-bar-fill.is-bad { background: var(--sc-accent); }
    .sc-bar-fill.is-muted { background: var(--sc-muted); }
    .sc-mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11.5px; }
    .sc-rec-list { list-style: none; padding: 0; margin: 0; display: grid; gap: 8px; }
    .sc-rec-list li { background: var(--sc-surface); border: 1px solid var(--sc-border); border-radius: 10px; padding: 9px 12px; font-size: 12.5px; }
    .sc-rank { display: inline-block; font-size: 11px; font-weight: 700; padding: 1px 6px; border-radius: 6px; background: var(--sc-accent); color: #ffffff; margin-right: 6px; }
    .sc-loss { float: right; font-weight: 700; color: var(--sc-bad); font-variant-numeric: tabular-nums; }
    .sc-rec-meta { margin-top: 4px; font-size: 12px; color: var(--sc-muted); }
  </style>
  <div class="sc-header">
    <div>
      <h3 class="sc-title">Atmamis 固定多维质量评分看板 · ${escapeHtml(version)}</h3>
      <p class="sc-sub">Commit <span class="sc-mono">${escapeHtml(shortSha)}</span> · 已测权重 ${composite?.measuredWeight ?? 0}/${composite?.totalWeight ?? 100}%${composite?.incomplete ? `（未测维度 ${(composite.skippedIds ?? []).join(", ")} 严格按 0 分计并封顶 ${escapeHtml(composite.grade)}）` : "（7 维全实测，零归一化虚高）"} · ${escapeHtml(generatedAt)}</p>
    </div>
    <div class="sc-hero">
      <span class="sc-hero-score">${escapeHtml(formatScore(composite?.score))}</span>
      <span class="sc-hero-grade">${escapeHtml(composite?.grade ?? "N/A")} · ${escapeHtml(composite?.gradeLabel ?? "未评测")}</span>
      <span class="sc-hero-delta ${deltaClass}">${escapeHtml(deltaText)}</span>
    </div>
  </div>
  <h4 class="sc-sec-title">7 维实测打分明细</h4>
  <table class="sc-table">
    <colgroup>
      <col style="width:18%">
      <col style="width:7%">
      <col style="width:12%">
      <col style="width:9%">
      <col style="width:30%">
      <col style="width:24%">
    </colgroup>
    <thead>
      <tr>
        <th>维度</th>
        <th class="sc-col-num">权重</th>
        <th>实测分</th>
        <th class="sc-col-num">Delta</th>
        <th>关键实测指标</th>
        <th>扣分主因</th>
      </tr>
    </thead>
    <tbody>
${dimRows}
    </tbody>
  </table>
${
  traceRows
    ? `  <h4 class="sc-sec-title">Chromium Trace 慢事件归因（Top 5 · LongTask ${trace.summary.longTaskCount} 次 · TBT ${trace.summary.tbtMs}ms）</h4>
  <table class="sc-table">
    <colgroup>
      <col style="width:8%">
      <col style="width:22%">
      <col style="width:22%">
      <col style="width:12%">
      <col style="width:36%">
    </colgroup>
    <thead>
      <tr>
        <th class="sc-col-num">排名</th>
        <th>事件</th>
        <th>分类</th>
        <th class="sc-col-num">耗时</th>
        <th>归因细节</th>
      </tr>
    </thead>
    <tbody>
${traceRows}
    </tbody>
  </table>`
    : ""
}
${
  deductionItems
    ? `  <h4 class="sc-sec-title">下版扣分优化导向（Top 5）</h4>
  <ul class="sc-rec-list">
${deductionItems}
  </ul>`
    : ""
}
${
  Array.isArray(scorecard.lowDimensionAnalysis) && scorecard.lowDimensionAnalysis.length > 0
    ? `  <h4 class="sc-sec-title">低分维度精确根因与提分空间清单</h4>
  <ul class="sc-rec-list">
${scorecard.lowDimensionAnalysis
  .map(
    (dim) => `      <li>
        <strong>${escapeHtml(dim.dimensionId)} · ${escapeHtml(dim.dimensionTitle)}</strong>（${dim.score.toFixed(1)}/100 · 权重 ${dim.weight}%）
        <span class="sc-loss">-${dim.weightedPointsLost.toFixed(2)} 分</span>
        <div class="sc-rec-meta">${dim.rootCauses
          .map(
            (rc) =>
              `${escapeHtml(rc.label)}: 实测 ${escapeHtml(rc.measuredDisplay)} / 目标 ${escapeHtml(rc.targetDisplay)}（${escapeHtml(rc.recommendation)}）`,
          )
          .join("；")}</div>
      </li>`,
  )
  .join("\n")}
  </ul>`
    : ""
}
</section>`;
}

/**
 * Wraps the HTML scorecard card fragment into a complete standalone HTML5 document.
 */
export function renderStandaloneHtmlReport(scorecard, comparison = null) {
  const card = renderHtmlCardFragment(scorecard, comparison);
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Atmamis 产品多维量化评分报告 · ${escapeHtml(scorecard.version)}</title>
  <style>
    body { margin: 0; padding: 24px; background: #faf7f8; color: #18181b; }
    main { max-width: 1120px; margin: 0 auto; }
    @media (prefers-color-scheme: dark) { body { background: #0e0f12; color: #f4f4f5; } }
  </style>
</head>
<body>
  <main>
${card}
  </main>
</body>
</html>
`;
}
