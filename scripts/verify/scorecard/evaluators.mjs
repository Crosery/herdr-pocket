/**
 * Pure dimension evaluators mapping raw probe/audit outputs into structured
 * D1..D7 scorecard entries using the canonical rubric thresholds.
 */
import {
  DIMENSION_SPECS,
  LOW_DIMENSION_THRESHOLD,
  SCORECARD_SCHEMA_VERSION,
  SCORING_THRESHOLDS,
  aggregateSubMetrics,
  buildDeductionGuidance,
  buildLowDimensionRootCauses,
  computeHonestComposite,
  round2,
  scoreHigherBetter,
  scoreLowerBetter,
  scoreZeroViolation,
} from "./rubric.mjs";

const SPEC_BY_ID = Object.fromEntries(DIMENSION_SPECS.map((s) => [s.id, s]));

function findPrimaryDeduction(subMetrics, fallback = "无明显扣分项") {
  const ranked = subMetrics
    .filter((m) => typeof m.score === "number" && Number.isFinite(m.score) && m.score < 99.9)
    .sort((a, b) => (100 - b.score) * b.weight - (100 - a.score) * a.weight);
  if (ranked.length === 0) return fallback;
  const top = ranked[0];
  return `${top.label} (${top.measuredDisplay}, 目标 ${top.targetDisplay})`;
}

/**
 * D1: Performance & Chrome Trace (weight 20%).
 */
