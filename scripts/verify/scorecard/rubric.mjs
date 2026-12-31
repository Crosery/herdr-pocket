/**
 * Fixed 7-dimension Atmamis Product Scorecard rubric, scoring formulas,
 * weighted composite normalization, deduction attribution, and version diffing.
 *
 * Every weight and threshold is defined as a semantically named constant with
 * explicit project rationale. Missing/skipped dimensions are never given
 * fabricated scores: they are marked `"skipped"` and the composite total is
 * renormalized strictly across measured dimensions.
 */

export const SCORECARD_SCHEMA_VERSION = 1;

/**
 * Fixed 7-dimension definitions whose canonical weights sum to 100.
 */
export const DIMENSION_SPECS = Object.freeze([
  {
    id: "D1",
    key: "performance_trace",
    title: "性能与 Trace",
    weight: 20,
    description: "Desktop Chromium 首绘/切换 P95/Long Task/TBT/FPS、Chrome Trace Top 慢事件与 hostd 事件循环 P99 延迟",
  },
  {
    id: "D2",
    key: "memory_restraint",
    title: "内存与后台克制",
    weight: 20,
    description: "Chromium 多视图切换后 GC 净增量（Heap/DOM/Listeners）、前端首屏 gzip 与懒加载占比、hostd 空载 RSS",
  },
  {
    id: "D3",
    key: "ux_zero_occlusion",
    title: "UX 交互与零遮挡",
    weight: 15,
    description: "宽/窄视口 × 明/暗双主题实测可见控件零裁剪率、elementFromPoint 零遮挡率、零水平溢流与零运行时报错",
  },
  {
    id: "D4",
    key: "design_brand_purity",
    title: "设计规范与品牌纯净",
    weight: 15,
    description: "Pocket 原语合规、零 Emoji、品牌纯净守卫、零 GPU 违规 background-position 动画与明暗双主题令牌完整度",
  },
  {
    id: "D5",
    key: "architecture_modularity",
    title: "架构与模块化健康度",
    weight: 15,
    description: "超 800 行巨石文件数与超限总行数、文件体积棘轮合规、Desktop vs Mobile 核心库重复度与 hygiene 通过率",
  },
  {
    id: "D6",
    key: "domain_reliability_security",
    title: "领域可靠性与安全边界",
    weight: 10,
    description: "协议加密与白名单、浏览器坐标/鉴权沙箱、双平面/生命周期契约、凭证隔离与防泄漏门禁实跑结果",
  },
  {
    id: "D7",
    key: "ai_capability_human_likeness",
    title: "AI 能力与拟人度",
    weight: 5,
    description: "run-benchmarks.mjs 真实全链基准通过率（快跑模式无存档时标 skipped 并按已测权重归一化，绝不造假）",
  },
]);

/**
 * Semantic scoring budgets and penalty coefficients.
 * Each range defines [ideal (100 pts), floor (0 pts)] grounded in interactive
 * desktop/daemon ergonomics and repo guardrails.
 */
