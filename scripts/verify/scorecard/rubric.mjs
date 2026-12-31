/**
 * Fixed 7-dimension Atmamis Product Scorecard rubric, scoring formulas,
 * 100% honest zero-inflation composite scoring (with incomplete Grade capping),
 * low-dimension root-cause attribution, and version diffing.
 *
 * Every weight and threshold is defined as a semantically named constant with
 * explicit project rationale. Missing/skipped dimensions NEVER inflate the total
 * via denominator renormalization: in `computeHonestComposite`, any unmeasured
 * dimension contributes 0 points toward the fixed 100-point total and caps the
 * grade at C so incomplete runs can never earn Grade S/A/B.
 */

export const SCORECARD_SCHEMA_VERSION = 1;

/** Maximum allowed grade when any of the 7 dimensions is unmeasured/skipped. */
export const INCOMPLETE_MAX_GRADE = "C";

/** Dimensions below this score are expanded in the low-dimension root-cause inventory. */
export const LOW_DIMENSION_THRESHOLD = 85;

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
    description: "真实本地确定性 AI 能力与 Anti-Slop 拟人度基准（全量 7/7 实测；未测维度严格按 0 分计并封顶 Grade C）",
  },
]);

/**
 * Semantic scoring budgets and penalty coefficients.
 */
export const SCORING_THRESHOLDS = Object.freeze({
  D1: Object.freeze({
    firstReadyMs: Object.freeze({ ideal: 1200, floor: 5000 }),
    interactionP95Ms: Object.freeze({ ideal: 120, floor: 900 }),
    longTaskCount: Object.freeze({ ideal: 0, floor: 15 }),
    tbtMs: Object.freeze({ ideal: 150, floor: 1500 }),
    fps: Object.freeze({ floor: 20, ideal: 55 }),
    hostdIdleLagP99Ms: Object.freeze({ ideal: 15, floor: 120 }),
    hostdLoadLagP99Ms: Object.freeze({ ideal: 30, floor: 200 }),
  }),
  D2: Object.freeze({
    heapDeltaMB: Object.freeze({ ideal: 8, floor: 80 }),
    nodesDelta: Object.freeze({ ideal: 200, floor: 4000 }),
    listenersDelta: Object.freeze({ ideal: 40, floor: 800 }),
    initialTotalGzipKB: Object.freeze({ ideal: 350, floor: 3500 }),
    lazyChunkRatioPct: Object.freeze({ floor: 0, ideal: 45 }),
    hostdIdleRssMB: Object.freeze({ ideal: 90, floor: 350 }),
  }),
  D3: Object.freeze({
    zeroClipRatePct: Object.freeze({ floor: 85, ideal: 100 }),
    zeroOcclusionRatePct: Object.freeze({ floor: 85, ideal: 100 }),
    overflowPenaltyPerCell: 25,
    runtimeErrorPenaltyEach: 20,
  }),
  D4: Object.freeze({
    nativeControlPenaltyEach: 15,
    emojiPenaltyEach: 4,
    brandPenaltyEach: 25,
    gpuKeyframePenaltyEach: 15,
    themeTokenCompletenessPct: Object.freeze({ floor: 60, ideal: 100 }),
  }),
  D5: Object.freeze({
    underLimitFileRatePct: Object.freeze({ floor: 70, ideal: 100 }),
    totalExcessLines: Object.freeze({ ideal: 0, floor: 400_000 }),
    ratchetViolationPenaltyEach: 25,
    crossPlatformDupRatePct: Object.freeze({ ideal: 5, floor: 60 }),
  }),
  D6: Object.freeze({
    leakPenaltyEach: 30,
    suiteDurationMs: Object.freeze({ ideal: 15_000, floor: 90_000 }),
  }),
});

/**
 * Grade boundaries applied to the 0-100 composite score.
 */
export const GRADE_BANDS = Object.freeze([
  { min: 92, grade: "S", label: "极致标杆" },
  { min: 84, grade: "A", label: "优秀稳健" },
  { min: 74, grade: "B", label: "良好可用" },
  { min: 62, grade: "C", label: "存在短板" },
  { min: 0, grade: "D", label: "急需治理" },
]);