export function evaluateD1Performance({ chromePerf = null, hostdRuntime = null }) {
  const spec = SPEC_BY_ID.D1;
  const t = SCORING_THRESHOLDS.D1;
  const subMetrics = [];

  if (chromePerf) {
    subMetrics.push(
      {
        id: "desktop_load_ready_ms",
        label: "Desktop 首绘就绪耗时",
        weight: 20,
        measured: chromePerf.loadReadyMs,
        measuredDisplay: `${chromePerf.loadReadyMs}ms`,
        targetDisplay: `<= ${t.firstReadyMs.ideal}ms`,
        score: scoreLowerBetter(chromePerf.loadReadyMs, t.firstReadyMs.ideal, t.firstReadyMs.floor),
        recommendation: "裁剪首屏同步初始化逻辑并延迟非首屏模块加载，降低冷启就绪耗时",
      },
      {
        id: "desktop_switch_p95_ms",
        label: "视图切换交互 P95 延迟",
        weight: 20,
        measured: chromePerf.interactionP95Ms,
        measuredDisplay: chromePerf.interactionP95Ms != null ? `${chromePerf.interactionP95Ms}ms` : "N/A",
        targetDisplay: `<= ${t.interactionP95Ms.ideal}ms`,
        score: scoreLowerBetter(chromePerf.interactionP95Ms, t.interactionP95Ms.ideal, t.interactionP95Ms.floor),
        recommendation: "拆分巨型视图渲染树并用细粒度状态订阅消除跨页切屏重渲染",
      },
      {
        id: "trace_long_tasks",
        label: "Chrome Trace 长任务 (>50ms)",
        weight: 15,
        measured: chromePerf.traceSummary?.longTaskCount ?? null,
        measuredDisplay: `${chromePerf.traceSummary?.longTaskCount ?? "N/A"} 次`,
        targetDisplay: `${t.longTaskCount.ideal} 次`,
        score: scoreLowerBetter(chromePerf.traceSummary?.longTaskCount, t.longTaskCount.ideal, t.longTaskCount.floor),
        recommendation: "按 Chrome Trace Top 5 慢事件拆解长脚本评估与同步布局抖动",
      },
      {
        id: "trace_tbt_ms",
        label: "主线程总阻塞时间 (TBT)",
        weight: 15,
        measured: chromePerf.traceSummary?.tbtMs ?? null,
        measuredDisplay: `${chromePerf.traceSummary?.tbtMs ?? "N/A"}ms`,
        targetDisplay: `<= ${t.tbtMs.ideal}ms`,
        score: scoreLowerBetter(chromePerf.traceSummary?.tbtMs, t.tbtMs.ideal, t.tbtMs.floor),
        recommendation: "将重型解析/语法高亮迁移至空闲切片或懒加载块以降低 TBT",
      },
      {
        id: "desktop_fps",
        label: "主线程渲染帧率 (FPS)",
        weight: 10,
        measured: chromePerf.fps,
        measuredDisplay: `${chromePerf.fps} fps (掉帧 ${chromePerf.droppedFramePct}%)`,
        targetDisplay: `>= ${t.fps.ideal} fps`,
        score: scoreHigherBetter(chromePerf.fps, t.fps.floor, t.fps.ideal),
        recommendation: "保持动画纯合成层 (transform/opacity) 并避免高频同步测量布局",
      },
    );
  }

  if (hostdRuntime?.available) {
    subMetrics.push(
      {
        id: "hostd_idle_lag_p99_ms",
        label: "hostd 空载事件循环 P99 延迟",
        weight: 10,
        measured: hostdRuntime.idleLagP99Ms,
        measuredDisplay: `${hostdRuntime.idleLagP99Ms}ms`,
        targetDisplay: `<= ${t.hostdIdleLagP99Ms.ideal}ms`,
        score: scoreLowerBetter(hostdRuntime.idleLagP99Ms, t.hostdIdleLagP99Ms.ideal, t.hostdIdleLagP99Ms.floor),
        recommendation: "减少 hostd 空载定时扫描与同步文件 I/O，改为事件驱动唤醒",
      },
      {
        id: "hostd_load_lag_p99_ms",
        label: "hostd 合成负载事件循环 P99 延迟",
        weight: 10,
        measured: hostdRuntime.loadLagP99Ms,
        measuredDisplay: `${hostdRuntime.loadLagP99Ms}ms`,
        targetDisplay: `<= ${t.hostdLoadLagP99Ms.ideal}ms`,
        score: scoreLowerBetter(hostdRuntime.loadLagP99Ms, t.hostdLoadLagP99Ms.ideal, t.hostdLoadLagP99Ms.floor),
        recommendation: "批处理快照序列化与异步元数据富化，防止事件突发阻塞主循环",
      },
    );
  }

  const agg = aggregateSubMetrics(subMetrics);
  const measured = agg.score !== null;
  const keyMetrics = [];
  if (chromePerf) {
    keyMetrics.push(
      `首绘 ${chromePerf.loadReadyMs}ms`,
      `切页P95 ${chromePerf.interactionP95Ms ?? "N/A"}ms`,
      `LongTask ${chromePerf.traceSummary?.longTaskCount ?? 0} / TBT ${chromePerf.traceSummary?.tbtMs ?? 0}ms`,
      `${chromePerf.fps}fps`,
    );
  }
  if (hostdRuntime?.available) {
    keyMetrics.push(`hostd P99 ${hostdRuntime.idleLagP99Ms}/${hostdRuntime.loadLagP99Ms}ms`);
  }

  return {
    ...spec,
    status: measured ? "measured" : "skipped",
    score: agg.score,
    keyMetrics: keyMetrics.join(" · ") || "无可用性能探针",
    primaryDeduction: measured ? findPrimaryDeduction(subMetrics) : "缺少 Chromium 与 hostd 探针",
    subMetrics,
    raw: { chromePerf, hostdRuntime },
  };
}

/**
 * D2: Memory & Background Restraint (weight 20%).
 */
