import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import {
  ASSISTANT_AVATAR_OPTIONS,
  clearCustomCompanionMotionPack,
  deriveCompanionExpression,
  resolveAssistantMotionAsset,
  setCustomCompanionMotionClip,
} from "../src/lib/assistantAvatarStore.ts";
import {
  addMinutesClamped,
  buildEndTimeOptions,
  buildStartTimeOptions,
  computeRangeDurationLabel,
  formatTaskTimeRange,
  parseTaskTimeRange,
} from "../src/lib/taskTimeRange.ts";

const DESKTOP_ROOT = resolve(import.meta.dirname, "..");
const shellCss = readFileSync(resolve(DESKTOP_ROOT, "src/styles/shell.css"), "utf8");
const appCss = readFileSync(resolve(DESKTOP_ROOT, "src/styles/app.css"), "utf8");
const chatToolsCss = readFileSync(resolve(DESKTOP_ROOT, "src/styles/chat-tools.css"), "utf8");
const taskBoardCss = readFileSync(resolve(DESKTOP_ROOT, "src/styles/task-board.css"), "utf8");
const assistantCallCss = readFileSync(resolve(DESKTOP_ROOT, "src/styles/assistant-call.css"), "utf8");
const pluginsPaneSrc = readFileSync(resolve(DESKTOP_ROOT, "src/views/settings/PluginsPane.tsx"), "utf8");
const taskBoardSrc = readFileSync(resolve(DESKTOP_ROOT, "src/views/TaskBoardView.tsx"), "utf8");
const avatarChooserSrc = readFileSync(resolve(DESKTOP_ROOT, "src/components/AssistantAvatarChooser.tsx"), "utf8");

test("UX-CRAFT-01: Sidebar multi-level selection uses elevated surface + left rail, quiet chips, and alive conic spinner with idle pause", () => {
  assert.match(shellCss, /\.v3-row\.selected::before\s*\{[^}]*width:\s*2\.5px/);
  assert.match(shellCss, /\.v3-spinner::before\s*\{[^}]*conic-gradient\(/);
  assert.match(shellCss, /\.v3-spinner::after\s*\{[^}]*v3-work-core/);
  assert.match(shellCss, /:root\[data-window-hidden="1"\]\s+\.v3-spinner::before/);
  assert.match(shellCss, /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*?\.v3-spinner::before/);
  assert.match(shellCss, /\.v3-dev-chip\.is-local\s*\{[^}]*background:\s*transparent/);
  assert.match(chatToolsCss, /\.v3-port-chip\s*\{[^}]*border:\s*1px solid/);
  assert.match(appCss, /\.v3-subagent-chip\s*\{[^}]*border:\s*1px solid/);
});

test("UX-CRAFT-02: Settings extension detail transitions in-place inside single Settings window without stacked PocketModal", () => {
  assert.doesNotMatch(pluginsPaneSrc, /<PocketModal\b/, "PluginsPane must not stack a second PocketModal on top of Settings");
  assert.match(pluginsPaneSrc, /ext-detail-stage/);
  assert.match(pluginsPaneSrc, /ext-detail-tabs/);
  assert.match(pluginsPaneSrc, /返回扩展市场/);
  assert.match(appCss, /@keyframes\s+extDetailSlideIn/);
});

test("UX-CRAFT-03: Calendar New/Edit Task modal uses generous width and optional Start->End time range picker", () => {
  assert.match(taskBoardSrc, /title="新建任务"[\s\S]{0,160}width=\{600\}/);
  assert.match(taskBoardSrc, /data-testid="task-create-range-toggle"/);
  assert.match(taskBoardSrc, /开始时间/);
  assert.match(taskBoardSrc, /结束时间（可选）/);
  assert.doesNotMatch(taskBoardCss, /:has\(/);

  assert.deepEqual(parseTaskTimeRange(""), { enabled: false, start: "09:30", end: "" });
  assert.deepEqual(parseTaskTimeRange("09:30"), { enabled: true, start: "09:30", end: "" });
  assert.deepEqual(parseTaskTimeRange("14:00-15:30"), { enabled: true, start: "14:00", end: "15:30" });
  assert.equal(formatTaskTimeRange("09:30", "10:30"), "09:30-10:30");
  assert.equal(formatTaskTimeRange("09:30", ""), "09:30");
  assert.equal(computeRangeDurationLabel("09:30", "10:30"), "1 小时");
  assert.equal(computeRangeDurationLabel("14:00", "14:45"), "45 分钟");
  assert.equal(computeRangeDurationLabel("15:00", "14:00"), "结束需晚于开始");
  assert.equal(addMinutesClamped("23:30", 60), "23:45");
  assert.ok(buildStartTimeOptions("09:17").some((o) => o.value === "09:17"));
  assert.ok(buildEndTimeOptions("14:00", "15:00").every((o) => o.value === "" || o.value > "14:00"));
});

test("UX-CRAFT-04: Message-reactive companion expressions, Flow monochrome ink MP4 pack, and safe swappable custom clips", () => {
  const ink = ASSISTANT_AVATAR_OPTIONS.find((o) => o.id === "xiaoyang-ink");
  assert.ok(ink, "xiaoyang-ink dynamic companion option must be registered");
  assert.ok(ink.motionPack, "xiaoyang-ink must include looping expression motionPack");

  for (const expr of ["idle", "listening", "thinking", "happy"] as const) {
    const rel = resolveAssistantMotionAsset("xiaoyang-ink", expr);
    assert.ok(rel, `missing motion clip for ${expr}`);
    const full = resolve(DESKTOP_ROOT, "public/assets", rel);
    assert.ok(existsSync(full), `missing Flow MP4 on disk: ${rel}`);
    assert.ok(statSync(full).size > 50_000, `Flow MP4 too small/corrupt: ${rel}`);
  }

  // Deterministic message-reactive expression derivation (zero magic timers)
  assert.equal(deriveCompanionExpression({ busy: true, userTyping: true, blockedCount: 2 }), "thinking");
  assert.equal(deriveCompanionExpression({ busy: false, userTyping: true, blockedCount: 2 }), "listening");
  assert.equal(deriveCompanionExpression({ busy: false, userTyping: false, blockedCount: 1 }), "alert");
  assert.equal(deriveCompanionExpression({ busy: false, hasError: true }), "alert");
  assert.equal(
    deriveCompanionExpression({ busy: false, lastMessageRole: "assistant", lastMessageText: "测试全绿，PR 已合并完成！" }),
    "happy",
  );
  assert.equal(
    deriveCompanionExpression({ busy: false, lastMessageRole: "assistant", lastMessageText: "构建报错：请检查配置" }),
    "alert",
  );
  assert.equal(deriveCompanionExpression({ busy: false, lastMessageRole: "user", lastMessageText: "完成" }), "idle");

  // Swappable user motion clips (not locked to built-in) + URL sanitization
  assert.equal(setCustomCompanionMotionClip("xiaoyang", "happy", "javascript:alert(1)"), false);
  assert.equal(setCustomCompanionMotionClip("xiaoyang", "happy", "https://example.com/custom-happy.mp4"), true);
  assert.equal(resolveAssistantMotionAsset("xiaoyang", "happy"), "https://example.com/custom-happy.mp4");
  clearCustomCompanionMotionPack("xiaoyang");
  assert.equal(resolveAssistantMotionAsset("xiaoyang", "happy"), null);

  // Reduced-motion & focus-aware video pause guardrails
  assert.match(avatarChooserSrc, /visibilitychange/);
  assert.match(avatarChooserSrc, /asst-bighead-video/);
  assert.doesNotMatch(assistantCallCss, /:has\(/);
});