export const SCORING_THRESHOLDS = Object.freeze({
  D1: Object.freeze({
    // Local compiled desktop bundle should paint & become interactive within 1.2s; >5s feels sluggish.
    firstReadyMs: Object.freeze({ ideal: 1200, floor: 5000 }),
    // View/tab switches should settle within ~120ms for crisp desktop responsiveness; >900ms lags.
    interactionP95Ms: Object.freeze({ ideal: 120, floor: 900 }),
    // Long tasks (>50ms) drop frames on 60Hz displays; 0 is ideal, >=15 indicates sustained jank.
    longTaskCount: Object.freeze({ ideal: 0, floor: 15 }),
    // Total Blocking Time aligned with interactive main-thread responsiveness budget.
    tbtMs: Object.freeze({ ideal: 150, floor: 1500 }),
    // Smooth 60Hz compositor target; >=55 fps full credit, <=20 fps unacceptable.
    fps: Object.freeze({ floor: 20, ideal: 55 }),
    // Hostd idle event-loop P99 lag should stay <=15ms so terminal/RPC wakeups stay immediate.
    hostdIdleLagP99Ms: Object.freeze({ ideal: 15, floor: 120 }),
    // Under synthetic event bursts hostd P99 lag should remain <=30ms.
    hostdLoadLagP99Ms: Object.freeze({ ideal: 30, floor: 200 }),
  }),
  D2: Object.freeze({
    // Net retained JS heap after visiting views + returning home + GC; <=8MB means minimal background retention.
    heapDeltaMB: Object.freeze({ ideal: 8, floor: 80 }),
    // Net retained DOM nodes after returning home; <=200 prevents hidden-view DOM bloat.
    nodesDelta: Object.freeze({ ideal: 200, floor: 4000 }),
    // Net retained JS event listeners after returning home; <=40 catches detached listener leaks.
    listenersDelta: Object.freeze({ ideal: 40, floor: 800 }),
    // Initial JS+CSS gzip payload loaded on boot; <=350KB keeps WebView & H5 startup nimble; 3500KB floor preserves gradient for incremental splitting.
    initialTotalGzipKB: Object.freeze({ ideal: 350, floor: 3500 }),
    // Share of JS gzip deferred to lazy route/panel chunks; >=45% avoids eager heavy-panel loading.
    lazyChunkRatioPct: Object.freeze({ floor: 0, ideal: 45 }),
    // Always-on hostd daemon idle RSS budget; <=90MB is lean, >=350MB indicates heavy eager imports.
    hostdIdleRssMB: Object.freeze({ ideal: 90, floor: 350 }),
  }),
  D3: Object.freeze({
    // Visible interactive controls within viewport bounds (zero clipping target = 100%).
    zeroClipRatePct: Object.freeze({ floor: 85, ideal: 100 }),
    // Visible interactive controls passing elementFromPoint hit-test (zero occlusion target = 100%).
    zeroOcclusionRatePct: Object.freeze({ floor: 85, ideal: 100 }),
    // Penalty per viewport×theme cell with horizontal overflow (>1px).
    overflowPenaltyPerCell: 25,
    // Penalty per console.error / pageerror / failed HTTP asset during matrix audit.
    runtimeErrorPenaltyEach: 20,
  }),
  D4: Object.freeze({
    // Penalty per raw native OS form control / window.confirm violation (ui-component-rules.md).
    nativeControlPenaltyEach: 15,
    // Penalty per forbidden Emoji found in user-facing UI source (no-emoji visual policy).
    emojiPenaltyEach: 4,
    // Penalty per forbidden external-project or retired-copy finding (brand purity).
    brandPenaltyEach: 25,
    // Penalty per CSS @keyframes animating non-composited background-position.
    gpuKeyframePenaltyEach: 15,
    // Completeness of required Light + Dark root CSS design tokens.
    themeTokenCompletenessPct: Object.freeze({ floor: 60, ideal: 100 }),
  }),
  D5: Object.freeze({
    // Percentage of production source files strictly <= 800 lines (file-size-ratchet policy).
    underLimitFileRatePct: Object.freeze({ floor: 70, ideal: 100 }),
    // Total excess lines beyond the 800-line cap across legacy monolith files (0 ideal, 400k floor preserves gradient as monoliths shrink).
    totalExcessLines: Object.freeze({ ideal: 0, floor: 400_000 }),
    // Penalty per active file-size-ratchet violation (strictly forbidden in PRs).
    ratchetViolationPenaltyEach: 25,
    // Percentage of mobile lib lines duplicated in desktop lib (motivates shared client-core extraction).
    crossPlatformDupRatePct: Object.freeze({ ideal: 5, floor: 60 }),
  }),
  D6: Object.freeze({
    // Penalty per sensitive-leak finding in tracked repository files.
    leakPenaltyEach: 30,
    // Fast domain contract battery runtime budget (<=15s ideal for tight local feedback loops).
    suiteDurationMs: Object.freeze({ ideal: 15_000, floor: 90_000 }),
  }),
});

/**
 * Grade boundaries applied to the normalized 0–100 composite score.
 */
export const GRADE_BANDS = Object.freeze([
  { min: 92, grade: "S", label: "极致标杆" },
  { min: 84, grade: "A", label: "优秀稳健" },
  { min: 74, grade: "B", label: "良好可用" },
  { min: 62, grade: "C", label: "存在短板" },
  { min: 0, grade: "D", label: "急需治理" },
]);

/**
 * Clamps a numeric value to [min, max].
 */