export function evaluateD2Memory({ chromeMemory = null, bundleAssets = null, hostdRuntime = null }) {
  const spec = SPEC_BY_ID.D2;
  const t = SCORING_THRESHOLDS.D2;
  const subMetrics = [];

  if (chromeMemory) {
    subMetrics.push(
      {
        id: "browser_heap_delta_mb",
        label: "多视图切回 GC 后 JS Heap 净增长",
        weight: 25,
        measured: chromeMemory.heapDeltaMB,
        measuredDisplay: `+${chromeMemory.heapDeltaMB} MB (基线 ${chromeMemory.before.jsHeapUsedMB} -> 归位 ${chromeMemory.after.jsHeapUsedMB} MB)`,
        targetDisplay: `<= ${t.heapDeltaMB.ideal} MB`,
        score: scoreLowerBetter(chromeMemory.heapDeltaMB, t.heapDeltaMB.ideal, t.heapDeltaMB.floor),
        recommendation: "切走后台页面时卸载重型缓存与离屏 canvas/WebGL，按需保留轻量快照",
      },
      {
        id: "browser_dom_nodes_delta",
        label: "多视图切回后 DOM 节点净增长",
        weight: 15,
        measured: chromeMemory.nodesDelta,
        measuredDisplay: `+${chromeMemory.nodesDelta} 节点 (基线 ${chromeMemory.before.domNodes} -> 归位 ${chromeMemory.after.domNodes})`,
        targetDisplay: `<= ${t.nodesDelta.ideal} 节点`,
        score: scoreLowerBetter(chromeMemory.nodesDelta, t.nodesDelta.ideal, t.nodesDelta.floor),
        recommendation: "为隐藏面板建立 Active/Warm/Hibernated 生命周期，避免 display:none 长期堆积 DOM",
      },
      {
        id: "browser_listeners_delta",
        label: "多视图切回后事件监听器净增长",
        weight: 15,
        measured: chromeMemory.listenersDelta,
        measuredDisplay: `+${chromeMemory.listenersDelta} 个 (基线 ${chromeMemory.before.jsEventListeners} -> 归位 ${chromeMemory.after.jsEventListeners})`,
        targetDisplay: `<= ${t.listenersDelta.ideal} 个`,
        score: scoreLowerBetter(chromeMemory.listenersDelta, t.listenersDelta.ideal, t.listenersDelta.floor),
        recommendation: "审计离开页面时的 window/document listener 与订阅清理，杜绝游离监听器泄漏",
      },
    );
  }

  if (bundleAssets?.available) {
    subMetrics.push(
      {
        id: "bundle_initial_gzip_kb",
        label: "前端首屏 JS+CSS gzip 体积",
        weight: 20,
        measured: bundleAssets.initialTotalGzipKB,
        measuredDisplay: `${bundleAssets.initialTotalGzipKB} KB (JS ${bundleAssets.initialJsGzipKB} + CSS ${bundleAssets.initialCssGzipKB})`,
        targetDisplay: `<= ${t.initialTotalGzipKB.ideal} KB`,
        score: scoreLowerBetter(bundleAssets.initialTotalGzipKB, t.initialTotalGzipKB.ideal, t.initialTotalGzipKB.floor),
        recommendation: "将非首屏重型组件（编辑器/图表/设置/扩展面板）改为 React.lazy 按需拆包",
      },
      {
        id: "bundle_lazy_ratio_pct",
        label: "前端 JS 懒加载拆包占比",
        weight: 10,
        measured: bundleAssets.lazyChunkRatioPct,
        measuredDisplay: `${bundleAssets.lazyChunkRatioPct}% (${bundleAssets.lazyJsChunks}/${bundleAssets.totalJsChunks} chunks)`,
        targetDisplay: `>= ${t.lazyChunkRatioPct.ideal}%`,
        score: scoreHigherBetter(bundleAssets.lazyChunkRatioPct, t.lazyChunkRatioPct.floor, t.lazyChunkRatioPct.ideal),
        recommendation: "提高路由与面板级 dynamic import 占比，降低首屏代码解析与常驻内存",
      },
    );
  }

  if (hostdRuntime?.available) {
    subMetrics.push({
      id: "hostd_idle_rss_mb",
      label: "hostd 空载常驻 RSS",
      weight: 15,
      measured: hostdRuntime.rssMB,
      measuredDisplay: `${hostdRuntime.rssMB} MB (Heap ${hostdRuntime.heapUsedMB} MB)`,
      targetDisplay: `<= ${t.hostdIdleRssMB.ideal} MB`,
      score: scoreLowerBetter(hostdRuntime.rssMB, t.hostdIdleRssMB.ideal, t.hostdIdleRssMB.floor),
      recommendation: "将浏览器引擎/录屏/重型驱动改为按需动态 import，降低常驻守护进程 RSS",
    });
  }

  const agg = aggregateSubMetrics(subMetrics);
  const measured = agg.score !== null;
  const keyMetrics = [];
  if (chromeMemory) {
    keyMetrics.push(
      `Heap Δ+${chromeMemory.heapDeltaMB}MB`,
      `DOM Δ+${chromeMemory.nodesDelta}`,
      `Listeners Δ+${chromeMemory.listenersDelta}`,
    );
  }
  if (bundleAssets?.available) {
    keyMetrics.push(`首屏 ${bundleAssets.initialTotalGzipKB}KB gz (懒加载 ${bundleAssets.lazyChunkRatioPct}%)`);
  }
  if (hostdRuntime?.available) {
    keyMetrics.push(`hostd RSS ${hostdRuntime.rssMB}MB`);
  }

  return {
    ...spec,
    status: measured ? "measured" : "skipped",
    score: agg.score,
    keyMetrics: keyMetrics.join(" · ") || "无可用内存探针",
    primaryDeduction: measured ? findPrimaryDeduction(subMetrics) : "缺少内存与资源探针",
    subMetrics,
    raw: { chromeMemory, bundleAssets, hostdRuntime },
  };
}

