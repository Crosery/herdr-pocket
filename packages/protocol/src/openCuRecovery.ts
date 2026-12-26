/** A failed assertion, lost focus or a window transition invalidates old input
 * coordinates. These are never "retry the last action" conditions. */
export function openCuNeedsFreshObservation(errorCode?: string): boolean {
  switch (errorCode) {
    case "MACRO_GUARD_FAILED":
    case "MACRO_DRIFT":
    case "SCREENSHOT_REQUIRED":
    case "OPAQUE_FOCUS_STOLE":
    case "SCREEN_CAPTURE_PROTECTED":
    case "WINDOW_CHANGED":
      return true;
    default:
      return false;
  }
}

/** Safe to show in the client and to return to the assistant. Never interpolate
 * arbitrary tool names, text fields, coordinates, or upstream error messages. */
export function openCuRecoveryHint(errorCode?: string, tool?: string): string | undefined {
  switch (errorCode) {
    case "OCR_NOT_FOUND":
    case "OCR_AMBIGUOUS":
      return (errorCode === "OCR_NOT_FOUND" ? "未找到目标文字。" : "有多处文字匹配。") +
        "请先用 get_app_state({ app, includeOCR: true }) 核对精确文字；用 ocrTarget 的 region 限定范围，或改用 element_index。";
    case "MACRO_GUARD_FAILED":
    case "MACRO_DRIFT":
      return "界面已变化，前面的步骤可能已执行。请用 get_app_state 重新读取状态后再决定下一步，不要重放整批动作或沿用旧坐标。";
    case "SCREENSHOT_REQUIRED":
      return "坐标操作需最新截图。请用 get_app_state({ app, includeScreenshot: true }) 重新查看；后续坐标步骤请拆开刷新截图，或改用 ocrTarget 或带 guard 的步骤。";
    case "OPAQUE_FOCUS_STOLE": {
      const action = tool && /^(?:click|drag|type_text|paste|press_key|scroll|set_value|select_text|perform_secondary_action|run_actions|activate_app|get_app_state)$/.test(tool)
        ? tool : "桌面操作";
      return `${action} 触发焦点保护，已停止本次操作。请在电脑上确认焦点，重新建立原桌面环境后用 get_app_state 核实结果，不要重试旧动作。`;
    }
    case "SCREEN_CAPTURE_PROTECTED":
      return "目标窗口启用了防录屏或安全输入保护。请停止自动操作，由你在电脑上亲自处理。";
    case "WINDOW_CHANGED":
      return "目标窗口已切换，请重新调用 get_app_state 确认窗口和控件，不要使用旧坐标。";
    default:
      return undefined;
  }
}