export function clamp(value, min = 0, max = 100) {
  if (typeof value !== "number" || !Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

/**
 * Rounds to two decimal places for stable serialization and reporting.
 */
export function round2(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.round(value * 100) / 100;
}

/**
 * Scores a "lower is better" metric linearly between ideal (100) and floor (0).
 * Returns null if the measured input is missing or non-finite.
 */
export function scoreLowerBetter(measured, ideal, floor) {
  if (typeof measured !== "number" || !Number.isFinite(measured)) return null;
  if (!(floor > ideal)) return measured <= ideal ? 100 : 0;
  if (measured <= ideal) return 100;
  if (measured >= floor) return 0;
  return round2(((floor - measured) / (floor - ideal)) * 100);
}

/**
 * Scores a "higher is better" metric linearly between floor (0) and ideal (100).
 * Returns null if the measured input is missing or non-finite.
 */
export function scoreHigherBetter(measured, floor, ideal) {
  if (typeof measured !== "number" || !Number.isFinite(measured)) return null;
  if (!(ideal > floor)) return measured >= ideal ? 100 : 0;
  if (measured >= ideal) return 100;
  if (measured <= floor) return 0;
  return round2(((measured - floor) / (ideal - floor)) * 100);
}

/**
 * Scores a zero-tolerance count (violations = 0 -> 100, deducting penaltyPerItem each).
 */
export function scoreZeroViolation(violations, penaltyPerItem, maxPenalty = 100) {
  if (typeof violations !== "number" || !Number.isFinite(violations) || violations < 0) return null;
  const penalty = Math.min(maxPenalty, violations * penaltyPerItem);
  return round2(clamp(100 - penalty, 0, 100));
}

/**
 * Computes a dimension's score from its weighted sub-metrics.
 * Sub-metrics with null/non-finite `score` are excluded and remaining weights
 * are renormalized cleanly so missing probes never fabricate fake points.
 */
export function aggregateSubMetrics(subMetrics) {
  const valid = subMetrics.filter(
    (item) => typeof item.score === "number" && Number.isFinite(item.score) && item.weight > 0,
  );
  if (valid.length === 0) {
    return { score: null, measuredSubWeight: 0, totalSubWeight: subMetrics.reduce((s, m) => s + (m.weight || 0), 0) };
  }
  const totalSubWeight = subMetrics.reduce((sum, item) => sum + (item.weight || 0), 0);
  const measuredSubWeight = valid.reduce((sum, item) => sum + item.weight, 0);
  const weightedSum = valid.reduce((sum, item) => sum + item.score * item.weight, 0);
  return {
    score: round2(weightedSum / measuredSubWeight),
    measuredSubWeight,
    totalSubWeight,
  };
}

/**
 * Maps a 0–100 score to a grade descriptor.
 */
export function resolveGrade(score) {
  if (typeof score !== "number" || !Number.isFinite(score)) {
    return { grade: "N/A", label: "未评测" };
  }
  for (const band of GRADE_BANDS) {
    if (score >= band.min) return { grade: band.grade, label: band.label };
  }
  return { grade: "D", label: "急需治理" };
}

/**
 * Computes the normalized composite score across all 7 dimensions.
 * Dimensions with `status !== "measured"` or non-finite `score` are excluded
 * from the denominator; effective weights of measured dimensions are scaled
 * proportionally to sum to 100%.
 */
export function computeWeightedComposite(dimensions) {
  const totalWeight = dimensions.reduce((sum, dim) => sum + dim.weight, 0);
  const measured = dimensions.filter(
    (dim) => dim.status === "measured" && typeof dim.score === "number" && Number.isFinite(dim.score),
  );
  const measuredWeight = measured.reduce((sum, dim) => sum + dim.weight, 0);
  const skippedIds = dimensions.filter((dim) => dim.status !== "measured").map((dim) => dim.id);

  if (measuredWeight <= 0) {
    return {
      score: null,
      grade: "N/A",
      gradeLabel: "未评测",
      measuredWeight: 0,
      totalWeight,
      coveragePct: 0,
      normalized: false,
      skippedIds,
      effectiveWeights: Object.fromEntries(dimensions.map((d) => [d.id, 0])),
    };
  }

  const weightedSum = measured.reduce((sum, dim) => sum + dim.score * dim.weight, 0);
  const score = round2(weightedSum / measuredWeight);
  const { grade, label: gradeLabel } = resolveGrade(score);
  const effectiveWeights = {};
  for (const dim of dimensions) {
    const isMeasured = dim.status === "measured" && typeof dim.score === "number" && Number.isFinite(dim.score);
    effectiveWeights[dim.id] = isMeasured ? round2((dim.weight / measuredWeight) * 100) : 0;
  }

  return {
    score,
    grade,
    gradeLabel,
    measuredWeight,
    totalWeight,
    coveragePct: totalWeight > 0 ? round2((measuredWeight / totalWeight) * 100) : 0,
    normalized: measuredWeight < totalWeight,
    skippedIds,
    effectiveWeights,
  };
}

/**
 * Extracts Top N highest-impact score deductions across all measured dimensions
 * to guide the next release's engineering priorities.
 */
export function buildDeductionGuidance(dimensions, composite, topN = 5) {
  const items = [];
  for (const dim of dimensions) {
    if (dim.status !== "measured" || typeof dim.score !== "number") continue;
    const effDimWeight = composite?.effectiveWeights?.[dim.id] ?? dim.weight;
    const subMetrics = Array.isArray(dim.subMetrics) ? dim.subMetrics : [];
    const measuredSubWeight = subMetrics
      .filter((m) => typeof m.score === "number" && Number.isFinite(m.score) && m.weight > 0)
      .reduce((sum, m) => sum + m.weight, 0);

    if (subMetrics.length === 0 || measuredSubWeight <= 0) {
      const lost = round2(((100 - dim.score) / 100) * effDimWeight);
      if (lost > 0.01) {
        items.push({
          dimensionId: dim.id,
          dimensionTitle: dim.title,
          metricId: dim.key,
          label: dim.title,
          measuredDisplay: `${dim.score}/100`,
          targetDisplay: "100/100",
          subScore: dim.score,
          weightedPointsLost: lost,
          recommendation: dim.primaryDeduction || "优化该维度核心短板项",
        });
      }
      continue;
    }

    for (const sub of subMetrics) {
      if (typeof sub.score !== "number" || !Number.isFinite(sub.score) || sub.score >= 99.99) continue;
      const subShare = sub.weight / measuredSubWeight;
      const lost = round2(((100 - sub.score) / 100) * subShare * effDimWeight);
      if (lost <= 0.01) continue;
      items.push({
        dimensionId: dim.id,
        dimensionTitle: dim.title,
        metricId: sub.id,
        label: sub.label,
        measuredDisplay: sub.measuredDisplay,
        targetDisplay: sub.targetDisplay,
        subScore: sub.score,
        weightedPointsLost: lost,
        recommendation: sub.recommendation || `将 ${sub.label} 收敛至目标 ${sub.targetDisplay}`,
      });
    }
  }

  items.sort((a, b) => b.weightedPointsLost - a.weightedPointsLost || a.subScore - b.subScore);
  return items.slice(0, topN);
}

/**
 * Computes version-to-version deltas between current and previous scorecards.
 */
export function compareScorecards(current, previous) {
  if (!previous || typeof previous !== "object") return null;
  const prevCompositeScore = previous.composite?.score ?? null;
  const currCompositeScore = current.composite?.score ?? null;
  const compositeDelta =
    typeof currCompositeScore === "number" && typeof prevCompositeScore === "number"
      ? round2(currCompositeScore - prevCompositeScore)
      : null;

  const prevById = new Map((previous.dimensions ?? []).map((dim) => [dim.id, dim]));
  const dimensions = {};
  for (const dim of current.dimensions ?? []) {
    const prevDim = prevById.get(dim.id);
    const prevScore =
      prevDim && prevDim.status === "measured" && typeof prevDim.score === "number" ? prevDim.score : null;
    const currScore =
      dim.status === "measured" && typeof dim.score === "number" ? dim.score : null;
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
    dimensions[dim.id] = {
      previousScore: prevScore,
      currentScore: currScore,
      delta,
      direction,
    };
  }

  return {
    previousVersion: previous.version ?? "unknown",
    previousCommit: previous.commit ?? "unknown",
    previousRecordedAt: previous.generatedAt ?? null,
    compositePrevious: prevCompositeScore,
    compositeCurrent: currCompositeScore,
    compositeDelta,
    dimensions,
  };
}