/**
 * D3: UX Interaction & Zero Occlusion (weight 15%).
 */
export function evaluateD3UxMatrix(uxMatrix = null) {
  const spec = SPEC_BY_ID.D3;
  const t = SCORING_THRESHOLDS.D3;
  if (!uxMatrix) {
    return {
      ...spec,
      status: "skipped",
      score: null,
      keyMetrics: "未运行 Chromium 视口矩阵",
      primaryDeduction: "已跳过浏览器探测",
      subMetrics: [],
      raw: null,
    };
  }

  const subMetrics = [
    {
      id: "ux_zero_clip_rate",
      label: "可见控件零裁剪率",
      weight: 35,
      measured: uxMatrix.zeroClipRatePct,
      measuredDisplay: `${uxMatrix.zeroClipRatePct}% (${uxMatrix.clippedCount}/${uxMatrix.totalControls} 裁剪)`,
      targetDisplay: "100%",
      score: scoreHigherBetter(uxMatrix.zeroClipRatePct, t.zeroClipRatePct.floor, t.zeroClipRatePct.ideal),
      recommendation: "排查宽/窄视口裁剪控件，补充 min-width:0 与安全区收口约束",
    },
    {
      id: "ux_zero_occlusion_rate",
      label: "控件中心点零遮挡率 (elementFromPoint)",
      weight: 35,
      measured: uxMatrix.zeroOcclusionRatePct,
      measuredDisplay: `${uxMatrix.zeroOcclusionRatePct}% (${uxMatrix.occludedCount}/${uxMatrix.totalControls} 遮挡)`,
      targetDisplay: "100%",
      score: scoreHigherBetter(uxMatrix.zeroOcclusionRatePct, t.zeroOcclusionRatePct.floor, t.zeroOcclusionRatePct.ideal),
      recommendation: "修正浮层/卡片/透明遮罩的 z-index 与 pointer-events，确保可点控件不被覆盖",
    },
    {
      id: "ux_horizontal_overflow",
      label: "宽窄双主题零水平滚动溢流",
      weight: 15,
      measured: uxMatrix.overflowCellFails,
      measuredDisplay: `${uxMatrix.overflowCellFails}/${uxMatrix.cells.length} 视口溢流`,
      targetDisplay: "0 溢流",
      score: scoreZeroViolation(uxMatrix.overflowCellFails, t.overflowPenaltyPerCell),
      recommendation: "消除窄屏 (960x720) 固定宽度溢出，确保根容器零横向滚动条",
    },
    {
      id: "ux_runtime_errors",
      label: "零 Console / PageError 运行时报错",
      weight: 15,
      measured: uxMatrix.runtimeErrorCount,
      measuredDisplay: `${uxMatrix.runtimeErrorCount} 条报错`,
      targetDisplay: "0 报错",
      score: scoreZeroViolation(uxMatrix.runtimeErrorCount, t.runtimeErrorPenaltyEach),
      recommendation: "清零明暗双主题与宽窄屏交互链路中的控制台异常与未捕获错误",
    },
  ];

  const agg = aggregateSubMetrics(subMetrics);
  return {
    ...spec,
    status: "measured",
    score: agg.score,
    keyMetrics: `零裁剪 ${uxMatrix.zeroClipRatePct}% · 零遮挡 ${uxMatrix.zeroOcclusionRatePct}% · 溢流 ${uxMatrix.overflowCellFails}/${uxMatrix.cells.length} · 报错 ${uxMatrix.runtimeErrorCount}`,
    primaryDeduction: findPrimaryDeduction(subMetrics),
    subMetrics,
    raw: uxMatrix,
  };
}

