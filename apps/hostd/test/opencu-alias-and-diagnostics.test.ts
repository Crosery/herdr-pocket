import assert from "node:assert/strict";
import test from "node:test";
import {
  formatOpenCuDiagnosticHint,
  normalizeOpenCuToolInvocation,
  OPENCU_DESKTOP_TOOLS,
} from "../src/computerUseEngine.ts";

test("normalizeOpenCuToolInvocation maps legacy/LLM aliases to canonical @z10/opencu v0.9.2 MCP tools on desktop", () => {
  assert.deepEqual(
    normalizeOpenCuToolInvocation("launch_app", { name: "Google Chrome" }, "macos"),
    { tool: "get_app_state", args: { app: "Google Chrome" } },
  );
  assert.deepEqual(
    normalizeOpenCuToolInvocation("list_windows", { includeHidden: true }, "macos"),
    { tool: "list_apps", args: {} },
  );
  assert.deepEqual(
    normalizeOpenCuToolInvocation("screenshot", { app: "Safari" }, "macos"),
    { tool: "get_app_state", args: { app: "Safari", includeScreenshot: true } },
  );
  assert.deepEqual(
    normalizeOpenCuToolInvocation("ui_tree", { application: "Finder" }, "macos"),
    { tool: "get_app_state", args: { app: "Finder" } },
  );
  assert.deepEqual(
    normalizeOpenCuToolInvocation("type", { app: "Notes", value: "hello" }, "macos"),
    { tool: "type_text", args: { app: "Notes", text: "hello" } },
  );
  assert.deepEqual(
    normalizeOpenCuToolInvocation("hotkey", { app: "Safari", keys: ["super", "l"] }, "macos"),
    { tool: "press_key", args: { app: "Safari", key: "super+l" } },
  );

  const openUrlMac = normalizeOpenCuToolInvocation("open_url", { url: "https://example.com" }, "macos");
  assert.equal(openUrlMac.tool, "run_actions");
  assert.equal(openUrlMac.ensureAppStateFirst, "Safari");
  assert.deepEqual(openUrlMac.args, {
    app: "Safari",
    actions: [
      { method: "press_key", key: "super+l" },
      { method: "paste", text: "https://example.com", format: "text" },
      { method: "press_key", key: "Return" },
    ],
  });

  // Android passes through untouched
  assert.deepEqual(
    normalizeOpenCuToolInvocation("screenshot", { display: 0 }, "android"),
    { tool: "screenshot", args: { display: 0 } },
  );
});

test("formatOpenCuDiagnosticHint produces actionable Chinese guidance for unknown tool, TCC permissions, and consentPending", () => {
  const unknownHint = formatOpenCuDiagnosticHint("MCP_ERROR", "Tool launch_app not found", "macos");
  assert.ok(unknownHint?.includes("get_app_state"));
  assert.ok(unknownHint?.includes(OPENCU_DESKTOP_TOOLS[0]));

  const axHint = formatOpenCuDiagnosticHint("PERMISSION_DENIED", "Accessibility not trusted", "macos");
  assert.ok(axHint?.includes("辅助功能"));

  const consentHint = formatOpenCuDiagnosticHint("CONSENT_PENDING", "waiting for consent", "macos");
  assert.ok(consentHint?.includes("弹窗"));
});
