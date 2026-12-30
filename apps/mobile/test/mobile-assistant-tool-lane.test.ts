import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { buildMobileInterleavedTraceTimeline, type MobileTraceStepInput } from "../src/lib/mobileCompanion.ts";
import { assistantTraceBadge, assistantTraceHeading, activeTraceEntry, shouldFollowTraceEnd } from "../src/lib/mobileTraceAppearance.ts";
import { planningAfterActions } from "../../../packages/protocol/src/traceStage.ts";

const steps: MobileTraceStepInput[] = [
  { id: "terminal", title: "运行命令", kind: "command", status: "done", detail: "结果：发现一处未更新的页面" },
  { id: "page", title: "等待页面就绪", kind: "browser", status: "done", detail: '参数: {"yield_time_ms":1000,"cell_id":"redacted"}' },
  { id: "status", title: "agent_message", kind: "note", status: "done", detail: "收到协作进度" },
  { id: "project", title: "调度子任务", kind: "agent", status: "done", detail: '参数: {"message":"private text"}' },
];
const build = (traceSteps = steps, isTurnActive = true) =>
  buildMobileInterleavedTraceTimeline({ steps: [], traceSteps, isTurnActive });

test("私人助理用真实动作和阶段，不把协作信息计作工具或重复计步", () => {
  const all = build();
  assert.equal(all.toolCount, 3);
  assert.equal(all.entries.length, 4);
  assert.equal(assistantTraceHeading(all, true), "执行了命令并已调用工具，正在思考下一步");
  assert.equal(assistantTraceHeading(all, true), planningAfterActions(true, true));
  assert.equal(assistantTraceHeading(build([steps[0]!]), true), planningAfterActions(true, false));
  assert.equal(assistantTraceHeading(build([steps[3]!]), true), planningAfterActions(false, true));
  assert.equal(assistantTraceHeading(all, false), "已执行命令并调用工具");
  assert.equal(assistantTraceHeading(build([steps[2]!], false), false), "协作记录");
  assert.equal(assistantTraceHeading(build([{ ...steps[0]!, status: "error" }], false), false), "运行命令未成功");
  assert.doesNotMatch(assistantTraceHeading(build([], false), false), /已执行|调用工具/);
});

test("命令、等待、信息、分派分别有图标；暗色适配，引用和工具原文不泄到摘要", () => {
  const rows = build().entries;
  for (const dark of [false, true]) {
    const values = rows.map(e => assistantTraceBadge(e, dark));
    assert.deepEqual(values.map(v => v.icon), ["console", "timer-outline", "information-outline", "robot-outline"]);
    assert.notEqual(values[0]!.background, values[1]!.background);
    assert.equal(values[2]!.background, "transparent");
    assert.notEqual(values[3]!.background, values[0]!.background);
    assert.equal(values[0]!.preview, "发现一处未更新的页面");
    assert.equal(values[1]!.preview, "最长等待 1 秒");
    assert.equal(values[2]!.title, "协作消息");
    for (const v of values) assert.doesNotMatch(v.preview, /cell_id|private text|[{}]|agent_message/);
    for (const [title, icon] of [["查看日程", "calendar-check-outline"], ["读取记忆", "book-open-variant"], ["检查网络", "lan"], ["查看标签页", "tab"], ["读取飞书消息", "message-text-outline"]]) {
      const e = build([{ id: title!, title: title!, status: "done" }]).entries[0]!;
      assert.equal(assistantTraceBadge(e, dark).icon, icon);
    }
  }
  assert.notEqual(assistantTraceBadge(rows[0]!, false).foreground, assistantTraceBadge(rows[0]!, true).foreground);
});
test("并行动作最多一个活跃指示，首字后停止；用户翻查不会被新动作拉走", () => {
  const parallel = build(steps.map(s => ({ ...s, status: "running" as const })));
  assert.equal(activeTraceEntry(parallel, true)?.id, "project");
  assert.equal(activeTraceEntry(parallel, false), undefined);
  assert.equal(assistantTraceHeading(parallel, true), "正在调度子任务");
  assert.equal(shouldFollowTraceEnd(610, 276, 30, false), false);
  assert.equal(shouldFollowTraceEnd(610, 276, 333, false), true);
  assert.equal(shouldFollowTraceEnd(610, 276, 334, true), false);
});
test("独立原生助理页实际使用分列、稳态、详情与首字收口，而非仅会话页", () => {
  const screen = readFileSync(new URL("../src/app/(tabs)/index.tsx", import.meta.url), "utf8");
  const row = readFileSync(new URL("../src/components/AssistantTraceAction.tsx", import.meta.url), "utf8");
  assert.match(screen, /<AssistantTraceAction\b/);
  assert.match(screen, /isTurnActive=\{isTurnActive && !item.text\?\.trim\(\)\}/);
  assert.match(screen, /shouldFollowTraceEnd\(/);
  assert.match(row, /fonts\.mono\b/);
  assert.match(row, /fonts\.bodyBold/);
  assert.match(row, /accessibilityState/);
  assert.match(row, /entry\.fullText/);
});