/**
 * D4: Design Spec & Brand Purity (weight 15%).
 */
export function evaluateD4DesignAndBrand(designAudit) {
  const spec = SPEC_BY_ID.D4;
  const t = SCORING_THRESHOLDS.D4;

  const subMetrics = [
    {
      id: "design_native_controls",
      label: "Pocket 原语合规 (零原生 select/checkbox/confirm)",
      weight: 25,
      measured: designAudit.nativeControlViolationCount,
      measuredDisplay: `${designAudit.nativeControlViolationCount} 处违规`,
      targetDisplay: "0 违规",
      score: scoreZeroViolation(designAudit.nativeControlViolationCount, t.nativeControlPenaltyEach),
      recommendation: "替换原生表单控件与系统弹窗为 PocketSelect/PocketCheckbox/PocketModal",
    },
    {
      id: "design_zero_emoji",
      label: "UI 文案零 Emoji 规范",
      weight: 20,
      measured: designAudit.emojiViolationCount,
      measuredDisplay: `${designAudit.emojiViolationCount} 处 Emoji`,
      targetDisplay: "0 处",
      score: scoreZeroViolation(designAudit.emojiViolationCount, t.emojiPenaltyEach),
      recommendation: "清除界面源码中的 Emoji 字符，统一使用 lucide-react / 矢量图标",
    },
    {
      id: "design_brand_purity",
      label: "品牌纯净守卫 (零外部产品/退场词)",
      weight: 25,
      measured: designAudit.brandViolationCount,
      measuredDisplay: `${designAudit.brandViolationCount} 处违规`,
      targetDisplay: "0 违规",
      score: scoreZeroViolation(designAudit.brandViolationCount, t.brandPenaltyEach),
      recommendation: "修复 brand-hygiene-watchdog 报出的所有外部词或退场文案",
    },
    {
      id: "design_gpu_keyframes",
      label: "零 GPU 违规 background-position 动画",
      weight: 15,
      measured: designAudit.gpuBackgroundPosKeyframes,
      measuredDisplay: `${designAudit.gpuBackgroundPosKeyframes} 个关键帧`,
      targetDisplay: "0 个",
      score: scoreZeroViolation(designAudit.gpuBackgroundPosKeyframes, t.gpuKeyframePenaltyEach),
      recommendation: "将 @keyframes 中的 background-position 扫光动画改为合成层 transform/opacity 伪元素",
    },
    {
      id: "design_theme_tokens",
      label: "明暗双主题 CSS 令牌完整度",
      weight: 15,
      measured: designAudit.themeTokenCompletenessPct,
      measuredDisplay: `${designAudit.themeTokenCompletenessPct}% (${designAudit.tokenSource})`,
      targetDisplay: "100%",
      score: scoreHigherBetter(
        designAudit.themeTokenCompletenessPct,
        t.themeTokenCompletenessPct.floor,
        t.themeTokenCompletenessPct.ideal,
      ),
      recommendation: "补齐 Light/Dark 双主题缺失的根设计令牌并确保表面极性区分清晰",
    },
  ];

  const agg = aggregateSubMetrics(subMetrics);
  return {
    ...spec,
    status: "measured",
    score: agg.score,
    keyMetrics: `原生控件违规 ${designAudit.nativeControlViolationCount} · Emoji ${designAudit.emojiViolationCount} · 品牌违规 ${designAudit.brandViolationCount} · GPU违规动画 ${designAudit.gpuBackgroundPosKeyframes} · 主题令牌 ${designAudit.themeTokenCompletenessPct}%`,
    primaryDeduction: findPrimaryDeduction(subMetrics),
    subMetrics,
    raw: designAudit,
  };
}

/**
 * D5: Architecture & Modularity Health (weight 15%).
 */