const GRADE_RANK = Object.freeze({ S: 4, A: 3, B: 2, C: 1, D: 0 });

export function clamp(value, min = 0, max = 100) {
  if (typeof value !== "number" || !Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

export function round2(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.round(value * 100) / 100;
}

export function scoreLowerBetter(measured, ideal, floor) {
  if (typeof measured !== "number" || !Number.isFinite(measured)) return null;
  if (!(floor > ideal)) return measured <= ideal ? 100 : 0;
  if (measured <= ideal) return 100;
  if (measured >= floor) return 0;
  return round2(((floor - measured) / (floor - ideal)) * 100);
}

export function scoreHigherBetter(measured, floor, ideal) {
  if (typeof measured !== "number" || !Number.isFinite(measured)) return null;
  if (!(ideal > floor)) return measured >= ideal ? 100 : 0;
  if (measured >= ideal) return 100;
  if (measured <= floor) return 0;
  return round2(((measured - floor) / (ideal - floor)) * 100);
}

export function scoreZeroViolation(violations, penaltyPerItem, maxPenalty = 100) {
  if (typeof violations !== "number" || !Number.isFinite(violations) || violations < 0) return null;
  const penalty = Math.min(maxPenalty, violations * penaltyPerItem);
  return round2(clamp(100 - penalty, 0, 100));
}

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
 * 100% honest zero-inflation composite scorer used by `assembleScorecard` and
 * `product-scorecard.mjs`:
 *   - Fixed denominator = totalWeight (100). NEVER renormalizes missing dimensions.
 *   - Any unmeasured/skipped dimension contributes strictly 0 points.
 *   - When any dimension is unmeasured (`skippedIds.length > 0`), Grade is capped at
 *     `INCOMPLETE_MAX_GRADE` ("C") so incomplete runs can never reach Grade S/A/B.
 */
export function computeHonestComposite(dimensions) {
  const totalWeight = dimensions.reduce((sum, dim) => sum + dim.weight, 0);
  const measured = dimensions.filter(
    (dim) => dim.status === "measured" && typeof dim.score === "number" && Number.isFinite(dim.score),
  );
  const measuredWeight = measured.reduce((sum, dim) => sum + dim.weight, 0);
  const skippedIds = dimensions
    .filter((dim) => !(dim.status === "measured" && typeof dim.score === "number" && Number.isFinite(dim.score)))
    .map((dim) => dim.id);

  const effectiveWeights = Object.fromEntries(dimensions.map((d) => [d.id, d.weight]));

  if (measuredWeight <= 0 || totalWeight <= 0) {
    return {
      score: 0,
      grade: "D",
      uncappedGrade: "D",
      gradeCapped: skippedIds.length > 0,
      gradeLabel: "未完成有效评测",
      measuredWeight: 0,
      totalWeight,
      coveragePct: 0,
      normalized: false,
      incomplete: true,
      unmeasuredPenaltyPoints: totalWeight,
      skippedIds,
      effectiveWeights,
    };
  }

  // Unmeasured dimensions strictly contribute 0 to the numerator while remaining in the 100-point denominator.
  const weightedSum = measured.reduce((sum, dim) => sum + dim.score * dim.weight, 0);
  const score = round2(weightedSum / totalWeight);
  const raw = resolveGrade(score);
  const incomplete = skippedIds.length > 0;
  const shouldCap = incomplete && (GRADE_RANK[raw.grade] ?? 0) > GRADE_RANK[INCOMPLETE_MAX_GRADE];
  const finalGrade = shouldCap ? INCOMPLETE_MAX_GRADE : raw.grade;
  const gradeLabel = incomplete
    ? shouldCap
      ? `评测不完整（未测维度按 0 分计，封顶 ${INCOMPLETE_MAX_GRADE}）`
      : `${raw.label}（未测维度按 0 分计）`
    : raw.label;

  return {
    score,
    grade: finalGrade,
    uncappedGrade: raw.grade,
    gradeCapped: shouldCap,
    gradeLabel,
    measuredWeight,
    totalWeight,
    coveragePct: round2((measuredWeight / totalWeight) * 100),
    normalized: false,
    incomplete,
    unmeasuredPenaltyPoints: round2(totalWeight - measuredWeight),
    skippedIds,
    effectiveWeights,
  };
}

/**
 * Legacy normalized weighted composite retained strictly for backward-compatible unit exports.
 * Production `product-scorecard.mjs` & `assembleScorecard` always use `computeHonestComposite`.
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
 * Extracts Top N highest-impact score deductions across all dimensions (including
 * skipped dimensions counted at 0 points) to guide the next release's priorities.
 */
export function buildDeductionGuidance(dimensions, composite, topN = 5) {
  const items = [];
  for (const dim of dimensions) {
    const effDimWeight = composite?.effectiveWeights?.[dim.id] ?? dim.weight;
    if (dim.status !== "measured" || typeof dim.score !== "number") {
      if (effDimWeight > 0) {
        items.push({
          dimensionId: dim.id,
          dimensionTitle: dim.title,
          metricId: `${dim.key}_unmeasured`,
          label: `${dim.title}（未实测按 0 分计）`,
          measuredDisplay: "未实测 (0/100)",
          targetDisplay: "实测 >= 85/100",
          subScore: 0,
          weightedPointsLost: round2(effDimWeight),
          recommendation: dim.primaryDeduction || `补齐 ${dim.id} 真实评测并消除跳过项`,
        });
      }
      continue;
    }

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
 * Produces a complete root-cause & headroom inventory for every low-scoring or
 * unmeasured dimension (score < threshold or status !== "measured").
 */
export function buildLowDimensionRootCauses(dimensions, composite, threshold = LOW_DIMENSION_THRESHOLD) {
  const analysis = [];
  for (const dim of dimensions) {
    const isMeasured = dim.status === "measured" && typeof dim.score === "number" && Number.isFinite(dim.score);
    const effectiveScore = isMeasured ? dim.score : 0;
    if (isMeasured && effectiveScore >= threshold) continue;

    const weight = composite?.effectiveWeights?.[dim.id] ?? dim.weight;
    const weightedPointsLost = round2(((100 - effectiveScore) / 100) * weight);
    const headroomPoints = round2(100 - effectiveScore);
    const subMetrics = Array.isArray(dim.subMetrics) ? dim.subMetrics : [];
    const measuredSubWeight = subMetrics
      .filter((m) => typeof m.score === "number" && Number.isFinite(m.score) && m.weight > 0)
      .reduce((sum, m) => sum + m.weight, 0);

    const rootCauses = [];
    if (!isMeasured) {
      rootCauses.push({
        metricId: `${dim.key}_unmeasured`,
        label: "该维度未执行实测（按 0 分计）",
        measuredDisplay: "skipped (0/100)",
        targetDisplay: "100% 实测覆盖",
        subScore: 0,
        weightedPointsLost: round2(weight),
        recommendation: dim.primaryDeduction || `启用并执行 ${dim.id} 真实检测脚本`,
      });
    } else {
      for (const sub of subMetrics) {
        if (typeof sub.score !== "number" || !Number.isFinite(sub.score) || sub.score >= 95) continue;
        const share = measuredSubWeight > 0 ? sub.weight / measuredSubWeight : 0;
        rootCauses.push({
          metricId: sub.id,
          label: sub.label,
          measuredDisplay: sub.measuredDisplay,
          targetDisplay: sub.targetDisplay,
          subScore: sub.score,
          weightedPointsLost: round2(((100 - sub.score) / 100) * share * weight),
          recommendation: sub.recommendation || `将 ${sub.label} 优化至 ${sub.targetDisplay}`,
        });
      }
      rootCauses.sort((a, b) => b.weightedPointsLost - a.weightedPointsLost || a.subScore - b.subScore);
    }

    analysis.push({
      dimensionId: dim.id,
      dimensionTitle: dim.title,
      status: dim.status,
      score: isMeasured ? dim.score : 0,
      weight,
      weightedPointsLost,
      headroomPoints,
      rootCauses,
    });
  }

  analysis.sort((a, b) => b.weightedPointsLost - a.weightedPointsLost || a.score - b.score);
  return analysis;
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
