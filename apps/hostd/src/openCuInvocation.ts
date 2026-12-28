import type { ComputerUsePlatform } from "@herdr-pocket/protocol";

type Args = Record<string, unknown>;
export const APP_INPUT_TOOLS: ReadonlySet<string> = new Set([
  "press_key", "type_text", "paste", "click", "scroll", "set_value", "run_actions",
  "drag", "select_text", "perform_secondary_action",
]);

/** Desktop v0.9.5 requires strict step objects. Never infer a second target, strip
 * an assertion, turn malformed steps into no-ops or trim the text being typed. */
function normalizeAction(raw: string, args: Args): string {
  const method = raw.trim().toLowerCase();
  switch (method) {
    case "click":
      if (typeof args.target === "string" && args.target.trim() &&
          args.ocrTarget === undefined && args.element_index === undefined &&
          args.x === undefined && args.y === undefined) {
        args.ocrTarget = args.target;
        delete args.target;
      }
      return method;
    case "type":
      args.text = args.text ?? args.value ?? args.content;
      delete args.value;
      delete args.content;
      return "type_text";
    case "hotkey":
    case "shortcut":
    case "press_key": {
      const key = args.key ?? args.hotkey ?? (Array.isArray(args.keys) ? args.keys.join("+") : args.keys);
      if (typeof key === "string" && key.trim()) {
        // OpenCU specifies xdotool-style Return. Preserve case-sensitive letters and modifiers.
        args.key = key.trim().replace(/(^|\+)(?:enter|return)$/i, "$1Return");
      }
      delete args.hotkey;
      delete args.keys;
      return "press_key";
    }
    case "drag":
      if (args.from_x === undefined && typeof args.x === "number" && typeof args.to_x === "number") {
        args.from_x = args.x;
        delete args.x;
      }
      if (args.from_y === undefined && typeof args.y === "number" && typeof args.to_y === "number") {
        args.from_y = args.y;
        delete args.y;
      }
      return method;
    case "paste":
      if (args.format === undefined) args.format = "text";
      return method;
    case "sleep":
    case "delay":
      return "wait";
    default:
      return APP_INPUT_TOOLS.has(method) || method === "wait" ? method : raw;
  }
}

function normalizeStep(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const step: Args = { ...value };
  if (step.method === undefined) {
    // "action" is also a real payload of perform_secondary_action.
    const alias = (["op", "type", "action"] as const).find(k => typeof step[k] === "string" && step[k].trim());
    if (!alias) return value;
    step.method = step[alias];
    delete step[alias];
  }
  if (typeof step.method === "string") step.method = normalizeAction(step.method, step);
  return step;
}

export interface NormalizedOpenCuToolCall {
  tool: string;
  args: Record<string, unknown>;
  /** When set, `act()` first ensures the target app is launched/observed before invoking `tool`. */
  ensureAppStateFirst?: string;
}

function pickStringArg(args: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const k of keys) {
    const v = args[k];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return undefined;
}

/** Map legacy desktop aliases onto the native tools. Android has its own contract. */
export function normalizeOpenCuToolInvocation(
  rawTool: string,
  rawArgs: Record<string, unknown>,
  platform: ComputerUsePlatform,
): NormalizedOpenCuToolCall {
  const tool = rawTool.trim();
  const lower = tool.toLowerCase();
  const args: Record<string, unknown> = { ...rawArgs };

  if (platform === "android") {
    return { tool, args };
  }

  const appName = pickStringArg(args, ["app", "name", "application", "appName", "bundle_id", "bundleId"]);
  const cleanDesktopAppArgs = (extra?: Record<string, unknown>): Record<string, unknown> => {
    const next: Record<string, unknown> = { ...args };
    delete next.name;
    delete next.application;
    delete next.appName;
    delete next.bundle_id;
    delete next.bundleId;
    if (appName) next.app = appName;
    if (extra) Object.assign(next, extra);
    return next;
  };

  if (lower === "list_windows" || lower === "get_windows") {
    return { tool: "list_apps", args: {} };
  }
  if (lower === "launch_app" || lower === "open_app" || lower === "start_app") {
    return { tool: "get_app_state", args: cleanDesktopAppArgs() };
  }
  if (lower === "ui_tree" || lower === "get_ui_tree" || lower === "inspect") {
    return { tool: "get_app_state", args: cleanDesktopAppArgs() };
  }
  if (lower === "screenshot" || lower === "capture") {
    return { tool: "get_app_state", args: cleanDesktopAppArgs({ includeScreenshot: true }) };
  }
  if (lower === "ocr" || lower === "read_text") {
    return { tool: "get_app_state", args: cleanDesktopAppArgs({ includeOCR: true }) };
  }
  if (lower === "open_url") {
    const url = pickStringArg(args, ["url", "href", "uri"]);
    if (url && /^https?:\/\//i.test(url) && !/[\r\n\0]/.test(url) && URL.canParse(url)) {
      const targetBrowser = appName || (platform === "macos" ? "Safari" : "Google Chrome");
      const focusKey = platform === "macos" ? "super+l" : "ctrl+l";
      return {
        tool: "run_actions",
        ensureAppStateFirst: targetBrowser,
        args: {
          app: targetBrowser,
          actions: [
            { method: "press_key", key: focusKey },
            { method: "paste", text: url, format: "text" },
            { method: "press_key", key: "Return" },
          ],
        },
      };
    }
  }
  if (APP_INPUT_TOOLS.has(lower) || lower === "type" || lower === "hotkey" || lower === "shortcut") {
    const next = cleanDesktopAppArgs();
    const canonical = normalizeAction(lower, next);
    if (canonical === "run_actions" && Array.isArray(next.actions)) next.actions = next.actions.map(normalizeStep);
    return { tool: canonical, args: next };
  }
  return { tool, args };
}