export function evaluateD5Architecture(archAudit) {
  const spec = SPEC_BY_ID.D5;
  const t = SCORING_THRESHOLDS.D5;

  const subMetrics = [
    {
      id: "arch_under_limit_ratio",
      label: "生产源码 <=800 行达标率",
      weight: 25,
      measured: archAudit.underLimitFileRatePct,
      measuredDisplay: `${archAudit.underLimitFileRatePct}% (${archAudit.monolithCount}/${archAudit.totalProdFiles} 超800行)`,
      targetDisplay: "100%",
      score: scoreHigherBetter(archAudit.underLimitFileRatePct, t.underLimitFileRatePct.floor, t.underLimitFileRatePct.ideal),
      recommendation: "按领域切片拆解超 800 行巨石文件，并执行 file-size-ratchet --update-down 锁低上限",
    },
    {
      id: "arch_excess_lines",
      label: "超 800 行巨石累计超限行数",
      weight: 25,
      measured: archAudit.totalExcessLines,
      measuredDisplay: `${archAudit.totalExcessLines.toLocaleString("en-US")} 行 (${archAudit.monolithCount} 文件)`,
      targetDisplay: "0 行",
      score: scoreLowerBetter(archAudit.totalExcessLines, t.totalExcessLines.ideal, t.totalExcessLines.floor),
      recommendation: "优先拆分 Top 巨石模块（如 assistant/host/AgentsView/WorkbenchView/ShellWork）",
    },
    {
      id: "arch_ratchet_violations",
      label: "文件体积棘轮零新增越限",
      weight: 15,
      measured: archAudit.ratchetViolationCount,
      measuredDisplay: `${archAudit.ratchetViolationCount} 处越限`,
      targetDisplay: "0 越限",
      score: scoreZeroViolation(archAudit.ratchetViolationCount, t.ratchetViolationPenaltyEach),
      recommendation: "严禁扩张历史巨石上限或新增 >800 行生产源码文件",
    },
    {
      id: "arch_cross_platform_dup",
      label: "Desktop vs Mobile 核心库重复度",
      weight: 20,
      measured: archAudit.duplication.duplicationRatePct,
      measuredDisplay: `${archAudit.duplication.duplicationRatePct}% (${archAudit.duplication.overlappingFileCount} 同名文件 / ${archAudit.duplication.mobileDuplicatedLines} 重复行)`,
      targetDisplay: `<= ${t.crossPlatformDupRatePct.ideal}%`,
      score: scoreLowerBetter(
        archAudit.duplication.duplicationRatePct,
        t.crossPlatformDupRatePct.ideal,
        t.crossPlatformDupRatePct.floor,
      ),
      recommendation: "将 Desktop/Mobile 重复的 relay/direct/chatFold/assistant 核心逻辑抽入共享包",
    },
    {
      id: "arch_hygiene_pass_rate",
      label: "仓库卫生门禁 (hygiene) 通过率",
      weight: 15,
      measured: archAudit.hygienePassRatePct,
      measuredDisplay: `${archAudit.hygienePassed}/${archAudit.hygieneTotal} (${archAudit.hygienePassRatePct}%)`,
      targetDisplay: "100%",
      score: archAudit.hygienePassRatePct,
      recommendation: "保持泄漏扫描、品牌守卫、反造假测试、Prompt 预算与棘轮门禁 100% 通过",
    },
  ];

  const agg = aggregateSubMetrics(subMetrics);
  return {
    ...spec,
    status: "measured",
    score: agg.score,
    keyMetrics: `巨石 ${archAudit.monolithCount} 个 (超限 ${archAudit.totalExcessLines} 行) · 跨端重复 ${archAudit.duplication.duplicationRatePct}% · hygiene ${archAudit.hygienePassed}/${archAudit.hygieneTotal}`,
    primaryDeduction: findPrimaryDeduction(subMetrics),
    subMetrics,
    raw: archAudit,
  };
}

/**
 * D6: Domain Reliability & Security Boundaries (weight 10%).
 */
