#!/usr/bin/env node
// A small, named user-journey subset for fast feedback. Use the same lifecycle
// evidence as release checks: skipped, empty or timed-out files are not passes.
import { runRegressionFile } from "./quality/regressions.mjs";

const journeys = [
  ["分屏与返回", "apps/desktop", ["b33-terminal-split-lifecycle", "b33-split-right-behavior"]],
  ["快捷键与工作区", "apps/desktop", ["b33-core-shortcuts-and-ux-e2e"]],
  ["切换会话与断流", "apps/desktop", ["chatSessionSwitch", "b33-chat-terminal-sync"]],
  ["移动端会话与发送", "apps/mobile", ["b32-mobile-chatui-blank", "b32-mobile-chat-send-sticky"]],
  ["首次接入", "apps/desktop", ["b33-onboarding-first-choice", "b33-setup-choices-behavior", "b33-setup-journey", "b33-setup-entry", "b33-quick-relay-setup"]],
  ["设置与形象", "apps/desktop", ["b33-experimental-settings", "live-avatar-sculpting", "b33-original-avatar-portrait", "b33-studio-slider-behavior"]],
  ["切换与迁移", "apps/desktop", ["b33-settings-authorized-switch", "b33-migration-scope", "b33-server-switch-and-migration-browser"]],
  ["迁移范围", "packages/protocol", ["b33-migration-selection"]],
  ["源端导出", "apps/relay", ["b33-workspace-export-selection"]],
];

const results = [];
for (const [journey, owner, tests] of journeys) {
  for (const name of tests) {
    const file = owner + "/test/" + name + ".test.ts";
    const loader = owner === "apps/desktop" ? "./apps/desktop/test/_loader.mjs" : undefined;
    const result = await runRegressionFile(file, loader);
    results.push(result);
    const failed = result.cases.filter(c => c.status !== "passed");
    console.log(result.ok ? "PASS" : "FAIL", journey, name, result.cases.length + " 项", result.durationMs + " ms");
    for (const c of failed) console.error(" ", file + ":" + c.line, c.status, c.name);
    if (!result.ok && !failed.length) console.error(" ", file, result.error || "缺少完整测试证据");
  }
}
const count = results.reduce((n, item) => n + item.cases.length, 0);
const passed = results.filter(item => item.ok).length;
console.log("基本功能：" + passed + "/" + results.length + " 套通过，观测 " + count + " 项；不替代完整发布验证。");
if (!count || passed !== results.length) process.exitCode = 1;
