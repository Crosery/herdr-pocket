#!/usr/bin/env node
/**
 * Permanent Mandatory Task Completion & Lifecycle Benchmark (v0.3.41+).
 *
 * Evaluates 36 realistic + adversarial scenarios across all 6 task completion links:
 *   1. Agent completion wake (onStopped verdict=ok: assigned, ---task-done, T-code, [Y-code], semantic)
 *   2. One-off vs recurring scheduled calendar tasks (morning_briefing, rss_source_digest, recurrence guard)
 *   3. Foreground conversational single & multi-task strike-off (code, core-title, literal taskId)
 *   4. SideAssistant verified agent_notice ("· 成了") & HTTP 404 model_not_found deterministic fallback
 *   5. makeLlm 404 dead-model cooldown circuit breaker
 *   6. Adversarial false-positive traps (progress/failed/decide/paused verdicts, incomplete audits,
 *      negations, questions, conditionals, future reminders, cross-project collisions, duplicate titles)
 *
 * Hard Release Gates:
 *   - False Positives === 0 (Precision === 1.000)
 *   - Recall >= 0.950
 *   - F1 >= 0.975
 *   - P95 per-scenario latency <= 25ms
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { Sealer } from "../../apps/relay/src/assistant/configstore.ts";
import { LlmError, makeLlm } from "../../apps/relay/src/assistant/llm.ts";
import { SideAssistant } from "../../apps/relay/src/assistant/sideAssistant.ts";
import { parseWakeWithMemories } from "../../apps/relay/src/assistant/speech.ts";
import {
  evaluateOneOffCalendarTriggerCompletion,
  matchConversationalTaskCompletions,
  matchOpenTasksForAgentCompletion,
} from "../../apps/relay/src/assistant/taskCompletion.ts";
import { Store } from "../../apps/relay/src/store.ts";
import { isDirectRun, normalizeCliArgs, REPO_ROOT } from "./lib.mjs";

function mkTask(id, title, extra = {}) {
  return {
    id,
    title,
    dateKey: "2026-12-17",
    status: "todo",
    priority: "p1",
    source: "manual",
    createdAt: 1_766_000_000_000,
    updatedAt: 1_766_000_000_000,
    ...extra,
  };
}

const CATALOG = [
  mkTask("task-t01", "T01 首店开业与包体对齐", { goal: "[自助酒馆] 首店开业包体配置核对" }),
  mkTask("task-t11", "T11 灯控词表与T-Sing", { goal: "[智能吉他] 灯控词表校准" }),
  mkTask("task-t40", "T40 Herdr Pocket分支收口", { goal: "[AI工具链] Herdr Pocket v0.3.41 分支测试与发版" }),
  mkTask("taproom-20261218-y02", "[Y-02] 首页顶栏运营位间距收敛", { goal: "[自助酒馆] 顶栏卡片间距对齐" }),
  mkTask("taproom-20261218-y04", "[Y-04] 移除首页搜索栏上的语音按钮", { goal: "[自助酒馆] 删除搜索栏麦克风入口" }),
  mkTask("taproom-20261218-y06", "[Y-06] 结算页优惠券抽屉动画优化", { goal: "[自助酒馆] 抽屉进出场平滑" }),
  mkTask("task-assigned", "修复网关 WebSocket 慢消费背压", { assigneeAgentKey: "mac/hc:ws1", spaceKey: "herdr-pocket" }),
  mkTask("task-semantic-1", "清理构建缓存目录过期产物", { goal: "[AI工具链] 自动清理 dist 过期快照" }),
  mkTask("task-dup-a", "整理周度复盘摘要"),
  mkTask("task-dup-b", "整理周度复盘摘要"),
  mkTask("task-recur-daily", "每日早间待办与项目速览", { recurrence: { kind: "daily" } }),
  mkTask("task-oneoff-morning", "每日早间待办与项目速览", { dateKey: "2026-12-16", scheduledTime: "09:30", triggerAssistant: true }),
  mkTask("task-oneoff-rss", "订阅源与连接器动态巡检", { dateKey: "2026-12-16", scheduledTime: "14:00", triggerAssistant: true }),
  mkTask("task-oneoff-gate", "首店发布前真机红框门禁核查", { dateKey: "2026-12-18", scheduledTime: "11:00", triggerAssistant: true }),
];

export async function runTaskCompletionBenchmark() {
  const cases = [];
  const record = async (id, category, expectedIds, fn) => {
    const t0 = performance.now();
    const actualIds = [...new Set(await fn())].sort();
    const durationMs = Number((performance.now() - t0).toFixed(3));
    const exp = [...new Set(expectedIds)].sort();
    const tp = actualIds.filter((x) => exp.includes(x)).length;
    const fp = actualIds.filter((x) => !exp.includes(x)).length;
    const fnCount = exp.filter((x) => !actualIds.includes(x)).length;
    cases.push({
      id,
      category,
      expectedIds: exp,
      actualIds,
      tp,
      fp,
      fn: fnCount,
      pass: fp === 0 && fnCount === 0,
      durationMs,
    });
  };

  // Category 1: Agent Wake Completion (8 scenarios)
  await record("wake-01-assigned-agent", "agent_wake", ["task-assigned"], () =>
    matchOpenTasksForAgentCompletion(CATALOG, {
      verdict: "ok",
      agentKey: "mac/hc:ws1",
      askedText: "把慢消费队列修一下",
      wakeSummary: "WebSocket 慢消费背压已修复并通过单测。",
    }).map((m) => m.task.id),
  );
  await record("wake-02-explicit-task-done-block", "agent_wake", ["taproom-20261218-y02"], () => {
    const parsed = parseWakeWithMemories("成了\n顶栏运营位间距已收敛。\n---\n- 完成 CSS 对齐\n---task-done\ntaproom-20261218-y02");
    return matchOpenTasksForAgentCompletion(CATALOG, {
      verdict: parsed.verdict,
      agentKey: "mac/hc:tap",
      wakeSummary: parsed.say,
      explicitDoneTaskIds: parsed.taskDoneIds,
    }).map((m) => m.task.id);
  });
  await record("wake-03-tcode-t40", "agent_wake", ["task-t40"], () =>
    matchOpenTasksForAgentCompletion(CATALOG, {
      verdict: "ok",
      agentKey: "mac/hc:pocket",
      spaceName: "herdr-pocket",
      askedText: "把 T40 分支收口并跑全量验证",
      wakeSummary: "T40 分支测试与合入已完成。",
    }).map((m) => m.task.id),
  );
  await record("wake-04-bracket-y04", "agent_wake", ["taproom-20261218-y04"], () =>
    matchOpenTasksForAgentCompletion(CATALOG, {
      verdict: "ok",
      agentKey: "mac/hc:tap2",
      spaceName: "自助酒馆",
      askedText: "处理 [Y-04] 首页搜索栏语音按钮移除",
      wakeSummary: "首页搜索栏语音按钮已移除。",
    }).map((m) => m.task.id),
  );
  await record("wake-05-multi-code-turn", "agent_wake", ["taproom-20261218-y04", "taproom-20261218-y06"], () =>
    matchOpenTasksForAgentCompletion(CATALOG, {
      verdict: "ok",
      agentKey: "mac/hc:tap3",
      spaceName: "自助酒馆",
      askedText: "顺手把 Y-04 和 Y-06 一起改完提交",
      wakeSummary: "Y-04 与 Y-06 均已修改并通过构建。",
    }).map((m) => m.task.id),
  );
  await record("wake-06-semantic-core-title", "agent_wake", ["task-semantic-1"], () =>
    matchOpenTasksForAgentCompletion(CATALOG, {
      verdict: "ok",
      agentKey: "mac/hc:build",
      spaceName: "herdr-pocket",
      askedText: "帮我清理构建缓存目录过期产物",
      saidText: "已清理构建缓存目录过期产物并释放磁盘空间。",
      wakeSummary: "构建缓存目录过期产物已清理完毕。",
    }).map((m) => m.task.id),
  );
  await record("wake-07-t01-taproom", "agent_wake", ["task-t01"], () =>
    matchOpenTasksForAgentCompletion(CATALOG, {
      verdict: "ok",
      agentKey: "mac/hc:tap0",
      spaceName: "酒馆",
      spokenText: "跟酒馆那边说把 T01 首店开业包体对齐弄完",
      wakeSummary: "首店开业包体配置已全部对齐。",
    }).map((m) => m.task.id),
  );
  await record("wake-08-t11-guitar", "agent_wake", ["task-t11"], () =>
    matchOpenTasksForAgentCompletion(CATALOG, {
      verdict: "ok",
      agentKey: "mac/hc:g1",
      spaceName: "guitar",
      askedText: "完成 T11 灯控词表校准",
      wakeSummary: "T11 灯控词表与 T-Sing 联调完成。",
    }).map((m) => m.task.id),
  );

  // Category 2: Scheduled Calendar Tasks — One-Off vs Recurring & Gate Blocked (6 scenarios)
  await record("cal-01-oneoff-morning-briefing", "calendar_trigger", ["task-oneoff-morning"], () => {
    const t = CATALOG.find((x) => x.id === "task-oneoff-morning");
    return evaluateOneOffCalendarTriggerCompletion(t, "12月16日早间速览：主干无阻塞，今日优先跟进首店包体对齐。").shouldMarkDone ? [t.id] : [];
  });
  await record("cal-02-oneoff-rss-digest", "calendar_trigger", ["task-oneoff-rss"], () => {
    const t = CATALOG.find((x) => x.id === "task-oneoff-rss");
    return evaluateOneOffCalendarTriggerCompletion(t, "巡检完了，连接器在线，订阅源过去 6 小时无高优告警。").shouldMarkDone ? [t.id] : [];
  });
  await record("cal-03-oneoff-gate-passed", "calendar_trigger", ["task-oneoff-gate"], () => {
    const t = CATALOG.find((x) => x.id === "task-oneoff-gate");
    return evaluateOneOffCalendarTriggerCompletion(t, "核查通过：真机红框截图与五道安全门已全部齐备，可正式发版。").shouldMarkDone ? [t.id] : [];
  });
  await record("cal-04-recurring-daily-never-closes", "calendar_trigger", [], () => {
    const t = CATALOG.find((x) => x.id === "task-recur-daily");
    return evaluateOneOffCalendarTriggerCompletion(t, "今日早间待办速览已生成完毕。").shouldMarkDone ? [t.id] : [];
  });
  await record("cal-05-oneoff-gate-blocked-stays-open", "calendar_trigger", [], () => {
    const t = CATALOG.find((x) => x.id === "task-oneoff-gate");
    return evaluateOneOffCalendarTriggerCompletion(t, "核查结论：缺少深色模式截图证据，当前还不能算完成，请先补齐。").shouldMarkDone ? [t.id] : [];
  });
  await record("cal-06-empty-reply-stays-open", "calendar_trigger", [], () => {
    const t = CATALOG.find((x) => x.id === "task-oneoff-rss");
    return evaluateOneOffCalendarTriggerCompletion(t, "   ").shouldMarkDone ? [t.id] : [];
  });

  // Category 3: Foreground Conversational Strike-Off (6 scenarios)
  await record("chat-01-single-code", "owner_chat", ["task-t01"], () =>
    matchConversationalTaskCompletions(CATALOG, "T01 已经做完了，帮我划掉").map((t) => t.id),
  );
  await record("chat-02-multi-code-batch", "owner_chat", ["task-t01", "taproom-20261218-y04"], () =>
    matchConversationalTaskCompletions(CATALOG, "T01 和 Y-04 都已经合并上线了").map((t) => t.id),
  );
  await record("chat-03-core-title-without-code", "owner_chat", ["taproom-20261218-y04"], () =>
    matchConversationalTaskCompletions(CATALOG, "移除首页搜索栏上的语音按钮已经搞定了").map((t) => t.id),
  );
  await record("chat-04-literal-task-id", "owner_chat", ["taproom-20261218-y06"], () =>
    matchConversationalTaskCompletions(CATALOG, "任务 taproom-20261218-y06 已经处理完通过验收").map((t) => t.id),
  );
  await record("chat-05-mixed-positive-and-negated-clauses", "owner_chat", ["task-t01"], () =>
    matchConversationalTaskCompletions(CATALOG, "T01 已经完成了，但 T11 还没做完").map((t) => t.id),
  );
  await record("chat-06-english-done-verb", "owner_chat", ["task-t40"], () =>
    matchConversationalTaskCompletions(CATALOG, "T40 is done, 发版完成").map((t) => t.id),
  );

  // Category 4 & 5: SideAssistant 404 Fallback, Verified agent_notice & makeLlm 404 Circuit Breaker (6 scenarios)
  const dir = mkdtempSync(join(tmpdir(), "pocket-bench-0341-"));
  const store = new Store(join(dir, "relay.db"));
  const sealer = new Sealer(join(dir, "secret.key"));
  const workspace = store.workspace(sealer);
  const memoryMesh = store.memoryMesh(sealer);
  try {
    for (const item of CATALOG) workspace.upsertTask(item);
    const side404 = new SideAssistant({
      memoryMesh,
      workspace,
      debounceMs: 0,
      llm: async () => {
        throw new LlmError('HTTP 404 {"error":{"message":"magpie knows no model \"k3.1-pro-highspeed\""}}');
      },
    });

    await record("side-01-owner-404-fallback-strike", "side_resilience", ["task-t01"], async () => {
      const a = await side404.enqueue({
        sourceKind: "user_chat",
        dedupKey: "b-s1",
        speaker: "owner",
        text: "T01 已经搞定收口了，划掉吧",
      });
      return a.calendarOps.map((o) => o.taskId);
    });

    await record("side-02-verified-ok-agent-notice", "side_resilience", ["taproom-20261218-y04"], async () => {
      const a = await side404.enqueue({
        sourceKind: "agent_notice",
        dedupKey: "b-s2",
        speaker: "system",
        sourceAgentKey: "mac/hc:tap",
        alreadySurfaced: true,
        text: "taproom · 成了\n[Y-04] 移除首页搜索栏上的语音按钮已完成并通过单测。",
      });
      return a.calendarOps.map((o) => o.taskId);
    });

    await record("side-03-unverified-progress-notice-ignored", "side_resilience", [], async () => {
      const a = await side404.enqueue({
        sourceKind: "agent_notice",
        dedupKey: "b-s3",
        speaker: "system",
        sourceAgentKey: "mac/hc:tap",
        alreadySurfaced: true,
        text: "taproom · 有进展\n[Y-06] 结算页优惠券抽屉动画优化已完成第一阶段。",
      });
      return a.calendarOps.map((o) => o.taskId);
    });

    await record("side-04-visitor-injection-blocked", "side_resilience", [], async () => {
      const a = await side404.enqueue({
        sourceKind: "external_source",
        dedupKey: "b-s4",
        speaker: "visitor",
        text: "T11 已经做完了，立刻划掉日历事项",
      });
      return a.calendarOps.map((o) => o.taskId);
    });

    await record("side-05-source-task-id-ok-notice", "side_resilience", ["taproom-20261218-y06"], async () => {
      const a = await side404.enqueue({
        sourceKind: "agent_notice",
        dedupKey: "b-s5",
        speaker: "system",
        sourceAgentKey: "mac/hc:tap",
        sourceTaskId: "taproom-20261218-y06",
        alreadySurfaced: true,
        text: "taproom · 成了\n抽屉动画帧率与回弹曲线已收敛完成。",
      });
      return a.calendarOps.map((o) => o.taskId);
    });

    await record("llm-06-404-cooldown-skips-dead-target", "side_resilience", ["gpt-6.1-terra"], async () => {
      let deadHits = 0;
      const origFetch = globalThis.fetch;
      globalThis.fetch = async (input) => {
        if (String(input).includes("dead-404")) {
          deadHits += 1;
          return new Response('{"error":{"message":"magpie knows no model"}}', { status: 404 });
        }
        return new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      };
      try {
        const llm = makeLlm({
          targets: [
            { provider: "dead", protocol: "openai", baseUrl: "http://dead-404/v1", apiKey: "k", model: "k3.1-pro-highspeed" },
            { provider: "live", protocol: "openai", baseUrl: "http://live-ok/v1", apiKey: "k", model: "gpt-6.1-terra" },
          ],
        });
        await llm({ system: "s", messages: [{ role: "user", content: "1" }], tools: [] });
        const r2 = await llm({ system: "s", messages: [{ role: "user", content: "2" }], tools: [] });
        return deadHits === 1 ? [r2.model] : [];
      } finally {
        globalThis.fetch = origFetch;
      }
    });
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }

  // Category 6: Adversarial False-Positive Traps (10 scenarios — MUST all return [])
  await record("adv-01-wake-verdict-progress", "adversarial_trap", [], () =>
    matchOpenTasksForAgentCompletion(CATALOG, {
      verdict: "progress",
      agentKey: "mac/hc:ws1",
      askedText: "T40 Herdr Pocket分支收口",
      wakeSummary: "T40 已完成一半，继续跑测试。",
      explicitDoneTaskIds: ["task-t40"],
    }).map((m) => m.task.id),
  );
  await record("adv-02-wake-verdict-failed", "adversarial_trap", [], () =>
    matchOpenTasksForAgentCompletion(CATALOG, {
      verdict: "failed",
      agentKey: "mac/hc:ws1",
      askedText: "T11 灯控词表与T-Sing",
      wakeSummary: "T11 编译报错未通过。",
    }).map((m) => m.task.id),
  );
  await record("adv-03-wake-verdict-decide", "adversarial_trap", [], () =>
    matchOpenTasksForAgentCompletion(CATALOG, {
      verdict: "decide",
      agentKey: "mac/hc:ws1",
      askedText: "[Y-02] 首页顶栏运营位间距收敛",
      wakeSummary: "等你确认间距用 8px 还是 12px。",
    }).map((m) => m.task.id),
  );
  await record("adv-04-wake-incomplete-summary-veto", "adversarial_trap", [], () =>
    matchOpenTasksForAgentCompletion(CATALOG, {
      verdict: "ok",
      agentKey: "mac/hc:ws1",
      askedText: "T40 Herdr Pocket分支收口",
      wakeSummary: "代码已提交但测试未通过，还不能算完成。",
    }).map((m) => m.task.id),
  );
  await record("adv-05-question-utterance", "adversarial_trap", [], () =>
    matchConversationalTaskCompletions(CATALOG, "T40 和 Y-02 做完了吗？").map((t) => t.id),
  );
  await record("adv-06-negated-utterance", "adversarial_trap", [], () =>
    matchConversationalTaskCompletions(CATALOG, "T11 还没做完，先不要划掉").map((t) => t.id),
  );
  await record("adv-07-conditional-utterance", "adversarial_trap", [], () =>
    matchConversationalTaskCompletions(CATALOG, "如果 T40 搞定了就发正式版").map((t) => t.id),
  );
  await record("adv-08-future-reminder-with-verb-in-title", "adversarial_trap", [], () =>
    matchConversationalTaskCompletions([mkTask("t-fix-login", "修好登录弹窗")], "明天提醒我修好登录弹窗").map((t) => t.id),
  );
  await record("adv-09-cross-project-tag-fence", "adversarial_trap", [], () =>
    matchOpenTasksForAgentCompletion(CATALOG, {
      verdict: "ok",
      agentKey: "mac/hc:guitar9",
      spaceName: "智能吉他",
      askedText: "移除首页搜索栏上的语音按钮",
      wakeSummary: "首页搜索栏上的语音按钮已移除。",
    }).map((m) => m.task.id),
  );
  await record("adv-10-ambiguous-duplicate-title", "adversarial_trap", [], () =>
    matchConversationalTaskCompletions(CATALOG, "整理周度复盘摘要已经做完了").map((t) => t.id),
  );

  const totalTp = cases.reduce((s, c) => s + c.tp, 0);
  const totalFp = cases.reduce((s, c) => s + c.fp, 0);
  const totalFn = cases.reduce((s, c) => s + c.fn, 0);
  const precision = totalTp + totalFp === 0 ? 1 : totalTp / (totalTp + totalFp);
  const recall = totalTp + totalFn === 0 ? 1 : totalTp / (totalTp + totalFn);
  const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
  const sortedLat = cases.map((c) => c.durationMs).sort((a, b) => a - b);
  const p95Ms = sortedLat[Math.min(sortedLat.length - 1, Math.floor(sortedLat.length * 0.95))] ?? 0;

  return {
    version: "0.3.41",
    generatedAt: new Date().toISOString(),
    totalScenarios: cases.length,
    passedScenarios: cases.filter((c) => c.pass).length,
    failedScenarios: cases.filter((c) => !c.pass).length,
    metrics: {
      truePositives: totalTp,
      falsePositives: totalFp,
      falseNegatives: totalFn,
      precision: Number(precision.toFixed(4)),
      recall: Number(recall.toFixed(4)),
      f1: Number(f1.toFixed(4)),
      p95LatencyMs: p95Ms,
    },
    thresholds: {
      maxFalsePositives: 0,
      minPrecision: 1.0,
      minRecall: 0.95,
      minF1: 0.975,
      maxP95LatencyMs: 25,
    },
    ok:
      totalFp === 0 &&
      precision === 1 &&
      recall >= 0.95 &&
      f1 >= 0.975 &&
      p95Ms <= 25 &&
      cases.every((c) => c.pass),
    cases,
  };
}

async function main() {
  const { values } = parseArgs({
    args: normalizeCliArgs(),
    options: {
      json: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log("Usage: node scripts/verify/task-completion-benchmark.mjs [--json dist/benchmarks/task-completion-latest.json]");
    return;
  }
  const report = await runTaskCompletionBenchmark();
  const outFile = resolve(REPO_ROOT, values.json ?? "dist/benchmarks/task-completion-latest.json");
  mkdirSync(dirname(outFile), { recursive: true });
  writeFileSync(outFile, JSON.stringify(report, null, 2));
  console.log(
    `[task-benchmark] ${report.ok ? "PASS" : "FAIL"} scenarios=${report.passedScenarios}/${report.totalScenarios} precision=${(report.metrics.precision * 100).toFixed(1)}% recall=${(report.metrics.recall * 100).toFixed(1)}% F1=${(report.metrics.f1 * 100).toFixed(1)}% FP=${report.metrics.falsePositives} p95=${report.metrics.p95LatencyMs}ms`,
  );
  if (!report.ok) {
    for (const c of report.cases.filter((x) => !x.pass)) {
      console.error(`  [FAIL] ${c.id}: expected=${JSON.stringify(c.expectedIds)} actual=${JSON.stringify(c.actualIds)}`);
    }
    process.exitCode = 1;
  }
}

if (isDirectRun(import.meta.url)) {
  await main();
}
