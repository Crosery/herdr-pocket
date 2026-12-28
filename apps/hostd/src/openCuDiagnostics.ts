import { openCuRecoveryHint, type ComputerUsePlatform } from "@herdr-pocket/protocol";

export const OPENCU_DESKTOP_TOOLS = [
  "list_apps", "get_app_state", "wait_for_change", "activate_app",
  "click", "drag", "type_text", "paste", "press_key", "scroll",
  "set_value", "select_text", "perform_secondary_action", "run_actions", "agent_desktop",
] as const;

export const OPENCU_EMPTY_AX_VISUAL_HINT =
  "[OpenCU 视觉模式提示] 当前窗口未暴露可交互的无障碍控件树（常见于云电脑、游戏、GPU/Canvas/Metal/WebGL 或自绘界面）。" +
  "请改用视觉操作：1) 调用 get_app_state 并传 { includeScreenshot: true } 获取实时画面截图；" +
  "2) 依据截图使用视觉坐标 (x, y) 调用 click / drag / scroll，配合 type_text / paste / press_key 完成操作；" +
  "3) 若任务目标为网页浏览/填写，请改用 AI 浏览器工具。";

export const OPENCU_SET_VALUE_VISUAL_HINT =
  "[OpenCU 视觉模式提示] 当前应用不支持通过无障碍树直接执行 set_value（常见于 GPU/Canvas/云桌面/自绘控件）。" +
  "请先调用 get_app_state({ includeScreenshot: true }) 获取截图，再用视觉坐标 (x, y) 执行 click 聚焦目标区域，配合 type_text / paste / press_key 输入（若目标为网页请改用 AI 浏览器）。";

/**
 * Detects whether a `get_app_state` MCP response contains an empty or container-only Accessibility tree
 * (i.e. zero actionable/leaf UI elements), indicating the agent should switch to screenshot/coordinate mode.
 */
export function isEmptyAccessibilityTreeResponse(
  content: Array<{ type: string; text?: string }> | undefined,
  meta?: Record<string, unknown>,
): boolean {
  if (meta) {
    const rawElems = meta["opencu/elements"];
    if (Array.isArray(rawElems) && rawElems.length > 0) return false;
    if (rawElems && typeof rawElems === "object" && !Array.isArray(rawElems) && Object.keys(rawElems).length > 0) {
      return false;
    }
  }
  const textParts = (content ?? [])
    .filter((c) => c.type === "text" && typeof c.text === "string" && c.text.trim().length > 0)
    .map((c) => c.text!.trim());
  if (textParts.length === 0) return true;
  const combined = textParts.join("\n");
  if (
    /(?:no\s+(?:accessibility|ax|ui|interactive)\s+(?:elements|nodes|controls)|empty\s+(?:ax|accessibility)\s+tree|\b0\s+(?:elements|nodes|controls)\b|accessibility\s+tree\s+(?:is\s+)?empty|无障碍树为空|未检测到可交互控件|"(?:elements|children|nodes|tree)"\s*:\s*\[\s*\])/i.test(
      combined,
    )
  ) {
    return true;
  }
  // Detect AX tree dumps that only expose root container nodes (AXApplication / AXWindow / AXGroup)
  // with zero interactive/leaf accessibility elements (typical of Metal/WebGL/Canvas/cloud-PC windows).
  if (/\b(?:AXApplication|AXWindow)\b/.test(combined)) {
    const hasInteractiveAx =
      /\b(?:AXButton|AXTextField|AXTextArea|AXStaticText|AXLink|AXMenuItem|AXCheckBox|AXRadioButton|AXPopUpButton|AXComboBox|AXImage|AXWebArea|AXList|AXTable|AXToolbar|AXTabGroup|AXSearchField|AXSecureTextField)\b/i.test(
        combined,
      ) || /\[e\d+\]|@e\d+|\bref\s*=|\bindex\s*=/i.test(combined);
    if (!hasInteractiveAx) return true;
  }
  return false;
}

export function formatOpenCuDiagnosticHint(
  errorCode: string | undefined,
  errorMessage: string | undefined,
  platform: ComputerUsePlatform,
  tool?: string,
): string | undefined {
  const recovery = openCuRecoveryHint(errorCode, tool);
  if (recovery) return recovery;
  const code = (errorCode ?? "").trim().toUpperCase();
  const combined = `${errorCode ?? ""} ${errorMessage ?? ""}`;

  // Handle structural/state errors BEFORE permission regexes so messages such as
  // "AMBIGUOUS_WINDOW: ... no focused or main Accessibility window" never misreport TCC denial.
  if (code === "AMBIGUOUS_WINDOW" || /\bAMBIGUOUS_WINDOW\b|several windows.*no focused or main/i.test(combined)) {
    return "目标应用存在多个窗口且暂无主窗口，请传 window_id（或先调用 list_apps / activate_app 指定窗口），或在截图模式中指定具体窗口标题后再重试。";
  }
  if (code === "NO_WINDOW" || code === "WINDOW_NOT_FOUND" || /\b(?:NO_WINDOW|WINDOW_NOT_FOUND)\b|has no open window/i.test(combined)) {
    return "目标应用当前没有可读取的可见窗口（可能已最小化、关闭或位于其他桌面空间），请先确认窗口已打开或使用 list_apps 检查目标应用。";
  }
  if (code === "TIMEOUT" || /\bTIMEOUT\b|timed out after/i.test(combined)) {
    return "OpenCU 工具调用超时且未自动重放，请先调用 get_app_state 核实当前界面状态后再决定下一步（切勿盲目重复点击/提交）。";
  }
  if (/unknown tool|tool\b.*\bnot found|工具不存在/i.test(combined)) {
    return `可用 OpenCU 工具：${OPENCU_DESKTOP_TOOLS.join(", ")}（打开应用请调用 get_app_state 并传 { app: "Google Chrome" }，截图传 includeScreenshot: true）`;
  }
  if (/set_value|not\s+writable|cannot\s+set\s+value|no\s+(?:ax|accessibility|ui)\s+elements|empty\s+ax/i.test(combined)) {
    return OPENCU_SET_VALUE_VISUAL_HINT;
  }
  if (
    code === "PERMISSION_DENIED" ||
    code === "AX_PERMISSION_DENIED" ||
    /ax_permission|permission_denied|not trusted|accessibility.{0,32}(?:denied|not granted|not enabled|permission|required|trust)|(?:denied|missing|requires?|grant)\s+accessibility|辅助功能.{0,12}(?:权限|未授权|未开启)/i.test(
      combined,
    )
  ) {
    return platform === "macos"
      ? "请在 macOS「系统设置 → 隐私与安全性 → 辅助功能 / 屏幕录制」中勾选 Herdr Pocket 与 OpenCU，授权后即可正常操控。"
      : "当前系统缺少桌面操控或录屏权限，请在系统安全设置中授予权限后重试。";
  }
  if (
    code === "SCREEN_RECORDING_DENIED" ||
    /screen.?record.{0,24}(?:denied|permission|not granted|not enabled|required)|屏幕录制.{0,12}(?:权限|未授权|未开启)/i.test(
      combined,
    )
  ) {
    return "请在 macOS「系统设置 → 隐私与安全性 → 屏幕录制」中开启授权，然后重启 Herdr Pocket 生效。";
  }
  if (/consent|授权窗口|agent.?desktop.*approv/i.test(combined)) {
    return "macOS 正在等待你在桌面弹窗中点击同意授权该应用加入虚拟桌面（系统安全机制不支持绕过弹窗自动点击同意）。";
  }
  return undefined;
}