export function evaluateD6DomainReliability(domainAudit) {
  const spec = SPEC_BY_ID.D6;
  const t = SCORING_THRESHOLDS.D6;

  const subMetrics = [
    {
      id: "domain_contract_pass_rate",
      label: "核心领域契约与沙箱套件通过率",
      weight: 70,
      measured: domainAudit.contractPassRatePct,
      measuredDisplay: `${domainAudit.passedSuites}/${domainAudit.totalSuites} 套件 (${domainAudit.passedCases}/${domainAudit.totalCases} 用例)`,
      targetDisplay: "100%",
      score: domainAudit.contractPassRatePct,
      recommendation: "修复失败的协议安全/沙箱/双平面契约回归测试，确保核心红线零破口",
    },
    {
      id: "domain_leak_findings",
      label: "敏感凭据/私网路径零泄漏门禁",
      weight: 20,
      measured: domainAudit.leakFindingCount,
      measuredDisplay: `${domainAudit.leakFindingCount} 处泄漏`,
      targetDisplay: "0 处",
      score: scoreZeroViolation(domainAudit.leakFindingCount, t.leakPenaltyEach),
      recommendation: "清理任何私网 IP、本机路径或凭据字面量，统一使用占位符与环境变量",
    },
    {
      id: "domain_suite_speed_ms",
      label: "核心契约快检总耗时",
      weight: 10,
      measured: domainAudit.totalDurationMs,
      measuredDisplay: `${domainAudit.totalDurationMs}ms`,
      targetDisplay: `<= ${t.suiteDurationMs.ideal}ms`,
      score: scoreLowerBetter(domainAudit.totalDurationMs, t.suiteDurationMs.ideal, t.suiteDurationMs.floor),
      recommendation: "保持领域快检低并发确定性执行，缩短本地回归反馈环",
    },
  ];

  const agg = aggregateSubMetrics(subMetrics);
  return {
    ...spec,
    status: "measured",
    score: agg.score,
    keyMetrics: `契约 ${domainAudit.passedSuites}/${domainAudit.totalSuites} (${domainAudit.passedCases} 用例) · 泄漏 ${domainAudit.leakFindingCount} · 耗时 ${domainAudit.totalDurationMs}ms`,
    primaryDeduction: findPrimaryDeduction(subMetrics),
    subMetrics,
    raw: domainAudit,
  };
}

/**
 * D7: AI Capability & Human-Likeness (weight 5%).
 * Strictly returns `status: "skipped"` with `score: null` when unmeasured
 * (counted strictly as 0 points in `computeHonestComposite` with Grade capped at C).
 */
export function evaluateD7AiBenchmark(aiAudit) {
  const spec = SPEC_BY_ID.D7;
  if (!aiAudit || aiAudit.status !== "measured") {
    return {
      ...spec,
      status: "skipped",
      score: null,
      keyMetrics: "未实测（按 0 分计入总分，封顶 Grade C，绝不归一化虚高）",
      primaryDeduction: aiAudit?.reason || "未执行 D7 真实 AI 基准",
      subMetrics: [],
      raw: aiAudit ?? { status: "skipped" },
    };
  }

  const subMetrics = [
    {
      id: "ai_bench_pass_rate",
      label: "真实场景 AI 能力与拟人度基准通过率",
      weight: 100,
      measured: aiAudit.passRatePct,
      measuredDisplay: `${aiAudit.passed}/${aiAudit.total} 套件 (${aiAudit.passRatePct}%, ${aiAudit.source})`,
      targetDisplay: "100%",
      score: round2(aiAudit.passRatePct),
      recommendation: "排查失败的 AI 基准场景，修复长链路执行、任务闭环或拟人度回归",
    },
  ];

  return {
    ...spec,
    status: "measured",
    score: round2(aiAudit.passRatePct),
    keyMetrics: `${aiAudit.passed}/${aiAudit.total} 套件通过 (${aiAudit.passRatePct}%, ${aiAudit.source})`,
    primaryDeduction: findPrimaryDeduction(subMetrics),
    subMetrics,
    raw: aiAudit,
  };
}

/**
 * Assembles the complete scorecard payload from the 7 evaluated dimensions using
 * strict zero-inflation composite scoring and low-dimension root-cause attribution.
 */
export function assembleScorecard({ version, commit, branch, generatedAt, durationMs, dimensions, traceSummary = null, tracePath = null }) {
  const composite = computeHonestComposite(dimensions);
  const topDeductions = buildDeductionGuidance(dimensions, composite, 5);
  const lowDimensionAnalysis = buildLowDimensionRootCauses(dimensions, composite, LOW_DIMENSION_THRESHOLD);
  return {
    schemaVersion: SCORECARD_SCHEMA_VERSION,
    version,
    commit,
    branch,
    generatedAt: generatedAt ?? new Date().toISOString(),
    durationMs: Math.round(durationMs ?? 0),
    composite,
    dimensions,
    trace: {
      artifactPath: tracePath,
      summary: traceSummary,
    },
    topDeductions,
    lowDimensionAnalysis,
  };
}
