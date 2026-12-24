/**
 * Stateful OpenCU (`Daily-AC/opencu`, v0.9.2, MIT) MCP session pool, real-time
 * cursor telemetry, hard human safety latch, and Android ADB media/input bridge.
 *
 * Key invariants:
 * - Sessions are keyed by `<agentKey>|<target>` (`target = "host" | "android:<serial>"`)
 *   and kept alive across CLI/MCP calls (NEVER spawn per CLI call).
 * - Per-call deadline >= 135,000 ms (exceeds OpenCU's 90s engine timeout + 35s retire).
 * - ZERO auto-replay on timeout, EOF, or child exit.
 * - Permanent human kill-switch latch on `STOPPED_BY_PERSON` / `USER_STOPPED` (from tool
 *   reply, out-of-band `notifications/message`, `OPENCU_EVENT_SOCK` `stopped`, or human
 *   `stop()`): cancels in-flight calls, closes stdin cleanly, NEVER auto-reconnects.
 * - Privacy-safe telemetry: cursor labels and status text NEVER carry typed text, values,
 *   or passwords.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface, type Interface as ReadlineInterface } from "node:readline";
import type {
  BrowserCursorOverlay,
  ComputerUseMode,
  ComputerUseOwnership,
  ComputerUsePlatform,
  ComputerUseSessionSummary,
  LogLevel,
  PortalComputerUseState,
  PortalInputAction,
  RpcMethods,
  RpcResult,
} from "@herdr-pocket/protocol";
import { stateDir } from "@herdr-pocket/update";
import {
  OPENCU_UPSTREAM,
  OPENCU_VERSION,
  defaultRuntimeExec,
  discoverAdbBinary,
  discoverOpenCuRuntime,
  getHostPlatformCapabilities,
  listComputerUseDevices,
  resolveHostPlatform,
  type ComputerUseRuntimeDeps,
  type OpenCuInstallation,
  type RuntimeExecFn,
} from "./computerUseRuntime.ts";
import { computeOpenCuUpdateStatusFields, notifySharedOpenCuSessionsIdle } from "./openCuUpdater.ts";
import { detectActivePortalSession } from "./portal/osCapture.ts";

export const MIN_CU_CALL_TIMEOUT_MS = 135_000;
export const DEFAULT_CU_IDLE_GC_MS = 10 * 60 * 1000;
export const DEFAULT_CU_CLOSE_TIMEOUT_MS = 35_000;

const STOP_ERROR_CODES = new Set(["STOPPED_BY_PERSON", "USER_STOPPED"]);
const APP_INPUT_TOOLS = new Set(["press_key", "type_text", "paste", "click", "scroll", "set_value", "run_actions"]);
// Let the browser commit the navigation before OpenCU returns the batch's final accessibility state.
const NAVIGATION_SETTLE_MS = 1_200;
const CHROMIUM_APP = /^(?:Google Chrome(?: Canary| Beta| Dev)?|Chrome|Chromium|Microsoft Edge|Edge|Arc|Brave(?: Browser)?|com\.google\.Chrome|org\.chromium\.Chromium|com\.microsoft\.edgemac|company\.thebrowser\.Browser|com\.brave\.Browser)(?:\.app)?$/i;
const MUTATION_TOOLS = new Set([
  "click",
  "drag",
  "type_text",
  "paste",
  "press_key",
  "scroll",
  "set_value",
  "select_text",
  "perform_secondary_action",
  "run_actions",
  "activate_app",
  // Android OpenCU aliases
  "tap",
  "swipe",
  "input_text",
  "key",
]);

const OBSERVATION_TOOLS = new Set(["get_app_state", "list_apps", "agent_desktop", "get_screen_state", "observe", "wait_for_change"]);

export const OPENCU_DESKTOP_TOOLS = [
  "list_apps", "get_app_state", "wait_for_change", "activate_app",
  "click", "drag", "type_text", "paste", "press_key", "scroll",
  "set_value", "select_text", "perform_secondary_action", "run_actions", "agent_desktop",
] as const;

export interface NormalizedOpenCuToolCall {
  tool: string;
  args: Record<string, unknown>;
  /** When set, `act()` first ensures the target app is launched/observed before invoking `tool`. */
  ensureAppStateFirst?: string;
}

interface OpenCuToolResult {
  content?: RpcResult<"cu.act">["content"];
  isError?: boolean;
  _meta?: Record<string, unknown>;
}

/** Compare only browser window headers, never persist the accessibility tree or a URL in the session. */
function browserStateDigest(res: OpenCuToolResult): string | undefined {
  const win = res._meta?.["opencu/window"] as { title?: string; url?: string } | undefined;
  const header = res.content?.find(c => c.type === "text")?.text?.slice(0, 1024)
    .split("\n", 4).filter(line => /^(?:Window|Title|URL):/i.test(line.trim()));
  if (!win?.title && !win?.url && !header?.length) return undefined;
  return createHash("sha256").update(JSON.stringify([win?.title, win?.url, header])).digest("hex");
}

function hasAppState(res: OpenCuToolResult): boolean {
  return Array.isArray(res?.content) && res.content.some(c => c?.type === "text" && c.text?.trim());
}

function changedNavigationTarget(before: OpenCuToolResult, after: OpenCuToolResult): boolean {
  return ["opencu/app", "opencu/window"].some(key => {
    const a = (before._meta?.[key] as { id?: unknown } | undefined)?.id;
    const b = (after._meta?.[key] as { id?: unknown } | undefined)?.id;
    return a != null && b != null && String(a) !== String(b);
  });
}

function pickStringArg(args: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const k of keys) {
    const v = args[k];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return undefined;
}

/**
 * Normalizes legacy or LLM-guessed OpenCU tool aliases (such as `launch_app`, `list_windows`,
 * `screenshot`, `ui_tree`, `type`, `hotkey`, `open_url`) onto the canonical `@z10/opencu` v0.9.2
 * MCP tool names (`list_apps`, `get_app_state`, `type_text`, `press_key`, `run_actions`, etc.).
 */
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
  if (lower === "type") {
    const text = pickStringArg(args, ["text", "value", "content"]);
    const next = cleanDesktopAppArgs();
    delete next.value;
    delete next.content;
    if (text !== undefined) next.text = text;
    return { tool: "type_text", args: next };
  }
  if (lower === "hotkey" || lower === "shortcut") {
    const rawKey = args.key ?? args.hotkey ?? (Array.isArray(args.keys) ? args.keys.join("+") : args.keys);
    const next = cleanDesktopAppArgs();
    delete next.hotkey;
    delete next.keys;
    if (typeof rawKey === "string" && rawKey.trim()) next.key = rawKey.trim();
    return { tool: "press_key", args: next };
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
  if (APP_INPUT_TOOLS.has(lower)) {
    const next = cleanDesktopAppArgs();
    if (lower === "paste" && next.format === undefined) next.format = "text";
    if (lower === "run_actions" && Array.isArray(next.actions)) {
      next.actions = next.actions.map(action =>
        action?.method === "paste" && action.format === undefined ? { ...action, format: "text" } : action,
      );
    }
    return { tool: lower, args: next };
  }
  return { tool, args };
}

export const OPENCU_EMPTY_AX_VISUAL_HINT =
  "[OpenCU 视觉模式提示] 当前窗口未暴露可交互的无障碍控件树（常见于云电脑、游戏、GPU/Canvas/Metal/WebGL 或自绘界面）。" +
  "请改用视觉操作：1) 调用 get_app_state 并传 { includeScreenshot: true } 获取实时画面截图；" +
  "2) 依据截图使用视觉坐标 (x, y) 调用 click / drag / scroll，配合 type_text / paste / press_key 完成操作；" +
  "3) 若任务目标为网页浏览/填写，请改用 AI 浏览器工具。";

export const OPENCU_SET_VALUE_VISUAL_HINT =
  "[OpenCU 视觉模式提示] 当前应用不支持通过无障碍树直接执行 set_value（常见于 GPU/Canvas/云桌面/自绘控件）。" +
  "请先调用 get_app_state({ includeScreenshot: true }) 获取截图，再用视觉坐标 (x, y) 执行 click 聚焦目标区域，配合 type_text / paste / press_key 输入（若目标为网页请改用 AI 浏览器）。";

function normalizeAppAliasKey(raw: string | undefined): string {
  if (typeof raw !== "string") return "";
  return raw.trim().toLowerCase().replace(/\.app$/i, "");
}

function extractAliasesFromMetaAndContent(
  tool: string,
  meta: Record<string, unknown> | undefined,
  content: Array<{ type: string; text?: string }>,
): Array<string[]> {
  const groups: Array<string[]> = [];
  const metaAliases: string[] = [];
  const collectObj = (obj: unknown, out: string[]) => {
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return;
    const rec = obj as Record<string, unknown>;
    for (const key of ["name", "app", "appName", "bundleId", "bundle_id", "bundleIdentifier"] as const) {
      const val = rec[key];
      if (typeof val === "string" && val.trim()) out.push(val.trim());
    }
  };
  if (meta) {
    collectObj(meta["opencu/app"], metaAliases);
    collectObj(meta["opencu/window"], metaAliases);
  }
  if (metaAliases.length > 0) groups.push(metaAliases);

  for (const item of content) {
    if (item.type !== "text" || typeof item.text !== "string") continue;
    const text = item.text.trim();
    if (!text) continue;
    // Try JSON payloads (e.g. list_apps array or structured get_app_state object)
    if (text.startsWith("[") || text.startsWith("{")) {
      try {
        const parsed = JSON.parse(text) as unknown;
        const list = Array.isArray(parsed)
          ? parsed
          : parsed && typeof parsed === "object" && Array.isArray((parsed as Record<string, unknown>).apps)
            ? ((parsed as Record<string, unknown>).apps as unknown[])
            : [parsed];
        for (const entry of list) {
          const entryAliases: string[] = [];
          collectObj(entry, entryAliases);
          if (entryAliases.length >= 2) groups.push(entryAliases);
        }
      } catch {
        // non-JSON text; fall through to line parser
      }
    }
    // Line patterns such as:
    // "App: 海马云电脑 (com.haima.cloudpc)" / "- 海马云电脑 (com.haima.cloudpc)" / "海马云电脑 [com.haima.cloudpc]"
    const lines = text.split(/\r?\n/);
    let headerAppName: string | undefined;
    let headerBundleId: string | undefined;
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      const parenMatch = /^(?:[-*•]\s*|\d+[.)]\s*|(?:App|Application):\s*)?(.+?)\s*[([]([a-zA-Z0-9-]+(?:\.[a-zA-Z0-9_-]+){1,})[\])]\s*$/i.exec(line);
      if (parenMatch && parenMatch[1] && parenMatch[2]) {
        const namePart = parenMatch[1].replace(/^["']|["']$/g, "").trim();
        const bidPart = parenMatch[2].trim();
        if (namePart && bidPart) {
          groups.push([namePart, bidPart]);
          continue;
        }
      }
      const appHeader = /^(?:App|Application):\s*(.+)$/i.exec(line);
      if (appHeader?.[1]) {
        headerAppName = appHeader[1].replace(/^["']|["']$/g, "").trim();
      }
      const bidHeader = /^(?:Bundle(?:\s*ID)?|bundle_id|bundleId):\s*([a-zA-Z0-9-]+(?:\.[a-zA-Z0-9_-]+){1,})/i.exec(line);
      if (bidHeader?.[1]) {
        headerBundleId = bidHeader[1].trim();
      }
    }
    if (headerAppName && headerBundleId) {
      groups.push([headerAppName, headerBundleId]);
    } else if (tool === "get_app_state" && headerAppName) {
      groups.push([headerAppName]);
    }
  }
  return groups;
}

export function isEmptyAccessibilityTreeResponse(
  content: Array<{ type: string; text?: string }>,
  meta?: Record<string, unknown>,
): boolean {
  if (Array.isArray(meta?.["opencu/elements"]) && meta["opencu/elements"].length > 0) {
    return false;
  }
  const textParts = content
    .filter((c) => c.type === "text" && typeof c.text === "string")
    .map((c) => c.text!.trim())
    .filter(Boolean);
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
): string | undefined {
  const combined = `${errorCode ?? ""} ${errorMessage ?? ""}`;
  if (/unknown tool|tool\b.*\bnot found|工具不存在/i.test(combined)) {
    return `可用 OpenCU 工具：${OPENCU_DESKTOP_TOOLS.join(", ")}（打开应用请调用 get_app_state 并传 { app: "Google Chrome" }，截图传 includeScreenshot: true）`;
  }
  if (/accessibility|辅助功能|ax_permission|permission_denied|not trusted/i.test(combined)) {
    return platform === "macos"
      ? "请在 macOS「系统设置 → 隐私与安全性 → 辅助功能 / 屏幕录制」中勾选 Herdr Pocket 与 OpenCU，授权后即可正常操控。"
      : "当前系统缺少桌面操控或录屏权限，请在系统安全设置中授予权限后重试。";
  }
  if (/screen.?record|屏幕录制/i.test(combined)) {
    return "请在 macOS「系统设置 → 隐私与安全性 → 屏幕录制」中开启授权，然后重启 Herdr Pocket 生效。";
  }
  if (/consent|授权窗口|agent.?desktop.*approv/i.test(combined)) {
    return "macOS 正在等待你在桌面弹窗中点击同意授权该应用加入虚拟桌面（系统安全机制不支持绕过弹窗自动点击同意）。";
  }
  if (/set_value|not\s+writable|cannot\s+set\s+value|no\s+(?:ax|accessibility|ui)\s+elements|empty\s+ax/i.test(combined)) {
    return OPENCU_SET_VALUE_VISUAL_HINT;
  }
  return undefined;
}

export type ComputerUseLogFn = (
  level: LogLevel,
  kind: string,
  msg: string,
  data?: Record<string, unknown>,
) => void;

export interface ComputerUsePortalSnapshot {
  sessionId: string;
  portalId: string;
  target: string;
  platform: ComputerUsePlatform;
  mode: ComputerUseMode;
  ownership: ComputerUseOwnership;
  agentKey?: string;
  targetApp?: string;
  windowId?: string;
  displayId?: string;
  androidSerial?: string;
  statusText?: string;
  handoffReason?: string;
  stopCode?: "STOPPED_BY_PERSON" | "USER_STOPPED";
  consentPending?: PortalComputerUseState["consentPending"];
  cursor?: BrowserCursorOverlay;
  upstreamVersion: string;
  upstreamRepoUrl: string;
  createdAt: number;
  updatedAt: number;
}

export interface ComputerUseFrameEvent {
  mime: "image/jpeg" | "image/png" | "image/webp";
  data: string;
  rawBytes?: Buffer;
  width: number;
  height: number;
  at: number;
}

export interface ComputerUseEngineHooks {
  onSessionChanged?: (snapshot: ComputerUsePortalSnapshot) => void;
  onSessionFrame?: (sessionId: string, frame: ComputerUseFrameEvent) => void;
  onSessionActionCompleted?: (
    sessionId: string,
    info: { tool: string; hadScreenshot: boolean; at: number },
  ) => void;
  onSessionClosed?: (sessionId: string) => void;
}

export interface McpNotificationEvent {
  method: string;
  params?: Record<string, unknown>;
}

export interface SpawnOpenCuContext {
  sessionId: string;
  target: string;
  platform: ComputerUsePlatform;
  androidSerial?: string;
  installation: OpenCuInstallation;
  env: NodeJS.ProcessEnv;
}

export interface ComputerUseEngineOptions {
  runtimeDeps?: ComputerUseRuntimeDeps;
  spawnOpenCu?: (ctx: SpawnOpenCuContext) => ChildProcess | Promise<ChildProcess>;
  execAdbRaw?: (
    cmd: string,
    args: string[],
    timeoutMs?: number,
    env?: NodeJS.ProcessEnv,
  ) => Promise<{ code: number | null; stdout: Buffer; stderr: string }>;
  execBin?: RuntimeExecFn;
  defaultCallTimeoutMs?: number;
  /** Test-only flag permitting short call timeouts below the production 135s floor. */
  allowShortTimeoutForTest?: boolean;
  /** EOF wait window before SIGTERM on child teardown (default 35,000 ms per OpenCU retire contract). */
  closeChildTimeoutMs?: number;
  /** Readiness timeout when waiting for macOS OPENCU_EVENT_SOCK bind() completion (default 2,000 ms). */
  macEventSockReadyTimeoutMs?: number;
  /** Optional resolver returning real macOS CGDisplay bounds for `display:<cgDisplayID>` cursor normalization. */
  resolveDisplayBounds?: (
    displayId: string,
  ) =>
    | Promise<{ x: number; y: number; width: number; height: number } | null>
    | { x: number; y: number; width: number; height: number }
    | null;
  idleGcMs?: number;
  enableMacEventSock?: boolean;
  onLog?: ComputerUseLogFn;
}

export interface OpenCuCompanionEvent {
  v?: number;
  ts?: number;
  coordSpace?: string;
  agentId?: string;
  agentName?: string;
  agentColor?: string;
  slot?: number;
  event: string;
  app?: { pid?: number; bundleId?: string; name?: string };
  window?: { id?: number; x: number; y: number; width: number; height: number };
  display?: { id?: number; x: number; y: number; width: number; height: number };
  action?: {
    kind?: string;
    point?: { x: number; y: number };
    from?: { x: number; y: number };
    to?: { x: number; y: number };
    progress?: number;
  };
}

interface PendingMcpCall {
  id: number;
  method: string;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

interface ElementBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface CuSession {
  sessionId: string;
  sessionKey: string;
  portalId: string;
  target: string;
  platform: ComputerUsePlatform;
  mode: ComputerUseMode;
  ownership: ComputerUseOwnership;
  agentKey?: string;
  targetApp?: string;
  /** Last successful explicit app binding. Companion events are telemetry only. */
  lastApp?: string;
  /** Known normalized aliases (localized appName / bundleId) of the currently bound app. */
  boundAppAliases: Set<string>;
  browserStateDigest?: string;
  windowId?: string;
  windowBounds?: { x: number; y: number; width: number; height: number };
  /** Last known non-empty window bounds preserved across transient missing-bounds frames. */
  lastWindowBounds?: { x: number; y: number; width: number; height: number };
  displayId?: string;
  displayBounds?: { x: number; y: number; width: number; height: number };
  androidSerial?: string;
  androidScreen?: { width: number; height: number; imageWidth?: number; imageHeight?: number };
  androidScreenshotDims?: { width: number; height: number };
  androidDragStart?: { x: number; y: number; at: number };
  androidDragSwiped?: boolean;
  androidLastPointer?: { x: number; y: number };
  androidElements: Map<number, ElementBox>;
  lastObservedImageDims?: { width: number; height: number };
  statusText?: string;
  handoffReason?: string;
  stopCode?: "STOPPED_BY_PERSON" | "USER_STOPPED";
  consentPending?: PortalComputerUseState["consentPending"];
  cursor?: BrowserCursorOverlay;
  lastFrame?: ComputerUseFrameEvent;
  needsObservation: boolean;
  stoppedPermanent: boolean;
  closing: boolean;
  child: ChildProcess | null;
  stdoutRl: ReadlineInterface | null;
  mcpInitialized: boolean;
  installedVersion?: string;
  serverInstructions?: string;
  cachedTools?: Array<Record<string, unknown>>;
  nextRpcId: number;
  pendingCalls: Map<number, PendingMcpCall>;
  queue: Promise<void>;
  eventSockPath?: string;
  eventSockHelper?: ChildProcess | null;
  eventSockRl?: ReadlineInterface | null;
  notificationListeners: Set<(ev: McpNotificationEvent) => void>;
  createdAt: number;
  updatedAt: number;
  lastActivityAt: number;
}

function forgetAppBinding(s: CuSession): void {
  s.lastApp = undefined;
  s.boundAppAliases.clear();
  s.browserStateDigest = undefined;
}

// ---------------------------------------------------------------------------
// Privacy-Safe Telemetry & Coordinate Normalization Helpers (Exported for Tests)
// ---------------------------------------------------------------------------

/**
 * Returns a fixed privacy-safe Chinese label for a Computer Use action.
 * NEVER includes typed text, values, keys, URLs, or passwords.
 */
export function sanitizeCuActionLabel(tool: string, args?: Record<string, unknown>): string {
  switch (tool) {
    case "click":
    case "tap": {
      const btn = typeof args?.mouse_button === "string" ? args.mouse_button.toLowerCase() : "";
      const cnt = Number(args?.click_count ?? 1);
      if (btn === "right" || btn === "r") return "右键点击";
      if (cnt >= 2) return "双击控件";
      return "点击控件";
    }
    case "drag":
    case "swipe":
      return "拖拽滑动";
    case "type_text":
    case "input_text":
      return "输入文本";
    case "paste":
      return "粘贴内容";
    case "press_key":
    case "key":
      return "发送快捷键";
    case "scroll":
      return "滚动页面";
    case "set_value":
      return "设置控件值";
    case "select_text":
      return "选中文本";
    case "perform_secondary_action":
      return "执行辅助操作";
    case "activate_app":
      return "切换应用窗口";
    case "get_app_state":
    case "get_screen_state":
    case "observe":
      return "读取界面状态";
    case "list_apps":
      return "列出运行应用";
    case "run_actions":
      return "执行批量操作";
    case "agent_desktop": {
      const act = typeof args?.action === "string" ? args.action : "";
      if (act === "start") return "启动虚拟桌面";
      if (act === "stop") return "关闭虚拟桌面";
      return "检查虚拟桌面";
    }
    case "handoff":
      return "等待人工接管";
    default:
      return "执行桌面操作";
  }
}

function clampNorm1000(v: number): number {
  if (!Number.isFinite(v)) return 500;
  return Math.max(0, Math.min(1000, Math.round(v * 10) / 10));
}

/**
 * Normalizes a coordinate (and optional origin/box) into the DPI-agnostic `0..1000`
 * viewport coordinate space (`viewportW: 1000, viewportH: 1000`).
 */
export function normalizeCuCursor(input: {
  x: number;
  y: number;
  fromX?: number;
  fromY?: number;
  box?: ElementBox;
  originX?: number;
  originY?: number;
  refWidth: number;
  refHeight: number;
  op: string;
  label?: string;
  at?: number;
}): BrowserCursorOverlay | undefined {
  if (!Number.isFinite(input.x) || !Number.isFinite(input.y)) return undefined;
  const refW = Number.isFinite(input.refWidth) && input.refWidth > 0 ? input.refWidth : 1000;
  const refH = Number.isFinite(input.refHeight) && input.refHeight > 0 ? input.refHeight : 1000;
  const ox = Number.isFinite(input.originX) ? input.originX! : 0;
  const oy = Number.isFinite(input.originY) ? input.originY! : 0;

  const nx = clampNorm1000(((input.x - ox) / refW) * 1000);
  const ny = clampNorm1000(((input.y - oy) / refH) * 1000);

  let fromX: number | undefined;
  let fromY: number | undefined;
  if (typeof input.fromX === "number" && typeof input.fromY === "number" && Number.isFinite(input.fromX) && Number.isFinite(input.fromY)) {
    fromX = clampNorm1000(((input.fromX - ox) / refW) * 1000);
    fromY = clampNorm1000(((input.fromY - oy) / refH) * 1000);
  }

  let box: BrowserCursorOverlay["box"];
  if (
    input.box &&
    Number.isFinite(input.box.x) &&
    Number.isFinite(input.box.y) &&
    Number.isFinite(input.box.width) &&
    Number.isFinite(input.box.height) &&
    input.box.width > 0 &&
    input.box.height > 0
  ) {
    box = {
      x: clampNorm1000(((input.box.x - ox) / refW) * 1000),
      y: clampNorm1000(((input.box.y - oy) / refH) * 1000),
      width: clampNorm1000((input.box.width / refW) * 1000),
      height: clampNorm1000((input.box.height / refH) * 1000),
    };
  }

  return {
    x: nx,
    y: ny,
    ...(fromX !== undefined && fromY !== undefined ? { fromX, fromY } : {}),
    viewportW: 1000,
    viewportH: 1000,
    ...(box ? { box } : {}),
    op: input.op,
    label: input.label || sanitizeCuActionLabel(input.op),
    at: input.at ?? Date.now(),
  };
}

const OPENCU_AGENT_COLOR_PALETTE = [
  "#F472B6", // Herdr pink
  "#38BDF8", // Sky cyan
  "#A78BFA", // Soft violet
  "#34D399", // Emerald
  "#FBBF24", // Amber
  "#FB7185", // Rose coral
  "#818CF8", // Indigo
  "#2DD4BF", // Teal
] as const;

/**
 * Computes a dynamic per-agent `OPENCU_AGENT_NAME` and deterministic distinct
 * `OPENCU_AGENT_COLOR` so concurrent multi-agent sessions display distinct cursors
 * in OpenCU v0.9.2 overlays.
 */
export function resolveOpenCuAgentIdentity(
  agentKey: string | undefined,
  sessionId: string,
): { agentId: string; agentName: string; agentColor: string } {
  const cleanKey = agentKey?.trim();
  const agentId = cleanKey || sessionId;
  let shortLabel = sessionId.replace(/^cu-/, "").slice(0, 8) || "agent";
  if (cleanKey) {
    const afterSlash = cleanKey.includes("/") ? cleanKey.slice(cleanKey.lastIndexOf("/") + 1) : cleanKey;
    const afterColon = afterSlash.includes(":") ? afterSlash.slice(afterSlash.lastIndexOf(":") + 1) : afterSlash;
    const cleaned = afterColon.replace(/[^a-zA-Z0-9._-]/g, "").slice(0, 20);
    if (cleaned) shortLabel = cleaned;
  }
  // Deterministic FNV-1a 32-bit hash over agentId
  let h = 0x811c9dc5;
  for (let i = 0; i < agentId.length; i += 1) {
    h ^= agentId.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  const agentColor = OPENCU_AGENT_COLOR_PALETTE[h % OPENCU_AGENT_COLOR_PALETTE.length]!;
  return {
    agentId,
    agentName: `Herdr · ${shortLabel}`,
    agentColor,
  };
}

/**
 * Parses an OpenCU macOS `CompanionEventPayload` (`OPENCU_EVENT_SOCK`) into a
 * normalized `0..1000` cursor overlay (privacy-safe by construction).
 *
 * When `referenceBounds` is supplied (e.g. macOS `agent-desktop` full virtual display
 * `CGDisplayBounds`), coordinates are normalized against the full captured display instead
 * of the individual window frame so non-maximized windows do not offset the cursor.
 */
export function parseOpenCuCompanionCursor(
  ev: OpenCuCompanionEvent,
  referenceBounds?: { x: number; y: number; width: number; height: number },
): BrowserCursorOverlay | undefined {
  const ref =
    referenceBounds && referenceBounds.width > 0 && referenceBounds.height > 0
      ? referenceBounds
      : ev.window && ev.window.width > 0 && ev.window.height > 0
        ? ev.window
        : undefined;
  const act = ev.action;
  if (!ref || !act) return undefined;
  const pt = act.point ?? act.to ?? act.from;
  if (!pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.y)) return undefined;
  const op = act.kind || "click";
  return normalizeCuCursor({
    x: pt.x,
    y: pt.y,
    ...(act.from ? { fromX: act.from.x, fromY: act.from.y } : {}),
    originX: ref.x,
    originY: ref.y,
    refWidth: ref.width,
    refHeight: ref.height,
    op,
    label: sanitizeCuActionLabel(op),
    at: typeof ev.ts === "number" && Number.isFinite(ev.ts) ? ev.ts : Date.now(),
  });
}

function parseBoundsLike(raw: unknown): ElementBox | null {
  if (!raw) return null;
  if (Array.isArray(raw) && raw.length >= 4) {
    const [a, b, c, d] = raw.map(Number);
    if ([a, b, c, d].every(Number.isFinite)) {
      // Android bounds are typically [left, top, right, bottom]
      if (c! > a! && d! > b!) {
        return { x: a!, y: b!, width: c! - a!, height: d! - b! };
      }
      if (c! > 0 && d! > 0) {
        return { x: a!, y: b!, width: c!, height: d! };
      }
    }
    return null;
  }
  if (typeof raw === "object") {
    const o = raw as Record<string, unknown>;
    const left = Number(o.left);
    const top = Number(o.top);
    const right = Number(o.right);
    const bottom = Number(o.bottom);
    if ([left, top, right, bottom].every(Number.isFinite) && right > left && bottom > top) {
      return { x: left, y: top, width: right - left, height: bottom - top };
    }
    const x = Number(o.x);
    const y = Number(o.y);
    const width = Number(o.width ?? o.w);
    const height = Number(o.height ?? o.h);
    if ([x, y, width, height].every(Number.isFinite) && width > 0 && height > 0) {
      return { x, y, width, height };
    }
  }
  return null;
}

/**
 * Extracts Android physical screen dimensions (`_meta["opencu/screen"]`), scaled screenshot
 * dimensions (`_meta["opencu/screenshot"]`), and indexed element bounds (`_meta["opencu/elements"]`).
 *
 * IMPORTANT: NEVER overwrites physical `screen` dimensions with scaled JPEG `_meta["opencu/screenshot"]`
 * dimensions — ADB `input tap`/`swipe` requires physical screen coordinates!
 */
export function extractAndroidMetaGeometry(meta: Record<string, unknown> | undefined): {
  screen?: { width: number; height: number; imageWidth?: number; imageHeight?: number };
  screenshot?: { width: number; height: number };
  elements: Map<number, ElementBox>;
  displayId?: string;
} {
  const elements = new Map<number, ElementBox>();
  if (!meta || typeof meta !== "object") return { elements };

  let screen: { width: number; height: number; imageWidth?: number; imageHeight?: number } | undefined;
  const rawScreen = meta["opencu/screen"];
  if (rawScreen && typeof rawScreen === "object") {
    const s = rawScreen as Record<string, unknown>;
    const width = Number(s.width ?? s.screenWidth ?? s.w);
    const height = Number(s.height ?? s.screenHeight ?? s.h);
    if (Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0) {
      const iw = Number(s.imageWidth ?? s.screenshotWidth);
      const ih = Number(s.imageHeight ?? s.screenshotHeight);
      screen = {
        width,
        height,
        ...(Number.isFinite(iw) && iw > 0 ? { imageWidth: iw } : {}),
        ...(Number.isFinite(ih) && ih > 0 ? { imageHeight: ih } : {}),
      };
    }
  }

  let displayId: string | undefined;
  let screenshot: { width: number; height: number } | undefined;
  const rawShot = meta["opencu/screenshot"];
  if (rawShot && typeof rawShot === "object") {
    const sh = rawShot as Record<string, unknown>;
    if (sh.display !== undefined && sh.display !== null) {
      displayId = String(sh.display);
    }
    const sw = Number(sh.width);
    const shh = Number(sh.height);
    if (Number.isFinite(sw) && sw > 0 && Number.isFinite(shh) && shh > 0) {
      screenshot = { width: sw, height: shh };
      if (screen) {
        screen.imageWidth = sw;
        screen.imageHeight = shh;
      }
    }
  }

  const rawElems = meta["opencu/elements"];
  if (Array.isArray(rawElems)) {
    for (let i = 0; i < rawElems.length; i += 1) {
      const entry = rawElems[i];
      if (!entry || typeof entry !== "object") continue;
      const obj = entry as Record<string, unknown>;
      const idx = Number.isInteger(Number(obj.index)) ? Number(obj.index) : i + 1;
      const box = parseBoundsLike(obj.bounds ?? obj.rect ?? obj.frame ?? obj);
      if (box) elements.set(idx, box);
    }
  } else if (rawElems && typeof rawElems === "object") {
    for (const [k, v] of Object.entries(rawElems as Record<string, unknown>)) {
      const idx = Number(k);
      if (!Number.isInteger(idx)) continue;
      const obj = v && typeof v === "object" ? (v as Record<string, unknown>) : null;
      const box = parseBoundsLike(obj?.bounds ?? obj?.rect ?? obj?.frame ?? v);
      if (box) elements.set(idx, box);
    }
  }

  return {
    ...(screen ? { screen } : {}),
    ...(screenshot ? { screenshot } : {}),
    elements,
    ...(displayId ? { displayId } : {}),
  };
}

/**
 * Computes a normalized `0..1000` cursor overlay for an Android element index
 * using `_meta["opencu/elements"]` and `_meta["opencu/screen"]`.
 */
export function synthesizeAndroidElementCursor(opts: {
  elementIndex: number;
  elements: ReadonlyMap<number, ElementBox>;
  screen?: { width: number; height: number };
  tool: string;
  args?: Record<string, unknown>;
  at?: number;
}): BrowserCursorOverlay | undefined {
  const box = opts.elements.get(opts.elementIndex);
  if (!box) return undefined;
  const refW = opts.screen?.width ?? 1080;
  const refH = opts.screen?.height ?? 2400;
  return normalizeCuCursor({
    x: box.x + box.width / 2,
    y: box.y + box.height / 2,
    box,
    refWidth: refW,
    refHeight: refH,
    op: opts.tool,
    label: sanitizeCuActionLabel(opts.tool, opts.args),
    at: opts.at,
  });
}

export function detectImageDimensions(buf: Buffer, mime = ""): { width: number; height: number } | null {
  // PNG header: 8-byte signature + IHDR length(4) + "IHDR"(4) + width(4 BE) + height(4 BE)
  if (buf.byteLength >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    const w = buf.readUInt32BE(16);
    const h = buf.readUInt32BE(20);
    if (w > 0 && h > 0 && w < 16384 && h < 16384) return { width: w, height: h };
  }
  // JPEG SOF0/SOF2 marker scan
  if ((!mime || mime.includes("jpeg") || mime.includes("jpg")) && buf.byteLength >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.byteLength) {
      if (buf[i] !== 0xff) {
        i += 1;
        continue;
      }
      const marker = buf[i + 1]!;
      if (marker === 0xd9 || marker === 0xda) break;
      const len = buf.readUInt16BE(i + 2);
      if (len < 2) break;
      if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
        const h = buf.readUInt16BE(i + 5);
        const w = buf.readUInt16BE(i + 7);
        if (w > 0 && h > 0 && w < 16384 && h < 16384) return { width: w, height: h };
      }
      i += 2 + len;
    }
  }
  return null;
}

function extractMetaCodeValue(raw: unknown): string | undefined {
  if (typeof raw === "string" && raw.trim()) return raw.trim();
  if (raw === true) return "STOPPED_BY_PERSON";
  if (raw && typeof raw === "object") {
    const o = raw as Record<string, unknown>;
    const candidate = o.code ?? o.stopCode ?? o.error ?? o.reason;
    if (typeof candidate === "string" && /^[A-Z][A-Z0-9_]+$/.test(candidate.trim())) {
      return candidate.trim();
    }
    if (o.stopped === true) return "STOPPED_BY_PERSON";
  }
  return undefined;
}

/**
 * Extracts structured OpenCU error/stop codes safely:
 * - Always respects explicit `_meta["opencu/stop"]` and `_meta["opencu/error"]`.
 * - ONLY inspects text content when `isError === true`, constrained to line-start `^([A-Z][A-Z0-9_]+):`.
 * - NEVER scans normal (`isError: false`) tool output text so reading logs/READMEs containing
 *   `STOPPED_BY_PERSON` or `PERSON_ACTIVE` can never trigger a false kill-switch latch or handoff.
 */
export function detectErrorCodeFromContent(
  meta: Record<string, unknown> | undefined,
  content: Array<{ type: string; text?: string }> | undefined,
  isError: boolean,
): { code?: string; message?: string; fromMetaStop?: boolean } {
  const textItems = (content ?? [])
    .filter((c) => c.type === "text" && typeof c.text === "string")
    .map((c) => c.text!);
  const textCombined = textItems.join("\n").trim();

  const metaStop = extractMetaCodeValue(meta?.["opencu/stop"]);
  if (metaStop) {
    const rawStopObj = meta?.["opencu/stop"];
    const stopMsg =
      rawStopObj && typeof rawStopObj === "object" && typeof (rawStopObj as { message?: unknown }).message === "string"
        ? (rawStopObj as { message: string }).message.trim()
        : undefined;
    return { code: metaStop, message: stopMsg || textCombined || metaStop, fromMetaStop: true };
  }

  const metaErr = extractMetaCodeValue(meta?.["opencu/error"]);
  if (metaErr) {
    return { code: metaErr, message: textCombined || metaErr };
  }

  if (isError) {
    for (const itemText of textItems) {
      const m = /^([A-Z][A-Z0-9_]+):/.exec(itemText.trim());
      if (m?.[1]) {
        return { code: m[1], message: textCombined };
      }
    }
    const combinedMatch = /^([A-Z][A-Z0-9_]+):/.exec(textCombined);
    return {
      code: combinedMatch?.[1] || "TOOL_ERROR",
      message: textCombined || "Computer Use tool returned an error",
    };
  }

  return {};
}

/**
 * Extracts `displayID` / `displayId` / `agentDisplayID` from `agent_desktop start`
 * JSON tool responses first, with a quote-aware fallback regex.
 */
export function extractDisplayIdFromToolContent(
  content: Array<{ type: string; text?: string }> | undefined,
  meta?: Record<string, unknown>,
): string | undefined {
  if (meta) {
    if (meta["opencu/displayId"] !== undefined && meta["opencu/displayId"] !== null) {
      const s = String(meta["opencu/displayId"]).trim();
      if (/^\d+$/.test(s)) return s;
    }
    if (meta["opencu/display"] && typeof meta["opencu/display"] === "object") {
      const d = meta["opencu/display"] as Record<string, unknown>;
      const val = d.id ?? d.displayID ?? d.displayId;
      if (val !== undefined && val !== null && /^\d+$/.test(String(val).trim())) return String(val).trim();
    }
    if (meta["opencu/agentDesktop"] && typeof meta["opencu/agentDesktop"] === "object") {
      const ad = meta["opencu/agentDesktop"] as Record<string, unknown>;
      const val = ad.displayID ?? ad.displayId ?? ad.agentDisplayID ?? ad.agentDisplayId;
      if (val !== undefined && val !== null && /^\d+$/.test(String(val).trim())) return String(val).trim();
    }
  }

  const texts = (content ?? [])
    .filter((c) => c.type === "text" && typeof c.text === "string")
    .map((c) => c.text!.trim())
    .filter(Boolean);

  for (const t of texts) {
    try {
      const parsed = JSON.parse(t) as Record<string, unknown>;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const direct =
          parsed.displayID ??
          parsed.displayId ??
          parsed.agentDisplayID ??
          parsed.agentDisplayId ??
          parsed.display_id ??
          (parsed.display && typeof parsed.display === "object"
            ? (parsed.display as Record<string, unknown>).id ??
              (parsed.display as Record<string, unknown>).displayID ??
              (parsed.display as Record<string, unknown>).displayId
            : undefined);
        if (direct !== undefined && direct !== null && /^\d+$/.test(String(direct).trim())) {
          return String(direct).trim();
        }
      }
    } catch {
      // Fall through to quote-aware regex
    }
  }

  const combined = texts.join("\n");
  const dm = /["']?(?:agent)?display(?:ID|Id|_id|\s+id)?["']?\s*[:=]\s*["']?(\d+)["']?/i.exec(combined);
  return dm?.[1];
}

function extractDisplayBoundsFromToolContent(
  content: Array<{ type: string; text?: string }> | undefined,
  meta?: Record<string, unknown>,
): { x: number; y: number; width: number; height: number } | undefined {
  if (meta) {
    const fromDisp = meta["opencu/display"];
    if (fromDisp && typeof fromDisp === "object") {
      const d = fromDisp as Record<string, unknown>;
      const b = parseBoundsLike(d.displayFrame ?? d.bounds ?? d.frame ?? d);
      if (b) return b;
    }
    const fromAd = meta["opencu/agentDesktop"];
    if (fromAd && typeof fromAd === "object") {
      const ad = fromAd as Record<string, unknown>;
      const b = parseBoundsLike(ad.displayFrame ?? ad.displayBounds ?? ad.bounds ?? ad.frame);
      if (b) return b;
    }
  }
  for (const item of content ?? []) {
    if (item.type !== "text" || typeof item.text !== "string") continue;
    try {
      const parsed = JSON.parse(item.text.trim()) as Record<string, unknown>;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const b = parseBoundsLike(parsed.displayFrame ?? parsed.displayBounds ?? parsed.bounds ?? parsed.frame);
        if (b) return b;
      }
    } catch {
      // ignore non-JSON
    }
  }
  return undefined;
}

function extractWindowIdFromToolContent(
  content: Array<{ type: string; text?: string }> | undefined,
  meta?: Record<string, unknown>,
): string | undefined {
  const normalizeWid = (val: unknown): string | undefined => {
    if (val === undefined || val === null) return undefined;
    const str = String(val).trim();
    return str && /^(?:display:\d+|\d+)$/.test(str) ? str : undefined;
  };
  if (meta) {
    const fromAd = meta["opencu/agentDesktop"];
    if (fromAd && typeof fromAd === "object") {
      const ad = fromAd as Record<string, unknown>;
      const w = normalizeWid(ad.windowID ?? ad.windowId ?? ad.window_id);
      if (w) return w;
    }
    const fromWin = meta["opencu/window"];
    if (fromWin && typeof fromWin === "object") {
      const w = normalizeWid((fromWin as Record<string, unknown>).id ?? (fromWin as Record<string, unknown>).windowID);
      if (w) return w;
    }
  }
  for (const item of content ?? []) {
    if (item.type !== "text" || typeof item.text !== "string") continue;
    try {
      const parsed = JSON.parse(item.text.trim()) as Record<string, unknown>;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const w = normalizeWid(parsed.windowID ?? parsed.windowId ?? parsed.window_id);
        if (w) return w;
      }
    } catch {
      // ignore non-JSON
    }
  }
  return undefined;
}

function extractAgentDesktopRunningState(
  content: Array<{ type: string; text?: string }> | undefined,
  meta?: Record<string, unknown>,
): boolean | undefined {
  const readFlag = (obj: Record<string, unknown>): boolean | undefined => {
    for (const key of ["running", "active", "enabled", "started"] as const) {
      if (typeof obj[key] === "boolean") return obj[key] as boolean;
    }
    if (typeof obj.status === "string") {
      const low = obj.status.trim().toLowerCase();
      if (low === "running" || low === "active" || low === "ready") return true;
      if (low === "stopped" || low === "inactive" || low === "not_running" || low === "idle") return false;
    }
    return undefined;
  };
  if (meta?.["opencu/agentDesktop"] && typeof meta["opencu/agentDesktop"] === "object") {
    const flag = readFlag(meta["opencu/agentDesktop"] as Record<string, unknown>);
    if (flag !== undefined) return flag;
  }
  for (const item of content ?? []) {
    if (item.type !== "text" || typeof item.text !== "string") continue;
    const trimmed = item.text.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const flag = readFlag(parsed);
        if (flag !== undefined) return flag;
      }
    } catch {
      if (/\b(?:not\s+running|inactive|stopped)\b/i.test(trimmed)) return false;
      if (/\b(?:running|active)\b/i.test(trimmed)) return true;
    }
  }
  return undefined;
}

/**
 * Extracts `consentPending` from `_meta["opencu/agentDesktop"]`.
 * Returns:
 * - `PortalComputerUseState["consentPending"]` when consent is pending
 * - `null` when explicitly cleared (consent no longer pending / desktop active or stopped)
 * - `undefined` when `_meta["opencu/agentDesktop"]` is absent or makes no consent assertion
 */
export function extractConsentPendingFromMeta(
  meta: Record<string, unknown> | undefined,
  fallbackApp?: string,
): PortalComputerUseState["consentPending"] | null | undefined {
  if (!meta || typeof meta !== "object") return undefined;
  const rawAd = meta["opencu/agentDesktop"];
  if (!rawAd || typeof rawAd !== "object") return undefined;
  const ad = rawAd as Record<string, unknown>;

  if (ad.consentPending === false || ad.consentPending === null || ad.consent === null) {
    return null;
  }
  const rawConsentObj =
    ad.consentPending && typeof ad.consentPending === "object"
      ? (ad.consentPending as Record<string, unknown>)
      : ad.consent && typeof ad.consent === "object"
        ? (ad.consent as Record<string, unknown>)
        : ad.consentPending === true || ad.state === "consent_pending" || ad.status === "consent_pending"
          ? ad
          : null;

  if (rawConsentObj) {
    if (rawConsentObj.pending === false) return null;
    const now = Date.now();
    const rawExp = Number(rawConsentObj.expiresAt ?? rawConsentObj.deadline ?? rawConsentObj.deadlineMs);
    const rawTtl = Number(rawConsentObj.timeoutMs ?? rawConsentObj.ttlMs ?? 60_000);
    const app =
      (typeof rawConsentObj.app === "string" && rawConsentObj.app.trim()) ||
      (typeof ad.app === "string" && ad.app.trim()) ||
      fallbackApp ||
      "桌面应用";
    const windowTitle =
      (typeof rawConsentObj.windowTitle === "string" && rawConsentObj.windowTitle.trim()) ||
      (typeof ad.windowTitle === "string" && ad.windowTitle.trim()) ||
      undefined;
    return {
      app,
      ...(windowTitle ? { windowTitle } : {}),
      requiresMove: Boolean(rawConsentObj.requiresMove ?? ad.requiresMove ?? true),
      expiresAt:
        Number.isFinite(rawExp) && rawExp > 0
          ? rawExp
          : now + (Number.isFinite(rawTtl) && rawTtl > 0 ? rawTtl : 60_000),
    };
  }

  if (ad.state === "active" || ad.status === "active" || ad.running === false || ad.active === false) {
    return null;
  }
  return undefined;
}

function parseAdbWmSizeOutput(stdout: string): { width: number; height: number } | null {
  let override: { width: number; height: number } | null = null;
  let physical: { width: number; height: number } | null = null;
  for (const line of stdout.split(/\r?\n/)) {
    const om = /Override size:\s*(\d+)x(\d+)/i.exec(line);
    if (om) override = { width: Number(om[1]), height: Number(om[2]) };
    const pm = /Physical size:\s*(\d+)x(\d+)/i.exec(line);
    if (pm) physical = { width: Number(pm[1]), height: Number(pm[2]) };
  }
  const chosen = override ?? physical;
  return chosen && chosen.width > 0 && chosen.height > 0 ? chosen : null;
}

const FATAL_STDERR_LINE_RE = /^(DEVICE_UNAVAILABLE|UNSUPPORTED_PLATFORM|UNSAFE_ENGINE_JAR|ENGINE_START_FAILED)\s*:\s*(.*)$/;

function execRawBuffer(
  cmd: string,
  args: string[],
  timeoutMs = 5_000,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ code: number | null; stdout: Buffer; stderr: string }> {
  return new Promise((resolvePromise) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true, env });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let settled = false;
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise({
        code,
        stdout: Buffer.concat(outChunks),
        stderr: Buffer.concat(errChunks).toString("utf8"),
      });
    };
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      finish(-1);
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.on("data", (c: Buffer) => outChunks.push(c));
    child.stderr?.on("data", (c: Buffer) => errChunks.push(c));
    child.on("error", () => finish(-1));
    child.on("close", (code) => finish(code));
  });
}

function mapKeyToAndroidKeyevent(key: string): string | null {
  const lower = key.trim().toLowerCase();
  const map: Record<string, string> = {
    enter: "66",
    return: "66",
    backspace: "67",
    delete: "112",
    escape: "111",
    esc: "111",
    tab: "61",
    space: "62",
    " ": "62",
    home: "3",
    back: "4",
    arrowup: "19",
    up: "19",
    arrowdown: "20",
    down: "20",
    arrowleft: "21",
    left: "21",
    arrowright: "22",
    right: "22",
    volumeup: "24",
    volumedown: "25",
  };
  return map[lower] ?? null;
}

function escapeAndroidInputText(text: string): string {
  // Android `input text` treats %s as space and shell-interprets special chars
  return text
    .replace(/\\/g, "\\\\")
    .replace(/ /g, "%s")
    .replace(/(["'`$&|;<>()!*?[\]{}~#])/g, "\\$1");
}

// ---------------------------------------------------------------------------
// ComputerUseEngine
// ---------------------------------------------------------------------------

export class ComputerUseEngine {
  private readonly opts: ComputerUseEngineOptions;
  private readonly sessions = new Map<string, CuSession>();
  private readonly sessionsById = new Map<string, CuSession>();
  private readonly activeAppOwners = new Map<string, string>(); // `${target}|${appLower}` -> sessionId
  private readonly activeDesktopOwners = new Map<string, string>(); // target -> sessionId
  private readonly appAliasGroups = new Map<string, Set<string>>(); // normalized alias -> equivalence group
  private hooks: ComputerUseEngineHooks = {};
  private logger: ComputerUseLogFn | null;
  private idleTimer: NodeJS.Timeout | null = null;

  constructor(opts: ComputerUseEngineOptions = {}) {
    this.opts = opts;
    this.logger = opts.onLog ?? null;
    const gcMs = Math.max(500, opts.idleGcMs ?? DEFAULT_CU_IDLE_GC_MS);
    const interval = Math.max(250, Math.min(30_000, Math.floor(gcMs / 2)));
    this.idleTimer = setInterval(() => {
      void this.reapIdleSessions();
    }, interval);
    this.idleTimer.unref?.();
  }

  setHooks(hooks: ComputerUseEngineHooks): void {
    this.hooks = hooks;
  }

  setResolveDisplayBounds(fn: ComputerUseEngineOptions["resolveDisplayBounds"]): void {
    this.opts.resolveDisplayBounds = fn;
  }

  setLogger(fn: ComputerUseLogFn | null): void {
    this.logger = fn;
  }

  hasLogger(): boolean {
    return Boolean(this.logger);
  }

  private log(level: LogLevel, kind: string, msg: string, data?: Record<string, unknown>): void {
    this.logger?.(level, kind, msg, data);
  }

  private resolveCallTimeoutMs(requested?: number): number {
    const configuredDefault = this.opts.defaultCallTimeoutMs ?? MIN_CU_CALL_TIMEOUT_MS;
    if (this.opts.allowShortTimeoutForTest) {
      return Math.max(50, requested ?? configuredDefault);
    }
    return Math.max(MIN_CU_CALL_TIMEOUT_MS, requested ?? configuredDefault);
  }

  private makeSessionKey(agentKey: string | undefined, target: string): string {
    return JSON.stringify([agentKey?.trim() || null, target]);
  }

  private normalizeTarget(rawTarget?: string): { target: string; platform: ComputerUsePlatform; androidSerial?: string } {
    const trimmed = rawTarget?.trim();
    if (!trimmed || trimmed === "host") {
      return { target: "host", platform: resolveHostPlatform(this.opts.runtimeDeps?.platform) };
    }
    if (trimmed.startsWith("android:")) {
      const serial = trimmed.slice(8).trim();
      if (!serial) throw new Error("Android target 缺少设备序列号（格式：android:<serial>）");
      return { target: `android:${serial}`, platform: "android", androidSerial: serial };
    }
    throw new Error(`不支持的 Computer Use 目标 "${trimmed}"（应为 host 或 android:<serial>）`);
  }

  private recordKnownAppAliases(s: CuSession | null, aliases: Array<string | undefined>): void {
    const keys = aliases.map((a) => normalizeAppAliasKey(a)).filter(Boolean);
    if (keys.length === 0) return;
    let merged = new Set<string>(keys);
    for (const k of keys) {
      const existing = this.appAliasGroups.get(k);
      if (existing) {
        for (const item of existing) merged.add(item);
      }
    }
    for (const k of merged) {
      this.appAliasGroups.set(k, merged);
    }
    if (s) {
      const lastKey = normalizeAppAliasKey(s.lastApp);
      const matchesBound =
        (lastKey && merged.has(lastKey)) ||
        [...s.boundAppAliases].some((bk) => merged.has(bk));
      if (matchesBound) {
        for (const k of merged) s.boundAppAliases.add(k);
      }
    }
  }

  private isSameBoundApp(s: CuSession, candidateApp: string | undefined): boolean {
    const candKey = normalizeAppAliasKey(candidateApp);
    if (!candKey) return false;
    const lastKey = normalizeAppAliasKey(s.lastApp);
    if (lastKey && candKey === lastKey) return true;
    if (s.boundAppAliases.has(candKey)) return true;
    if (lastKey) {
      const group = this.appAliasGroups.get(lastKey);
      if (group?.has(candKey)) return true;
    }
    return false;
  }

  private canonicalAppLockName(appArg: string): string {
    const key = normalizeAppAliasKey(appArg);
    const group = this.appAliasGroups.get(key);
    if (!group || group.size <= 1) return key;
    return [...group].sort()[0] ?? key;
  }

  private toSummary(s: CuSession): ComputerUseSessionSummary {
    return {
      sessionId: s.sessionId,
      portalId: s.portalId,
      target: s.target,
      platform: s.platform,
      mode: s.mode,
      ownership: s.ownership,
      ...(s.agentKey ? { agentKey: s.agentKey } : {}),
      ...(s.targetApp ? { targetApp: s.targetApp } : {}),
      ...(s.windowId ? { windowId: s.windowId } : {}),
      ...(s.displayId ? { displayId: s.displayId } : {}),
      ...(s.androidSerial ? { androidSerial: s.androidSerial } : {}),
      ...(s.statusText ? { statusText: s.statusText } : {}),
      ...(s.handoffReason ? { handoffReason: s.handoffReason } : {}),
      ...(s.stopCode ? { stopCode: s.stopCode } : {}),
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
    };
  }

  private toPortalSnapshot(s: CuSession): ComputerUsePortalSnapshot {
    return {
      sessionId: s.sessionId,
      portalId: s.portalId,
      target: s.target,
      platform: s.platform,
      mode: s.mode,
      ownership: s.ownership,
      ...(s.agentKey ? { agentKey: s.agentKey } : {}),
      ...(s.targetApp ? { targetApp: s.targetApp } : {}),
      ...(s.windowId ? { windowId: s.windowId } : {}),
      ...(s.displayId ? { displayId: s.displayId } : {}),
      ...(s.androidSerial ? { androidSerial: s.androidSerial } : {}),
      ...(s.statusText ? { statusText: s.statusText } : {}),
      ...(s.handoffReason ? { handoffReason: s.handoffReason } : {}),
      ...(s.stopCode ? { stopCode: s.stopCode } : {}),
      ...(s.consentPending ? { consentPending: s.consentPending } : {}),
      ...(s.cursor ? { cursor: s.cursor } : {}),
      upstreamVersion: s.installedVersion || OPENCU_UPSTREAM.version,
      upstreamRepoUrl: OPENCU_UPSTREAM.repoUrl,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
    };
  }

  private emitChanged(s: CuSession): void {
    s.updatedAt = Date.now();
    this.hooks.onSessionChanged?.(this.toPortalSnapshot(s));
  }

  activeSessionCount(): number {
    let count = 0;
    for (const s of this.sessionsById.values()) {
      if (!s.closing && !s.stoppedPermanent) count += 1;
    }
    return count;
  }

  listSessions(): ComputerUseSessionSummary[] {
    return [...this.sessionsById.values()].sort((a, b) => b.updatedAt - a.updatedAt).map((s) => this.toSummary(s));
  }

  getSession(sessionId: string): ComputerUseSessionSummary | null {
    const s = this.sessionsById.get(sessionId);
    return s ? this.toSummary(s) : null;
  }

  getSessionLastFrame(sessionId: string): ComputerUseFrameEvent | null {
    return this.sessionsById.get(sessionId)?.lastFrame ?? null;
  }

  async getStatus(opts?: { enabled: boolean; includeDevices?: boolean }): Promise<RpcResult<"cu.status">> {
    const platform = this.opts.runtimeDeps?.platform ?? process.platform;
    const arch = this.opts.runtimeDeps?.arch ?? process.arch;
    const caps = getHostPlatformCapabilities(platform, arch);
    const install = discoverOpenCuRuntime(this.opts.runtimeDeps, "launch");
    const adbBin = discoverAdbBinary(this.opts.runtimeDeps);
    let devices: RpcResult<"cu.status">["devices"];
    if (opts?.includeDevices) {
      const devRes = await listComputerUseDevices(this.opts.runtimeDeps);
      devices = [devRes.host, ...devRes.android];
    }
    const updateFields = computeOpenCuUpdateStatusFields({
      enabled: Boolean(opts?.enabled), installed: install.installed, version: install.version, source: install.source,
    });
    return {
      enabled: Boolean(opts?.enabled),
      installed: install.installed,
      desktopReady: install.desktopReady,
      androidReady: install.androidReady,
      ...(install.runtimeMode ? { runtimeMode: install.runtimeMode } : {}),
      platform: caps.platform, arch: caps.arch, supported: caps.supported,
      backgroundControlSupported: caps.backgroundControlSupported,
      agentDesktopSupported: caps.agentDesktopSupported,
      androidAdbAvailable: Boolean(adbBin),
      ...(install.version ? { version: install.version } : {}),
      ...updateFields,
      ...(install.installPath ? { installPath: install.installPath } : {}),
      source: install.source,
      upstream: this.opts.spawnOpenCu && !this.opts.runtimeDeps ? OPENCU_UPSTREAM : { ...OPENCU_UPSTREAM, version: install.version || OPENCU_VERSION },
      sessions: this.listSessions(),
      ...(devices ? { devices } : {}),
      ...(caps.note ? { note: caps.note } : {}),
    };
  }

  private getOrCreateSession(params: {
    sessionId?: string;
    target?: string;
    agentKey?: string;
  }): CuSession {
    const requestedId = params.sessionId?.trim();
    const byId = requestedId && this.sessionsById.get(requestedId);
    if (byId) {
      // Session-only callers may resume, but explicit scope must match the original binding.
      const owner = params.agentKey?.trim();
      if ((owner && owner !== byId.agentKey) ||
          (params.target?.trim() && this.normalizeTarget(params.target).target !== byId.target)) {
        throw Object.assign(new Error("该会话属于其他操作者或设备，请检查当前目标。"), { code: "forbidden" });
      }
      return byId;
    }

    const norm = this.normalizeTarget(params.target);
    const key = this.makeSessionKey(params.agentKey, norm.target);
    const existing = this.sessions.get(key);
    if (existing) return existing;

    const sessionId = requestedId || `cu-${randomBytes(4).toString("hex")}`;
    const now = Date.now();
    const defaultMode: ComputerUseMode = norm.platform === "macos" ? "background" : "foreground";

    const session: CuSession = {
      sessionId,
      sessionKey: key,
      portalId: `ptl-cu-${sessionId}`,
      target: norm.target,
      platform: norm.platform,
      mode: defaultMode,
      ownership: "agentWorking",
      ...(params.agentKey?.trim() ? { agentKey: params.agentKey.trim() } : {}),
      ...(norm.androidSerial ? { androidSerial: norm.androidSerial } : {}),
      boundAppAliases: new Set(),
      androidElements: new Map(),
      needsObservation: false,
      stoppedPermanent: false,
      closing: false,
      child: null,
      stdoutRl: null,
      mcpInitialized: false,
      nextRpcId: 1,
      pendingCalls: new Map(),
      queue: Promise.resolve(),
      notificationListeners: new Set(),
      createdAt: now,
      updatedAt: now,
      lastActivityAt: now,
    };
    this.sessions.set(key, session);
    this.sessionsById.set(sessionId, session);
    return session;
  }

  /**
   * Starts a zero-dep macOS AF_UNIX SOCK_DGRAM receiver for OpenCU's `OPENCU_EVENT_SOCK`
   * using python3 when available, awaiting `bind()` readiness before returning `sockPath`
   * so the initial `connected` datagram is never lost.
   */
  private async startMacEventSockListener(s: CuSession): Promise<string | undefined> {
    const plat = this.opts.runtimeDeps?.platform ?? process.platform;
    if (plat !== "darwin" || this.opts.enableMacEventSock === false) {
      return undefined;
    }
    if (this.opts.spawnOpenCu && this.opts.enableMacEventSock !== true) {
      return undefined;
    }
    try {
      const preferredDir = stateDir();
      mkdirSync(preferredDir, { recursive: true });
      let sockPath = join(preferredDir, `cu-ev-${s.sessionId}.sock`);
      // macOS sockaddr_un.sun_path limit is 104 bytes including NUL
      if (Buffer.byteLength(sockPath) >= 96) {
        sockPath = join(tmpdir(), `hp-cu-${s.sessionId}.sock`);
      }
      rmSync(sockPath, { force: true });

      const pyScript = [
        "import os, socket, sys",
        "p = sys.argv[1]",
        "try: os.unlink(p)",
        "except OSError: pass",
        "s = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)",
        "s.bind(p)",
        "os.chmod(p, 0o600)",
        "sys.stdout.write('__OPENCU_SOCK_READY__\\n')",
        "sys.stdout.flush()",
        "try:",
        "  while True:",
        "    data = s.recv(4096)",
        "    if not data: continue",
        "    sys.stdout.write(data.decode('utf-8', 'ignore').strip() + '\\n')",
        "    sys.stdout.flush()",
        "except KeyboardInterrupt:",
        "  pass",
        "finally:",
        "  try: s.close()",
        "  except Exception: pass",
        "  try: os.unlink(p)",
        "  except OSError: pass",
      ].join("\n");

      const helper = spawn("python3", ["-u", "-c", pyScript, sockPath], {
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
      });
      helper.unref?.();
      s.eventSockPath = sockPath;
      s.eventSockHelper = helper;

      const readyTimeoutMs = Math.max(200, this.opts.macEventSockReadyTimeoutMs ?? 2_000);
      const ready = await new Promise<boolean>((resolveReady) => {
        let settled = false;
        const finish = (ok: boolean) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolveReady(ok);
        };
        const timer = setTimeout(() => finish(false), readyTimeoutMs);
        timer.unref?.();

        if (helper.stdout) {
          const rl = createInterface({ input: helper.stdout });
          s.eventSockRl = rl;
          rl.on("line", (line) => {
            const trimmed = line.trim();
            if (!trimmed) return;
            if (trimmed === "__OPENCU_SOCK_READY__") {
              finish(true);
              return;
            }
            try {
              const ev = JSON.parse(trimmed) as OpenCuCompanionEvent;
              this.ingestCompanionEvent(s.sessionId, ev);
            } catch {
              // ignore malformed datagrams
            }
          });
        } else {
          finish(false);
        }

        helper.on("error", () => {
          finish(false);
          this.teardownMacEventSock(s);
        });
        helper.on("exit", () => {
          finish(false);
          if (s.eventSockHelper === helper) {
            s.eventSockHelper = null;
          }
        });
      });

      if (!ready) {
        this.teardownMacEventSock(s);
        return undefined;
      }
      return sockPath;
    } catch {
      this.teardownMacEventSock(s);
      return undefined;
    }
  }

  private teardownMacEventSock(s: CuSession): void {
    s.eventSockRl?.close();
    s.eventSockRl = null;
    if (s.eventSockHelper) {
      try {
        s.eventSockHelper.kill("SIGTERM");
      } catch {
        // ignore
      }
      s.eventSockHelper = null;
    }
    if (s.eventSockPath) {
      try {
        rmSync(s.eventSockPath, { force: true });
      } catch {
        // ignore
      }
      s.eventSockPath = undefined;
    }
  }

  /**
   * Ingests a macOS `OPENCU_EVENT_SOCK` `CompanionEventPayload` (used live by the
   * Unix DGRAM listener and directly in unit tests).
   */
  ingestCompanionEvent(sessionId: string, ev: OpenCuCompanionEvent): void {
    const s = this.sessionsById.get(sessionId);
    if (!s || !ev || typeof ev.event !== "string") return;

    if (ev.app?.name || ev.app?.bundleId) {
      this.recordKnownAppAliases(s, [ev.app?.name, ev.app?.bundleId]);
      if (ev.app?.name) s.targetApp = ev.app.name;
    }
    if (ev.display && ev.display.width > 0 && ev.display.height > 0) {
      if (ev.display.id !== undefined) s.displayId = String(ev.display.id);
      s.displayBounds = {
        x: ev.display.x,
        y: ev.display.y,
        width: ev.display.width,
        height: ev.display.height,
      };
    }
    if (ev.window && ev.window.width > 0 && ev.window.height > 0) {
      if (ev.window.id) s.windowId = String(ev.window.id);
      const nextBounds = {
        x: ev.window.x,
        y: ev.window.y,
        width: ev.window.width,
        height: ev.window.height,
      };
      s.windowBounds = nextBounds;
      s.lastWindowBounds = nextBounds;
    }

    if (ev.event === "stopped") {
      this.latchPersonStop(s, "STOPPED_BY_PERSON", "人工已通过本机停止 OpenCU 会话");
      return;
    }

    if (s.ownership === "agentWorking") {
      // In macOS `agent-desktop` mode Portal captures the entire virtual display (`display:<id>`),
      // so normalize global CG points against the virtual display bounds rather than the single window frame.
      // When `ev.window` is temporarily omitted, fall back to cached window/screenshot dims so the virtual cursor stays live.
      const refBounds =
        s.platform === "macos" && s.mode === "agent-desktop" && s.displayBounds
          ? s.displayBounds
          : ev.window && ev.window.width > 0 && ev.window.height > 0
            ? undefined
            : s.windowBounds ??
              s.lastWindowBounds ??
              (s.lastObservedImageDims && s.lastObservedImageDims.width > 0 && s.lastObservedImageDims.height > 0
                ? { x: 0, y: 0, width: s.lastObservedImageDims.width, height: s.lastObservedImageDims.height }
                : s.lastFrame && s.lastFrame.width > 0 && s.lastFrame.height > 0
                  ? { x: 0, y: 0, width: s.lastFrame.width, height: s.lastFrame.height }
                  : s.displayBounds);
      const cursor = parseOpenCuCompanionCursor(ev, refBounds);
      if (cursor) {
        s.cursor = cursor;
        s.statusText = cursor.label;
      } else if (ev.event === "action_done") {
        const doneLabel = ev.action?.kind ? sanitizeCuActionLabel(ev.action.kind) : s.statusText;
        s.statusText = doneLabel;
        if (s.cursor) {
          s.cursor = {
            ...s.cursor,
            ...(ev.action?.kind ? { op: ev.action.kind, label: doneLabel || s.cursor.label } : {}),
            at: Date.now(),
          };
        }
      }
      this.emitChanged(s);
    }

    if (ev.event === "action_done") {
      this.hooks.onSessionActionCompleted?.(s.sessionId, {
        tool: ev.action?.kind || "action",
        hadScreenshot: false,
        at: Date.now(),
      });
    }
  }

  private latchPersonStop(
    s: CuSession,
    code: "STOPPED_BY_PERSON" | "USER_STOPPED",
    reason?: string,
  ): void {
    s.stoppedPermanent = true;
    s.ownership = "stoppedByPerson";
    s.stopCode = code;
    s.handoffReason = reason || (code === "USER_STOPPED" ? "已人工急停 (USER_STOPPED)" : "已人工急停 (STOPPED_BY_PERSON)");
    s.statusText = "已人工急停";
    s.cursor = undefined;
    s.consentPending = undefined;

    this.releaseLocksForSession(s.sessionId);

    const stopErr = Object.assign(
      new Error(`${code}: ${s.handoffReason}. Never reconnect or retry without explicit human authorization.`),
      { code },
    );
    for (const [id, pending] of s.pendingCalls) {
      clearTimeout(pending.timer);
      s.pendingCalls.delete(id);
      pending.reject(stopErr);
    }

    this.closeChildCleanly(s);
    this.teardownMacEventSock(s);
    this.emitChanged(s);
    this.log("warn", "cu.stop.latched", `${s.sessionId} latched ${code}`, {
      sessionId: s.sessionId,
      target: s.target,
      code,
    });
  }

  private releaseLocksForSession(sessionId: string): void {
    for (const [k, owner] of this.activeAppOwners) {
      if (owner === sessionId) this.activeAppOwners.delete(k);
    }
    for (const [k, owner] of this.activeDesktopOwners) {
      if (owner === sessionId) this.activeDesktopOwners.delete(k);
    }
  }

  private closeChildCleanly(s: CuSession): void {
    const child = s.child;
    s.child = null;
    s.mcpInitialized = false;
    s.cachedTools = undefined;
    s.stdoutRl?.close();
    s.stdoutRl = null;
    if (!child) return;

    try {
      child.stdin?.end();
    } catch {
      // ignore
    }
    const closeTimeoutMs = Math.max(50, this.opts.closeChildTimeoutMs ?? DEFAULT_CU_CLOSE_TIMEOUT_MS);
    const killTimer = setTimeout(() => {
      try {
        if (!child.killed && child.exitCode === null) {
          child.kill("SIGTERM");
        }
      } catch {
        // ignore
      }
    }, closeTimeoutMs);
    killTimer.unref?.();
    child.once("exit", () => {
      clearTimeout(killTimer);
    });
  }

  private async ensureMcpConnected(s: CuSession): Promise<void> {
    if (s.stoppedPermanent || s.ownership === "stoppedByPerson") {
      const code = s.stopCode ?? "STOPPED_BY_PERSON";
      throw Object.assign(new Error(`${code}: 会话已被人工急停，禁止自动重连。`), { code });
    }
    if (s.child && s.mcpInitialized) return;

    const installation = discoverOpenCuRuntime(this.opts.runtimeDeps, "launch");
    const identity = resolveOpenCuAgentIdentity(s.agentKey, s.sessionId);
    const baseEnv: NodeJS.ProcessEnv = {
      ...(this.opts.runtimeDeps?.env ?? process.env),
      OPENCU_AGENT_ID: identity.agentId,
      OPENCU_AGENT_NAME: identity.agentName,
      OPENCU_AGENT_COLOR: identity.agentColor,
    };

    // On Linux background services (e.g. systemd without DISPLAY), inject the discovered X11 DISPLAY.
    if (s.platform === "linux") {
      const portalSess = await detectActivePortalSession(
        this.opts.runtimeDeps?.captureDeps ?? {
          platform: "linux",
          env: this.opts.runtimeDeps?.env ?? process.env,
        },
      );
      if (!baseEnv.DISPLAY && portalSess.env.DISPLAY) {
        baseEnv.DISPLAY = portalSess.env.DISPLAY;
      }
      if (!baseEnv.XAUTHORITY && portalSess.env.XAUTHORITY) {
        baseEnv.XAUTHORITY = portalSess.env.XAUTHORITY;
      }
      if (!baseEnv.DBUS_SESSION_BUS_ADDRESS && portalSess.env.DBUS_SESSION_BUS_ADDRESS) {
        baseEnv.DBUS_SESSION_BUS_ADDRESS = portalSess.env.DBUS_SESSION_BUS_ADDRESS;
      }
    }

    const eventSock = await this.startMacEventSockListener(s);
    if (eventSock) {
      baseEnv.OPENCU_EVENT_SOCK = eventSock;
    }

    let child: ChildProcess;
    if (this.opts.spawnOpenCu) {
      child = await this.opts.spawnOpenCu({
        sessionId: s.sessionId,
        target: s.target,
        platform: s.platform,
        androidSerial: s.androidSerial,
        installation,
        env: baseEnv,
      });
    } else if (s.platform === "android") {
      if (!installation.androidReady || !installation.androidCommand || !installation.androidArgs) {
        throw Object.assign(
          new Error("未安装 OpenCU Android ADB 引擎组件，请先运行 hrp cu install 或在插件中心安装 OpenCU 运行时。"),
          { code: "NOT_INSTALLED" },
        );
      }
      const adbBin = discoverAdbBinary(this.opts.runtimeDeps);
      if (adbBin) baseEnv.ADB = adbBin;
      // Only pass `--elements` when the installed launcher explicitly declares support for it
      // (upstream v0.9.2 `native-android/launcher.mjs` does not accept `--elements`).
      let supportsElementsFlag = false;
      if (installation.androidLauncher && existsSync(installation.androidLauncher)) {
        try {
          supportsElementsFlag = /--elements\b/.test(readFileSync(installation.androidLauncher, "utf8"));
        } catch {
          supportsElementsFlag = false;
        }
      }
      const args = [
        ...installation.androidArgs,
        ...(s.androidSerial ? ["--serial", s.androidSerial] : []),
        ...(supportsElementsFlag ? ["--elements"] : []),
      ];
      child = spawn(installation.androidCommand, args, {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        env: baseEnv,
      });
    } else {
      if (!installation.desktopReady || !installation.mcpCommand || !installation.mcpArgs) {
        throw Object.assign(
          new Error("未安装 OpenCU 桌面引擎，请在 设置 › 插件中心 安装或运行 hrp cu install。"),
          { code: "NOT_INSTALLED" },
        );
      }
      child = spawn(installation.mcpCommand, installation.mcpArgs, {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        env: baseEnv,
      });
    }

    s.child = child;
    s.mcpInitialized = false;
    s.cachedTools = undefined;

    let stderrBuf = "";
    let fatalStderr: { code: string; message: string } | null = null;
    const stderrTail: string[] = [];

    const ingestStderrLine = (rawLine: string) => {
      const line = rawLine.trim();
      if (!line) return;
      stderrTail.push(line);
      if (stderrTail.length > 12) stderrTail.shift();
      const stopHit = /\b(STOPPED_BY_PERSON|USER_STOPPED)\b/.exec(line);
      if (stopHit) {
        this.latchPersonStop(s, stopHit[1] as "STOPPED_BY_PERSON" | "USER_STOPPED", line.slice(0, 200));
        return;
      }
      const fatalHit = FATAL_STDERR_LINE_RE.exec(line);
      if (fatalHit?.[1]) {
        fatalStderr = { code: fatalHit[1], message: line };
      }
    };

    const failPending = (reason: string, code = "PROCESS_EXITED") => {
      if (s.child === child) {
        forgetAppBinding(s);
        s.child = null;
        s.mcpInitialized = false;
        s.cachedTools = undefined;
      }
      s.stdoutRl?.close();
      s.stdoutRl = null;
      s.needsObservation = true;
      const err = Object.assign(new Error(`${code}: ${reason}（严禁自动重放，请重新读取状态）`), { code });
      for (const [id, p] of s.pendingCalls) {
        clearTimeout(p.timer);
        s.pendingCalls.delete(id);
        p.reject(err);
      }
    };

    child.stdin?.on("error", (err) => {
      if (!s.stoppedPermanent && !s.closing) {
        failPending(`OpenCU stdin closed: ${err.message}`, "STDIN_CLOSED");
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrBuf += chunk.toString("utf8");
      let nl = stderrBuf.indexOf("\n");
      while (nl >= 0) {
        ingestStderrLine(stderrBuf.slice(0, nl));
        stderrBuf = stderrBuf.slice(nl + 1);
        nl = stderrBuf.indexOf("\n");
      }
      // Also inspect buffered partial line immediately for prompt stop/fatal propagation
      if (stderrBuf.trim()) {
        const partial = stderrBuf.trim();
        const stopHit = /\b(STOPPED_BY_PERSON|USER_STOPPED)\b/.exec(partial);
        if (stopHit) {
          this.latchPersonStop(s, stopHit[1] as "STOPPED_BY_PERSON" | "USER_STOPPED", partial.slice(0, 200));
        } else {
          const fatalHit = FATAL_STDERR_LINE_RE.exec(partial);
          if (fatalHit?.[1]) {
            fatalStderr = { code: fatalHit[1], message: partial };
          }
        }
      }
    });
    child.on("error", (err) => {
      if (!s.stoppedPermanent && !s.closing) {
        failPending(`OpenCU process error: ${err.message}`, "PROCESS_ERROR");
      }
    });
    child.on("exit", (code, signal) => {
      if (stderrBuf.trim()) {
        ingestStderrLine(stderrBuf);
        stderrBuf = "";
      }
      if (!s.stoppedPermanent && !s.closing) {
        if (fatalStderr) {
          failPending(fatalStderr.message, fatalStderr.code);
        } else {
          const tailMsg = stderrTail.length > 0 ? ` — ${stderrTail.slice(-2).join(" | ").slice(0, 240)}` : "";
          failPending(`OpenCU exited (code=${code ?? "null"}, signal=${signal ?? "none"})${tailMsg}`, "PROCESS_EXITED");
        }
      }
    });

    if (child.stdout) {
      const rl = createInterface({ input: child.stdout });
      s.stdoutRl = rl;
      rl.on("line", (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(trimmed) as Record<string, unknown>;
        } catch {
          return;
        }

        // Out-of-band MCP server notification (e.g. `notifications/message` with `USER_STOPPED`)
        if (typeof msg.method === "string" && msg.id === undefined) {
          const notif: McpNotificationEvent = {
            method: msg.method,
            params: msg.params && typeof msg.params === "object" ? (msg.params as Record<string, unknown>) : undefined,
          };
          for (const listener of s.notificationListeners) {
            try {
              listener(notif);
            } catch {
              // ignore subscriber errors
            }
          }
          this.handleMcpNotification(s, notif);
          return;
        }

        const id = typeof msg.id === "number" ? msg.id : Number(msg.id);
        const pending = s.pendingCalls.get(id);
        if (!pending) return;
        s.pendingCalls.delete(id);
        clearTimeout(pending.timer);
        if (msg.error && typeof msg.error === "object") {
          const errObj = msg.error as { code?: unknown; message?: string };
          pending.reject(
            Object.assign(new Error(errObj.message || JSON.stringify(msg.error)), {
              code: typeof errObj.code === "string" ? errObj.code : "MCP_ERROR",
            }),
          );
        } else {
          pending.resolve(msg.result);
        }
      });
    }

    // Perform MCP initialize + notifications/initialized handshake
    const initRes = (await this.sendMcpRequest(
      s,
      "initialize",
      {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "herdr-pocket-hostd", version: installation.version || OPENCU_VERSION },
      },
      Math.min(30_000, this.resolveCallTimeoutMs()),
    )) as { instructions?: string; serverInfo?: { version?: string } } | undefined;

    if (initRes && typeof initRes.instructions === "string") {
      s.serverInstructions = initRes.instructions;
    }
    const serverVer = typeof initRes?.serverInfo?.version === "string" ? initRes.serverInfo.version.trim() : undefined;
    s.installedVersion = this.opts.spawnOpenCu
      ? serverVer || OPENCU_VERSION
      : serverVer || installation.version || OPENCU_VERSION;
    this.sendMcpNotification(s, "notifications/initialized", {});
    s.mcpInitialized = true;
    if (s.platform === "android" || s.displayId || s.windowId || s.targetApp || s.androidSerial || s.lastFrame) {
      this.emitChanged(s);
    }
  }

  private handleMcpNotification(s: CuSession, notif: McpNotificationEvent): void {
    const params = notif.params ?? {};
    const data = params.data && typeof params.data === "object" ? (params.data as Record<string, unknown>) : undefined;
    const dataErr = data?.error && typeof data.error === "object" ? (data.error as Record<string, unknown>) : undefined;
    const rawCode =
      (typeof dataErr?.code === "string" ? dataErr.code : undefined) ??
      (typeof data?.code === "string" ? data.code : undefined) ??
      (typeof params.code === "string" ? params.code : undefined);
    const serialized = JSON.stringify(params);

    if (
      (rawCode && STOP_ERROR_CODES.has(rawCode)) ||
      /\b(STOPPED_BY_PERSON|USER_STOPPED)\b/.test(serialized)
    ) {
      const code: "STOPPED_BY_PERSON" | "USER_STOPPED" =
        rawCode === "USER_STOPPED" || /\bUSER_STOPPED\b/.test(serialized) ? "USER_STOPPED" : "STOPPED_BY_PERSON";
      const message =
        typeof dataErr?.message === "string"
          ? dataErr.message
          : typeof data?.message === "string"
            ? data.message
            : "人工已通过物理急停或系统控制停止会话";
      this.latchPersonStop(s, code, message);
      return;
    }

    if (rawCode === "AGENT_DESKTOP_IDLE_STOPPED" || /\bAGENT_DESKTOP_IDLE_STOPPED\b/.test(serialized)) {
      forgetAppBinding(s);
      s.mode = s.platform === "macos" ? "background" : "foreground";
      s.displayId = undefined;
      s.displayBounds = undefined;
      s.consentPending = undefined;
      s.needsObservation = true;
      s.statusText = "虚拟桌面空闲自动关闭";
      if (this.activeDesktopOwners.get(s.target) === s.sessionId) {
        this.activeDesktopOwners.delete(s.target);
      }
      this.emitChanged(s);
      return;
    }

    const consentFromNotif = extractConsentPendingFromMeta(
      data ? { "opencu/agentDesktop": data["opencu/agentDesktop"] ?? data } : undefined,
      s.targetApp,
    );
    if (consentFromNotif !== undefined) {
      s.consentPending = consentFromNotif ?? undefined;
      this.emitChanged(s);
    }
  }

  /**
   * Forwards an out-of-band MCP client notification (e.g. `notifications/cancelled`) directly
   * to the live child stdin without blocking behind `s.queue`.
   */
  forwardMcpNotification(sessionId: string, method: string, params?: Record<string, unknown>): boolean {
    const s = this.sessionsById.get(sessionId);
    if (!s || !s.child?.stdin || s.child.stdin.destroyed) return false;
    this.sendMcpNotification(s, method, params);
    return true;
  }

  /**
   * Finds any permanently stopped (`stoppedByPerson`) session for a target (or matching canonical
   * agent key), used by the loopback agent bridge to prevent bypassing `STOPPED_BY_PERSON` /
   * `USER_STOPPED` by switching `--agent` or `--session`.
   */
  findStoppedSessionForTarget(
    rawTarget?: string,
    canonicalAgentKey?: string,
  ): { sessionId: string; stopCode: "STOPPED_BY_PERSON" | "USER_STOPPED"; target: string; agentKey?: string } | null {
    let normTarget = "host";
    try {
      normTarget = this.normalizeTarget(rawTarget).target;
    } catch {
      normTarget = rawTarget?.trim() || "host";
    }
    const cleanCanonical = canonicalAgentKey?.trim();
    for (const s of this.sessionsById.values()) {
      if (!s.stoppedPermanent && s.ownership !== "stoppedByPerson") continue;
      if (s.target !== normTarget) continue;
      if (cleanCanonical && s.agentKey === cleanCanonical) {
        return {
          sessionId: s.sessionId,
          stopCode: s.stopCode ?? "STOPPED_BY_PERSON",
          target: s.target,
          agentKey: s.agentKey,
        };
      }
    }
    for (const s of this.sessionsById.values()) {
      if (!s.stoppedPermanent && s.ownership !== "stoppedByPerson") continue;
      if (s.target !== normTarget) continue;
      return {
        sessionId: s.sessionId,
        stopCode: s.stopCode ?? "STOPPED_BY_PERSON",
        target: s.target,
        agentKey: s.agentKey,
      };
    }
    return null;
  }

  private sendMcpNotification(s: CuSession, method: string, params?: Record<string, unknown>): void {
    if (!s.child?.stdin || s.child.stdin.destroyed) return;
    const payload = JSON.stringify({ jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) });
    s.child.stdin.write(`${payload}\n`);
  }

  private sendMcpRequest(
    s: CuSession,
    method: string,
    params: Record<string, unknown> | undefined,
    timeoutMs: number,
  ): Promise<unknown> {
    if (!s.child?.stdin || s.child.stdin.destroyed) {
      return Promise.reject(Object.assign(new Error("PROCESS_EXITED: OpenCU stdin unavailable"), { code: "PROCESS_EXITED" }));
    }
    const id = s.nextRpcId++;
    return new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        if (!s.pendingCalls.has(id)) return;
        s.pendingCalls.delete(id);
        s.needsObservation = true;
        // ZERO auto-replay on timeout!
        reject(
          Object.assign(
            new Error(`TIMEOUT: MCP ${method} timed out after ${timeoutMs}ms; no operation was retried`),
            { code: "TIMEOUT" },
          ),
        );
      }, timeoutMs);
      timer.unref?.();

      s.pendingCalls.set(id, { id, method, resolve: resolvePromise, reject, timer });
      try {
        const line = JSON.stringify({
          jsonrpc: "2.0",
          id,
          method,
          ...(params !== undefined ? { params } : {}),
        });
        s.child!.stdin!.write(`${line}\n`);
      } catch (err) {
        clearTimeout(timer);
        s.pendingCalls.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private enqueue<T>(s: CuSession, fn: () => Promise<T>): Promise<T> {
    const next = s.queue.then(fn, fn);
    s.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private synthesizePreActionCursor(s: CuSession, tool: string, args: Record<string, unknown>): void {
    const label = sanitizeCuActionLabel(tool, args);

    // 1. Coordinate-based actions (`x, y` or `from_x, from_y, to_x, to_y`)
    // NEVER fabricate a 1280x800 fallback when window/screenshot geometry is unknown.
    const refW =
      s.lastObservedImageDims?.width ??
      s.androidScreenshotDims?.width ??
      (s.platform === "macos" && s.mode === "agent-desktop" ? s.displayBounds?.width : undefined) ??
      s.windowBounds?.width ??
      s.lastWindowBounds?.width ??
      s.lastFrame?.width ??
      s.displayBounds?.width ??
      s.androidScreen?.imageWidth ??
      s.androidScreen?.width;
    const refH =
      s.lastObservedImageDims?.height ??
      s.androidScreenshotDims?.height ??
      (s.platform === "macos" && s.mode === "agent-desktop" ? s.displayBounds?.height : undefined) ??
      s.windowBounds?.height ??
      s.lastWindowBounds?.height ??
      s.lastFrame?.height ??
      s.displayBounds?.height ??
      s.androidScreen?.imageHeight ??
      s.androidScreen?.height;

    if (typeof refW === "number" && refW > 0 && typeof refH === "number" && refH > 0) {
      if (typeof args.to_x === "number" && typeof args.to_y === "number") {
        const cursor = normalizeCuCursor({
          x: args.to_x,
          y: args.to_y,
          fromX: typeof args.from_x === "number" ? args.from_x : undefined,
          fromY: typeof args.from_y === "number" ? args.from_y : undefined,
          refWidth: refW,
          refHeight: refH,
          op: tool,
          label,
        });
        if (cursor) {
          s.cursor = cursor;
          s.statusText = label;
          this.emitChanged(s);
          return;
        }
      }

      if (typeof args.x === "number" && typeof args.y === "number") {
        const cursor = normalizeCuCursor({
          x: args.x,
          y: args.y,
          refWidth: refW,
          refHeight: refH,
          op: tool,
          label,
        });
        if (cursor) {
          s.cursor = cursor;
          s.statusText = label;
          this.emitChanged(s);
          return;
        }
      }
    } else if (
      (typeof args.x === "number" && typeof args.y === "number") ||
      (typeof args.to_x === "number" && typeof args.to_y === "number")
    ) {
      // Geometry completely unknown: preserve any existing cursor freshness without guessing bogus coordinates.
      if (s.cursor) {
        s.cursor = {
          ...s.cursor,
          op: tool,
          label,
          at: Date.now(),
        };
      }
      s.statusText = label;
      this.emitChanged(s);
      return;
    }

    // 2. Indexed element actions using observed element bounds (e.g. Android `_meta["opencu/elements"]`)
    const elemIdx = Number(args.element_index ?? args.index);
    if (Number.isInteger(elemIdx) && s.androidElements.has(elemIdx)) {
      const cursor = synthesizeAndroidElementCursor({
        elementIndex: elemIdx,
        elements: s.androidElements,
        screen: s.androidScreen,
        tool,
        args,
      });
      if (cursor) {
        s.cursor = cursor;
        s.statusText = label;
        this.emitChanged(s);
        return;
      }
    }

    // 3. Non-coordinate actions (type_text, paste, press_key, etc.): keep last cursor location with safe label
    if (s.cursor) {
      s.cursor = {
        ...s.cursor,
        op: tool,
        label,
        at: Date.now(),
      };
    }
    s.statusText = label;
    this.emitChanged(s);
  }

  /**
   * Executes a Computer Use tool call against the persistent session pool.
   */
  async act(params: RpcMethods["cu.act"]["params"]): Promise<RpcResult<"cu.act">> {
    const t0 = Date.now();
    const actor = params.actor ?? "agent";
    const rawTool = params.tool?.trim();
    if (!rawTool) {
      throw new Error("cu.act 缺少 tool 参数");
    }
    const rawArgs = params.args && typeof params.args === "object" ? { ...params.args } : {};

    const s = this.getOrCreateSession({
      sessionId: params.sessionId,
      target: params.target,
      agentKey: params.agentKey,
    });
    s.lastActivityAt = Date.now();

    const normalized = normalizeOpenCuToolInvocation(rawTool, rawArgs, s.platform);
    const tool = normalized.tool;
    const args = normalized.args;

    // Special virtual tool: agent-initiated handoff
    if (tool === "handoff") {
      if (s.stoppedPermanent || s.ownership === "stoppedByPerson") {
        return {
          ok: false,
          sessionId: s.sessionId,
          portalId: s.portalId,
          platform: s.platform,
          mode: s.mode,
          ownership: s.ownership,
          tool,
          isError: true,
          errorCode: s.stopCode ?? "STOPPED_BY_PERSON",
          errorMessage: "会话已被人工急停，禁止继续操作。",
          durationMs: Date.now() - t0,
        };
      }
      const reason = typeof args.reason === "string" && args.reason.trim() ? args.reason.trim() : "需要人工接管";
      s.ownership = "agentHandoff";
      s.handoffReason = reason;
      s.statusText = reason;
      s.cursor = undefined;
      this.emitChanged(s);
      return {
        ok: true,
        sessionId: s.sessionId,
        portalId: s.portalId,
        platform: s.platform,
        mode: s.mode,
        ownership: s.ownership,
        tool,
        content: [{ type: "text", text: `已移交人工接管：${reason}` }],
        durationMs: Date.now() - t0,
      };
    }

    // Special virtual tool: close session (agent may NOT erase a permanently stopped session latch)
    if (tool === "close_session") {
      if (actor !== "user" && (s.stoppedPermanent || s.ownership === "stoppedByPerson")) {
        const code = s.stopCode ?? "STOPPED_BY_PERSON";
        return {
          ok: false,
          sessionId: s.sessionId,
          portalId: s.portalId,
          platform: s.platform,
          mode: s.mode,
          ownership: "stoppedByPerson",
          tool,
          isError: true,
          errorCode: code,
          errorMessage: `${code}: 人工急停会话不可由 AI 自行关闭或重置，请等待人工授权。`,
          durationMs: Date.now() - t0,
        };
      }
      await this.closeSession(s.sessionId);
      return {
        ok: true,
        sessionId: s.sessionId,
        portalId: s.portalId,
        platform: s.platform,
        mode: s.mode,
        ownership: s.ownership,
        tool,
        content: [{ type: "text", text: `已关闭会话 ${s.sessionId}` }],
        durationMs: Date.now() - t0,
      };
    }

    const makeStoppedStatusReply = (): RpcResult<"cu.act"> => {
      const code = s.stopCode ?? "STOPPED_BY_PERSON";
      return {
        ok: true,
        sessionId: s.sessionId,
        portalId: s.portalId,
        platform: s.platform,
        mode: s.mode,
        ownership: "stoppedByPerson",
        tool,
        content: [
          {
            type: "text",
            text: JSON.stringify({
              active: false,
              running: false,
              stopped: true,
              stopCode: code,
              mode: s.mode,
              ownership: "stoppedByPerson",
              displayId: null,
            }),
          },
        ],
        meta: {
          "opencu/agentDesktop": { active: false, running: false, stopped: true, stopCode: code },
        },
        durationMs: Date.now() - t0,
      };
    };

    const makeOwnershipBlockedReply = (): RpcResult<"cu.act"> | null => {
      if (actor !== "agent") return null;
      if (s.ownership === "user") {
        return {
          ok: false,
          sessionId: s.sessionId,
          portalId: s.portalId,
          platform: s.platform,
          mode: s.mode,
          ownership: "user",
          tool,
          isError: true,
          errorCode: "USER_TAKEN_OVER",
          errorMessage: "USER_TAKEN_OVER: 当前会话正由人工接管，AI 已暂停操作，请等待用户点击「交还 AI」。",
          durationMs: Date.now() - t0,
        };
      }
      if (s.ownership === "agentHandoff") {
        const handoffCode =
          s.handoffReason === "PERSON_ACTIVE" || s.handoffReason === "AGENT_DISPLAY_PERSON_ACTIVE"
            ? s.handoffReason
            : "AGENT_HANDOFF_PENDING";
        return {
          ok: false,
          sessionId: s.sessionId,
          portalId: s.portalId,
          platform: s.platform,
          mode: s.mode,
          ownership: "agentHandoff",
          tool,
          isError: true,
          errorCode: handoffCode,
          errorMessage: `${handoffCode}: 当前会话已移交人工处理 (agentHandoff)，AI 已暂停操控，请等待用户接管或点击「交还 AI」。`,
          durationMs: Date.now() - t0,
        };
      }
      return null;
    };

    // 1. Hard Human Kill-Switch Latch check (NEVER bypass or auto-reconnect)
    const isStatusOnlyDesktop = tool === "agent_desktop" && args.action === "status";
    const isControlLaneDesktop = tool === "agent_desktop" && (args.action === "status" || args.action === "stop");
    if (s.stoppedPermanent || s.ownership === "stoppedByPerson") {
      if (isStatusOnlyDesktop) {
        return makeStoppedStatusReply();
      }
      const code = s.stopCode ?? "STOPPED_BY_PERSON";
      return {
        ok: false,
        sessionId: s.sessionId,
        portalId: s.portalId,
        platform: s.platform,
        mode: s.mode,
        ownership: "stoppedByPerson",
        tool,
        isError: true,
        errorCode: code,
        errorMessage: `${code}: 会话已被人工急停，禁止自动重连或继续操控。`,
        durationMs: Date.now() - t0,
      };
    }

    const tryOwnerDelegatedResume = (): void => {
      if (params.ownerDelegatedResume !== true || actor !== "agent") return;
      // Hard kill-switch latch is immutable: ownerDelegatedResume NEVER clears STOPPED_BY_PERSON / USER_STOPPED.
      if (s.stoppedPermanent || s.ownership === "stoppedByPerson") return;
      if (s.ownership !== "agentHandoff" && s.ownership !== "user") return;
      s.ownership = "agentWorking";
      s.needsObservation = true;
      s.handoffReason = undefined;
      s.statusText = "按主人指令交还 AI（等待重新观察界面）";
      s.lastActivityAt = Date.now();
      this.emitChanged(s);
    };

    // 2. Human Takeover / Agent Handoff gate: block AI calls while human owns or awaits handoff
    if (!isStatusOnlyDesktop) {
      tryOwnerDelegatedResume();
      const blocked = makeOwnershipBlockedReply();
      if (blocked) return blocked;
    }

    // 3. Post-resume fresh observation gate: reject coordinate/index mutations until fresh `get_app_state`
    if (s.needsObservation && MUTATION_TOOLS.has(tool)) {
      return {
        ok: false,
        sessionId: s.sessionId,
        portalId: s.portalId,
        platform: s.platform,
        mode: s.mode,
        ownership: s.ownership,
        tool,
        isError: true,
        errorCode: "OBSERVATION_REQUIRED",
        errorMessage: "OBSERVATION_REQUIRED: 人工交还或中断后必须先执行 get_app_state 重新观察最新界面状态，禁止使用过期坐标或元素索引。",
        durationMs: Date.now() - t0,
      };
    }

    const isDesktopStart = tool === "agent_desktop" && args.action === "start";

    const executeToolCall = async (): Promise<RpcResult<"cu.act">> => {
      // Re-check gates inside serialized critical section (in case takeover/handoff/stop happened while queued!)
      if (s.stoppedPermanent || s.ownership === "stoppedByPerson") {
        if (isStatusOnlyDesktop) {
          return makeStoppedStatusReply();
        }
        const code = s.stopCode ?? "STOPPED_BY_PERSON";
        return {
          ok: false,
          sessionId: s.sessionId,
          portalId: s.portalId,
          platform: s.platform,
          mode: s.mode,
          ownership: "stoppedByPerson",
          tool,
          isError: true,
          errorCode: code,
          errorMessage: `${code}: 会话已被人工急停。`,
          durationMs: Date.now() - t0,
        };
      }
      if (!isStatusOnlyDesktop) {
        tryOwnerDelegatedResume();
        const blocked = makeOwnershipBlockedReply();
        if (blocked) return blocked;
      }
      if (s.needsObservation && MUTATION_TOOLS.has(tool)) {
        return {
          ok: false,
          sessionId: s.sessionId,
          portalId: s.portalId,
          platform: s.platform,
          mode: s.mode,
          ownership: s.ownership,
          tool,
          isError: true,
          errorCode: "OBSERVATION_REQUIRED",
          errorMessage: "OBSERVATION_REQUIRED: 请先执行 get_app_state 重新观察界面。",
          durationMs: Date.now() - t0,
        };
      }

      // Resolve after preceding calls have completed, before taking the same lock as an explicit app.
      if (s.platform !== "android" && APP_INPUT_TOOLS.has(tool) && args.app === undefined && s.lastApp) {
        args.app = s.lastApp;
      }
      const appArg = typeof args.app === "string" ? args.app.trim() : undefined;
      const appLockKey =
        appArg && MUTATION_TOOLS.has(tool)
          ? `${s.target}|${this.canonicalAppLockName(appArg)}`
          : null;
      const initialMode = s.mode;
      // Failed switches (including lock conflicts) must not leave an implicit target behind,
      // but alternating aliases of the SAME app (e.g. "com.haima.cloudpc" <-> "海马云电脑")
      // must keep the active binding intact.
      if (appArg && s.lastApp && !this.isSameBoundApp(s, appArg)) forgetAppBinding(s);
      // 4. Atomic single-owner lock check-and-acquire with ZERO `await` between check and `Map.set()`
      //    so concurrent sessions cannot race past `activeAppOwners` or `activeDesktopOwners` (TOCTOU fix).
      let acquiredAppLock = false;
      let acquiredDesktopLock = false;
      let hadDesktopLockBefore = false;
      if (appLockKey) {
        const owner = this.activeAppOwners.get(appLockKey);
        if (owner && owner !== s.sessionId) {
          return {
            ok: false,
            sessionId: s.sessionId,
            portalId: s.portalId,
            platform: s.platform,
            mode: s.mode,
            ownership: s.ownership,
            tool,
            isError: true,
            errorCode: "CONCURRENT_SESSION_CONFLICT",
            errorMessage: `CONCURRENT_SESSION_CONFLICT: 应用 "${appArg}" 正在被会话 ${owner} 操作，禁止多会话并发修改同一应用。`,
            durationMs: Date.now() - t0,
          };
        }
        this.activeAppOwners.set(appLockKey, s.sessionId);
        acquiredAppLock = true;
      }
      if (isDesktopStart) {
        const desktopOwner = this.activeDesktopOwners.get(s.target);
        if (desktopOwner && desktopOwner !== s.sessionId) {
          if (acquiredAppLock && appLockKey && this.activeAppOwners.get(appLockKey) === s.sessionId) {
            this.activeAppOwners.delete(appLockKey);
          }
          return {
            ok: false,
            sessionId: s.sessionId,
            portalId: s.portalId,
            platform: s.platform,
            mode: s.mode,
            ownership: s.ownership,
            tool,
            isError: true,
            errorCode: "CONCURRENT_SESSION_CONFLICT",
            errorMessage: `CONCURRENT_SESSION_CONFLICT: 目标 ${s.target} 的虚拟桌面已由会话 ${desktopOwner} 占用。`,
            durationMs: Date.now() - t0,
          };
        }
        hadDesktopLockBefore = desktopOwner === s.sessionId;
        this.activeDesktopOwners.set(s.target, s.sessionId);
        acquiredDesktopLock = true;
      }

      if (appArg && (!s.targetApp || !this.isSameBoundApp(s, appArg))) {
        s.targetApp = appArg;
      }

      try {
        if (s.platform !== "android" && tool.toLowerCase() === "open_url") {
          throw Object.assign(new Error("open_url 需要有效的 HTTP 或 HTTPS 地址"), { code: "INVALID_ARGUMENT" });
        }
        if (s.platform !== "android" && APP_INPUT_TOOLS.has(tool) && !appArg) {
          throw Object.assign(new Error("未绑定目标应用，请先用 get_app_state 指定 app。"), { code: "OBSERVATION_REQUIRED" });
        }
        const hadActiveSurfaceBefore = Boolean(
          s.displayId || s.windowId || s.targetApp || s.androidSerial || s.lastFrame,
        );
        await this.ensureMcpConnected(s);

        if (s.ownership === "agentWorking" && !(isStatusOnlyDesktop && !hadActiveSurfaceBefore)) {
          this.synthesizePreActionCursor(s, tool, args);
        }

        const timeoutMs = this.resolveCallTimeoutMs(params.timeoutMs);
        const invoke = async (name: string, input: Record<string, unknown>): Promise<OpenCuToolResult> => {
          // Ownership can change while connecting, observing or activating. Never continue a stale batch.
          if (s.stoppedPermanent || s.closing) {
            throw Object.assign(new Error("OpenCU 会话已停止"), { code: s.stopCode ?? "SESSION_CLOSED" });
          }
          const blocked = !isStatusOnlyDesktop && makeOwnershipBlockedReply();
          if (blocked) throw Object.assign(new Error(blocked.errorMessage), { code: blocked.errorCode });
          if ((s.needsObservation || s.mode !== initialMode) && MUTATION_TOOLS.has(tool)) {
            throw Object.assign(new Error("请先用 get_app_state 重新读取应用状态。"), { code: "OBSERVATION_REQUIRED" });
          }
          return await this.sendMcpRequest(s, "tools/call", { name, arguments: input }, timeoutMs) as OpenCuToolResult;
        };
        let navigationBaseline: string | undefined;
        let navigationBlocked = false;
        const navigate = async (app: string): Promise<OpenCuToolResult> => {
          // activate_app is a standalone tool and is forbidden on the isolated agent desktop.
          const steps = initialMode === "agent-desktop" ? ["get_app_state"] : ["get_app_state", "activate_app"];
          let previous: OpenCuToolResult | undefined;
          for (const name of steps) {
            const res = await invoke(name, { app });
            if (res?.isError || res?._meta?.["opencu/stop"] || res?._meta?.["opencu/error"]) {
              return { ...res, isError: true };
            }
            if (!hasAppState(res) || res._meta?.["opencu/actionOutcome"] === "unknown" ||
                extractConsentPendingFromMeta(res._meta, app) || (previous && changedNavigationTarget(previous, res))) {
              navigationBlocked = true;
              return res;
            }
            previous = res;
          }
          navigationBaseline = previous && browserStateDigest(previous);
          return invoke(tool, { ...args, actions: [...args.actions as unknown[], { method: "wait", ms: NAVIGATION_SETTLE_MS }] });
        };
        const rawRes = normalized.ensureAppStateFirst ? await navigate(normalized.ensureAppStateFirst) : await invoke(tool, args);

        s.lastActivityAt = Date.now();
        const content = Array.isArray(rawRes?.content) ? [...rawRes.content] : [];
        const meta = rawRes?._meta && typeof rawRes._meta === "object" ? rawRes._meta : undefined;
        const detectedErr = detectErrorCodeFromContent(meta, content, Boolean(rawRes?.isError));
        const outcomeUnknown = meta?.["opencu/actionOutcome"] === "unknown";
        if (normalized.ensureAppStateFirst && (navigationBlocked || outcomeUnknown || Number(meta?.["opencu/actionsNotSent"]) > 0 ||
            s.mode !== initialMode || !hasAppState(rawRes))) {
          s.needsObservation = true;
          if (!detectedErr.code) {
            detectedErr.code = "OBSERVATION_REQUIRED";
            detectedErr.message = navigationBlocked
              ? "浏览器状态未确认或目标窗口已改变，未发送导航按键。请先用 get_app_state 核实。"
              : "无法确认导航批次的执行结果。请先用 get_app_state 核实，不要重复发送按键。";
          }
        }
        const isError = Boolean(detectedErr.code);

        // Extract Android geometry & display metadata without overwriting physical screen with scaled JPEG dims
        const androidGeo = extractAndroidMetaGeometry(meta);
        if (androidGeo.screen) s.androidScreen = androidGeo.screen;
        if (androidGeo.screenshot) {
          s.androidScreenshotDims = androidGeo.screenshot;
          if (s.androidScreen) {
            s.androidScreen.imageWidth = androidGeo.screenshot.width;
            s.androidScreen.imageHeight = androidGeo.screenshot.height;
          }
        }
        if (androidGeo.elements.size > 0) s.androidElements = androidGeo.elements;
        if (androidGeo.displayId) s.displayId = androidGeo.displayId;

        // Extract desktop window / display / consentPending metadata if provided
        if (meta) {
          const metaDid = extractDisplayIdFromToolContent(undefined, meta);
          if (metaDid) s.displayId = metaDid;
          const metaDispBounds = extractDisplayBoundsFromToolContent(undefined, meta);
          if (metaDispBounds) s.displayBounds = metaDispBounds;
          if (meta["opencu/window"] && typeof meta["opencu/window"] === "object") {
            const w = meta["opencu/window"] as Record<string, unknown>;
            if (w.id !== undefined) s.windowId = String(w.id);
            const box = parseBoundsLike(w);
            if (box) {
              s.windowBounds = box;
              s.lastWindowBounds = box;
            }
          }
          const consent = extractConsentPendingFromMeta(meta, s.targetApp);
          if (consent !== undefined) {
            s.consentPending = consent ?? undefined;
          }
        }

        // Learn same-app aliases (localized display name <-> bundleId) from metadata, list_apps, and headers.
        const extractedAliasGroups = extractAliasesFromMetaAndContent(tool, meta, content);
        for (const group of extractedAliasGroups) {
          if (tool === "list_apps") {
            this.recordKnownAppAliases(s, group);
          } else if (appArg && !isError) {
            this.recordKnownAppAliases(s, [appArg, ...group]);
          } else {
            this.recordKnownAppAliases(s, group);
          }
        }
        // Prefer human-readable display name over reverse-DNS bundleId if metadata provides one.
        if (meta?.["opencu/app"] && typeof meta["opencu/app"] === "object") {
          const appMeta = meta["opencu/app"] as Record<string, unknown>;
          if (typeof appMeta.name === "string" && appMeta.name.trim()) {
            s.targetApp = appMeta.name.trim();
          }
        }

        // Track agent_desktop lifecycle transitions
        if (tool === "agent_desktop") {
          if (isDesktopStart) {
            if (isError) {
              if (acquiredDesktopLock && !hadDesktopLockBefore && this.activeDesktopOwners.get(s.target) === s.sessionId) {
                this.activeDesktopOwners.delete(s.target);
              }
            } else {
              forgetAppBinding(s);
              s.mode = "agent-desktop";
              this.activeDesktopOwners.set(s.target, s.sessionId);
              const parsedDid = extractDisplayIdFromToolContent(content, meta);
              if (parsedDid) s.displayId = parsedDid;
              const parsedBounds = extractDisplayBoundsFromToolContent(content, meta);
              if (parsedBounds) s.displayBounds = parsedBounds;
              const parsedWid = extractWindowIdFromToolContent(content, meta);
              if (s.displayId) {
                s.windowId = `display:${s.displayId.replace(/^display:/, "")}`;
              } else if (parsedWid) {
                s.windowId = parsedWid;
              }
              if (s.platform === "macos" && s.displayId && !s.displayBounds && this.opts.resolveDisplayBounds) {
                try {
                  const resolved = await this.opts.resolveDisplayBounds(s.displayId);
                  if (resolved && resolved.width > 0 && resolved.height > 0) {
                    s.displayBounds = resolved;
                  }
                } catch {
                  // ignore display bounds lookup errors
                }
              }
              if (s.ownership === "agentWorking") {
                s.statusText = "虚拟桌面已就绪";
              }
            }
          } else if (args.action === "status" && !isError) {
            const parsedDid = extractDisplayIdFromToolContent(content, meta);
            const parsedBounds = extractDisplayBoundsFromToolContent(content, meta);
            const parsedWid = extractWindowIdFromToolContent(content, meta);
            const runningState = extractAgentDesktopRunningState(content, meta);
            const isRunning = runningState === true || (runningState !== false && Boolean(parsedDid));
            if (isRunning) {
              s.mode = "agent-desktop";
              if (parsedDid) s.displayId = parsedDid;
              if (parsedBounds) s.displayBounds = parsedBounds;
              if (s.displayId) {
                s.windowId = `display:${s.displayId.replace(/^display:/, "")}`;
              } else if (parsedWid) {
                s.windowId = parsedWid;
              }
              if (s.platform === "macos" && s.displayId && !s.displayBounds && this.opts.resolveDisplayBounds) {
                try {
                  const resolved = await this.opts.resolveDisplayBounds(s.displayId);
                  if (resolved && resolved.width > 0 && resolved.height > 0) {
                    s.displayBounds = resolved;
                  }
                } catch {
                  // ignore display bounds lookup errors
                }
              }
              if (s.ownership === "agentWorking") {
                s.statusText = "虚拟桌面已就绪";
              }
            } else {
              if (s.mode === "agent-desktop") {
                s.mode = s.platform === "macos" ? "background" : "foreground";
                s.displayId = undefined;
                s.displayBounds = undefined;
                if (s.windowId?.startsWith("display:")) s.windowId = undefined;
              }
              if (s.ownership === "agentWorking") {
                s.statusText = "虚拟桌面未启动";
              }
            }
          } else if (args.action === "stop" && !isError) {
            forgetAppBinding(s);
            s.mode = s.platform === "macos" ? "background" : "foreground";
            s.displayId = undefined;
            s.displayBounds = undefined;
            if (s.windowId?.startsWith("display:")) s.windowId = undefined;
            s.consentPending = undefined;
            if (s.ownership === "agentWorking") {
              s.statusText = "虚拟桌面已关闭";
            }
            if (this.activeDesktopOwners.get(s.target) === s.sessionId) {
              this.activeDesktopOwners.delete(s.target);
            }
          }
        }

        // Extract returned screenshot frames and push to live Portal stream!
        let screenshotBase64: string | undefined;
        for (const item of content) {
          if (item.type === "image" && typeof item.data === "string" && item.data.length > 0) {
            screenshotBase64 = item.data;
            const rawMime = (item.mimeType || "image/png").toLowerCase();
            const mime: "image/jpeg" | "image/png" | "image/webp" =
              rawMime.includes("jpeg") || rawMime.includes("jpg")
                ? "image/jpeg"
                : rawMime.includes("webp")
                  ? "image/webp"
                  : "image/png";
            const rawBytes = Buffer.from(item.data, "base64");
            const dims = detectImageDimensions(rawBytes, mime);
            if (dims) {
              s.lastObservedImageDims = dims;
              const frame: ComputerUseFrameEvent = {
                mime,
                data: item.data,
                rawBytes,
                width: dims.width,
                height: dims.height,
                at: Date.now(),
              };
              s.lastFrame = frame;
              this.hooks.onSessionFrame?.(s.sessionId, frame);
            }
          }
        }

        // Inspect `_meta["opencu/actionOutcome"] === "unknown"` (force re-observation, forbid replay)
        if (outcomeUnknown) {
          s.needsObservation = true;
        }

        // Inspect structured errors & hard stop codes (`_meta["opencu/stop"]`, `_meta["opencu/error"]`, or `isError: true`)
        if (detectedErr.code && STOP_ERROR_CODES.has(detectedErr.code)) {
          this.latchPersonStop(
            s,
            detectedErr.code as "STOPPED_BY_PERSON" | "USER_STOPPED",
            detectedErr.message,
          );
          return {
            ok: false,
            sessionId: s.sessionId,
            portalId: s.portalId,
            platform: s.platform,
            mode: s.mode,
            ownership: "stoppedByPerson",
            tool,
            content,
            ...(meta ? { meta } : {}),
            isError: true,
            errorCode: detectedErr.code,
            errorMessage: detectedErr.message,
            ...(screenshotBase64 ? { screenshotBase64 } : {}),
            durationMs: Date.now() - t0,
          };
        }

        if (detectedErr.code === "AGENT_DESKTOP_IDLE_STOPPED") {
          forgetAppBinding(s);
          s.mode = s.platform === "macos" ? "background" : "foreground";
          s.displayId = undefined;
          s.displayBounds = undefined;
          s.consentPending = undefined;
          s.needsObservation = true;
          s.statusText = "虚拟桌面空闲自动关闭";
          if (this.activeDesktopOwners.get(s.target) === s.sessionId) {
            this.activeDesktopOwners.delete(s.target);
          }
          this.emitChanged(s);
          return {
            ok: false,
            sessionId: s.sessionId,
            portalId: s.portalId,
            platform: s.platform,
            mode: s.mode,
            ownership: s.ownership,
            tool,
            content,
            ...(meta ? { meta } : {}),
            isError: true,
            errorCode: "AGENT_DESKTOP_IDLE_STOPPED",
            errorMessage: detectedErr.message || "AGENT_DESKTOP_IDLE_STOPPED: 虚拟桌面因空闲已自动关闭",
            ...(screenshotBase64 ? { screenshotBase64 } : {}),
            durationMs: Date.now() - t0,
          };
        }

        if (s.platform !== "android" && appArg && !isError && !outcomeUnknown && initialMode === s.mode &&
            (MUTATION_TOOLS.has(tool) || tool === "get_app_state")) {
          const digest = CHROMIUM_APP.test(appArg) || normalized.ensureAppStateFirst ? browserStateDigest(rawRes) : undefined;
          if (normalized.ensureAppStateFirst && (!digest || !navigationBaseline || digest === navigationBaseline)) {
            content.push({ type: "text", text: "已发送导航按键，尚未确认页面变化。请用 get_app_state 核实，未重复发送回车。" });
          } else if (s.mode === "background" && tool === "press_key" && /^(return|enter)$/i.test(String(args.key)) &&
              this.isSameBoundApp(s, appArg) && digest && digest === s.browserStateDigest) {
            // A Return can also submit a form. Advise only, even if Chromium reports no change.
            content.push({ type: "text", text: "浏览器窗口标题和可见地址未检测到变化。若要打开网址，请核实当前页面后使用 open_url。未重复发送回车。" });
          }
          s.lastApp = appArg;
          const normKey = normalizeAppAliasKey(appArg);
          const aliasGroup = this.appAliasGroups.get(normKey);
          if (aliasGroup) {
            for (const alias of aliasGroup) s.boundAppAliases.add(alias);
          } else if (normKey) {
            s.boundAppAliases.add(normKey);
          }
          s.browserStateDigest = digest;
        }

        const emptyAxDetected =
          s.platform !== "android" &&
          tool === "get_app_state" &&
          !isError &&
          isEmptyAccessibilityTreeResponse(content, meta);
        if (emptyAxDetected && !content.some((c) => c.type === "text" && c.text?.includes("includeScreenshot"))) {
          content.push({ type: "text", text: OPENCU_EMPTY_AX_VISUAL_HINT });
        }

        const setValueFailed = s.platform !== "android" && tool === "set_value" && isError;
        if (setValueFailed && !content.some((c) => c.type === "text" && c.text?.includes("includeScreenshot"))) {
          content.push({ type: "text", text: OPENCU_SET_VALUE_VISUAL_HINT });
        }

        if (detectedErr.code === "PERSON_ACTIVE" || detectedErr.code === "AGENT_DISPLAY_PERSON_ACTIVE") {
          s.ownership = "agentHandoff";
          s.handoffReason = detectedErr.code;
          s.statusText = "检测到人工正在操作，已暂停让权";
          s.cursor = undefined;
        } else if (detectedErr.code === "SCREEN_LOCKED") {
          s.handoffReason = "SCREEN_LOCKED";
          s.statusText = "屏幕已锁定";
        } else if (outcomeUnknown) {
          s.statusText = "操作结果未知（需重新观察界面）";
        } else if (isError) {
          if (s.ownership === "agentWorking") {
            if (tool === "get_app_state") {
              s.statusText = s.targetApp ? `读取 ${s.targetApp} 状态失败` : "读取界面状态失败";
            } else if (tool === "set_value") {
              s.statusText = "设置控件值失败（需改用视觉操作）";
            } else {
              s.statusText = `${sanitizeCuActionLabel(tool, args)}失败`;
            }
          }
        } else if (OBSERVATION_TOOLS.has(tool)) {
          // Fresh get_app_state clears post-resume observation requirement!
          if (tool === "get_app_state" || tool === "get_screen_state" || tool === "observe") {
            s.needsObservation = false;
          }
          if (s.ownership === "agentWorking" && tool !== "agent_desktop") {
            s.statusText = emptyAxDetected
              ? s.targetApp
                ? `视觉观察 ${s.targetApp}`
                : "视觉观察窗口"
              : s.targetApp
                ? `观察 ${s.targetApp}`
                : sanitizeCuActionLabel(tool, args);
          }
        }

        const hasActiveSurfaceAfter = Boolean(
          s.displayId || s.windowId || s.targetApp || s.androidSerial || s.lastFrame,
        );
        if (!(isStatusOnlyDesktop && !hadActiveSurfaceBefore && !hasActiveSurfaceAfter)) {
          this.emitChanged(s);
        }

        if (MUTATION_TOOLS.has(tool) && !isError) {
          this.hooks.onSessionActionCompleted?.(s.sessionId, {
            tool,
            hadScreenshot: Boolean(screenshotBase64),
            at: Date.now(),
          });
        }

        const diagHint = isError
          ? formatOpenCuDiagnosticHint(detectedErr.code, detectedErr.message, s.platform) ??
            (setValueFailed ? OPENCU_SET_VALUE_VISUAL_HINT : undefined)
          : undefined;
        const enrichedErrorMessage =
          isError && detectedErr.message
            ? diagHint && !detectedErr.message.includes(diagHint)
              ? `${detectedErr.message}\n${diagHint}`
              : detectedErr.message
            : isError
              ? diagHint
              : undefined;

        return {
          ok: !isError,
          sessionId: s.sessionId,
          portalId: s.portalId,
          platform: s.platform,
          mode: s.mode,
          ownership: s.ownership,
          tool,
          content,
          ...(meta ? { meta } : {}),
          ...(isError ? { isError: true } : {}),
          ...(detectedErr.code ? { errorCode: detectedErr.code } : {}),
          ...(enrichedErrorMessage ? { errorMessage: enrichedErrorMessage } : {}),
          ...(screenshotBase64 ? { screenshotBase64 } : {}),
          ...(s.cursor ? { cursor: s.cursor } : {}),
          durationMs: Date.now() - t0,
        };
      } catch (err) {
        if (acquiredDesktopLock && !hadDesktopLockBefore && this.activeDesktopOwners.get(s.target) === s.sessionId) {
          this.activeDesktopOwners.delete(s.target);
        }
        const code = typeof (err as { code?: unknown })?.code === "string" ? String((err as { code: string }).code) : "RUNTIME_ERROR";
        const msg = err instanceof Error ? err.message : String(err);
        if (STOP_ERROR_CODES.has(code)) {
          this.latchPersonStop(s, code as "STOPPED_BY_PERSON" | "USER_STOPPED", msg);
        } else if (s.ownership === "agentWorking") {
          s.statusText =
            tool === "get_app_state"
              ? s.targetApp
                ? `读取 ${s.targetApp} 状态失败`
                : "读取界面状态失败"
              : `${sanitizeCuActionLabel(tool, args)}出错`;
          this.emitChanged(s);
        }
        return {
          ok: false,
          sessionId: s.sessionId,
          portalId: s.portalId,
          platform: s.platform,
          mode: s.mode,
          ownership: s.ownership,
          tool,
          isError: true,
          errorCode: code,
          errorMessage: msg,
          durationMs: Date.now() - t0,
        };
      } finally {
        if (acquiredAppLock && appLockKey && this.activeAppOwners.get(appLockKey) === s.sessionId) {
          this.activeAppOwners.delete(appLockKey);
        }
      }
    };

    // Control-lane multiplexing: if child is already initialized (e.g. blocked on a 60s macOS consent card),
    // dispatch `agent_desktop status/stop` immediately without head-of-line blocking behind `s.queue`.
    if (isControlLaneDesktop && s.child && s.mcpInitialized) {
      return executeToolCall();
    }
    return this.enqueue(s, executeToolCall);
  }

  /**
   * Lists MCP tools & server instructions for a persistent session (used by `hrp cu mcp`).
   * Loops on `nextCursor` pagination (required for Android OpenCU's 8-tools-per-page responses)
   * and resets `s.cachedTools` whenever the child subprocess restarts/reconnects.
   */
  async listSessionTools(params?: {
    sessionId?: string;
    target?: string;
    agentKey?: string;
  }): Promise<{
    sessionId: string;
    instructions?: string;
    tools: Array<Record<string, unknown>>;
  }> {
    const s = this.getOrCreateSession({
      sessionId: params?.sessionId,
      target: params?.target,
      agentKey: params?.agentKey,
    });
    s.lastActivityAt = Date.now();
    return this.enqueue(s, async () => {
      await this.ensureMcpConnected(s);
      if (!s.cachedTools) {
        const allTools: Array<Record<string, unknown>> = [];
        const seenCursors = new Set<string>();
        let cursor: string | undefined;
        for (let page = 0; page < 50; page += 1) {
          const reqParams = cursor ? { cursor } : {};
          const res = (await this.sendMcpRequest(
            s,
            "tools/list",
            reqParams,
            Math.min(30_000, this.resolveCallTimeoutMs()),
          )) as
            | { tools?: Array<Record<string, unknown>>; nextCursor?: string }
            | undefined;
          if (Array.isArray(res?.tools)) {
            allTools.push(...res.tools);
          }
          const next = typeof res?.nextCursor === "string" && res.nextCursor.trim() ? res.nextCursor.trim() : undefined;
          if (!next || seenCursors.has(next)) break;
          seenCursors.add(next);
          cursor = next;
        }
        s.cachedTools = allTools;
      }
      return {
        sessionId: s.sessionId,
        ...(s.serverInstructions ? { instructions: s.serverInstructions } : {}),
        tools: s.cachedTools,
      };
    });
  }

  subscribeSessionNotifications(sessionId: string, cb: (ev: McpNotificationEvent) => void): () => void {
    const s = this.sessionsById.get(sessionId);
    if (!s) return () => {};
    s.notificationListeners.add(cb);
    return () => {
      s.notificationListeners.delete(cb);
    };
  }

  /**
   * Human takeover: switches ownership to `"user"` without tearing down the virtual desktop
   * or closing OpenCU, blocking AI mutations with `USER_TAKEN_OVER`.
   */
  async takeover(params: RpcMethods["cu.takeover"]["params"]): Promise<RpcResult<"cu.takeover">> {
    if (params.actor !== "user") {
      throw Object.assign(new Error("FORBIDDEN: 仅人工操作者允许接管会话"), { code: "forbidden" });
    }
    const s = this.sessionsById.get(params.sessionId);
    if (!s) {
      throw Object.assign(new Error(`会话 ${params.sessionId} 不存在或已关闭`), { code: "not_found" });
    }
    if (s.stoppedPermanent || s.ownership === "stoppedByPerson") {
      throw Object.assign(new Error("STOPPED_BY_PERSON: 会话已被人工急停，无法切换为接管状态"), { code: "bad_request" });
    }
    s.ownership = "user";
    s.handoffReason = undefined;
    s.statusText = "人工已接管";
    s.cursor = undefined;
    s.lastActivityAt = Date.now();
    this.emitChanged(s);
    return {
      ok: true,
      sessionId: s.sessionId,
      ownership: s.ownership,
      portalId: s.portalId,
    };
  }

  /**
   * Human hand-back to AI: restores `"agentWorking"` and enforces `needsObservation = true`
   * so the agent MUST run a fresh `get_app_state` before any coordinate/index mutation.
   */
  async resume(params: RpcMethods["cu.resume"]["params"]): Promise<RpcResult<"cu.resume">> {
    if (params.actor !== "user") {
      throw Object.assign(new Error("FORBIDDEN: 仅人工操作者允许交还 AI 控制权"), { code: "forbidden" });
    }
    const s = this.sessionsById.get(params.sessionId);
    if (!s) {
      throw Object.assign(new Error(`会话 ${params.sessionId} 不存在或已关闭`), { code: "not_found" });
    }
    if (s.stoppedPermanent || s.ownership === "stoppedByPerson") {
      throw Object.assign(
        new Error("STOPPED_BY_PERSON: 已人工急停的会话永久锁定，请由人工明确授权后新建会话"),
        { code: "bad_request" },
      );
    }
    s.ownership = "agentWorking";
    s.needsObservation = true;
    s.handoffReason = undefined;
    s.statusText = "已交还 AI（等待重新观察界面）";
    s.lastActivityAt = Date.now();
    this.emitChanged(s);
    return {
      ok: true,
      sessionId: s.sessionId,
      ownership: s.ownership,
      portalId: s.portalId,
    };
  }

  /**
   * Hard human emergency stop: permanently latches `stoppedByPerson`, cancels in-flight
   * calls, closes stdin cleanly, and NEVER auto-reconnects.
   */
  async stop(params: RpcMethods["cu.stop"]["params"]): Promise<RpcResult<"cu.stop">> {
    if (params.actor !== "user") {
      throw Object.assign(new Error("FORBIDDEN: 仅人工操作者允许执行急停"), { code: "forbidden" });
    }
    const targets: CuSession[] = [];
    if (params.all) {
      targets.push(...this.sessionsById.values());
    } else if (params.sessionId) {
      const found = this.sessionsById.get(params.sessionId);
      if (found) targets.push(found);
    } else {
      targets.push(...this.sessionsById.values());
    }

    const stoppedSessions: string[] = [];
    for (const s of targets) {
      this.latchPersonStop(s, "STOPPED_BY_PERSON", params.reason || "用户点击急停");
      stoppedSessions.push(s.sessionId);
    }
    return {
      ok: true,
      stoppedSessions,
      ownership: "stoppedByPerson",
    };
  }

  /**
   * Captures a frame for an Android session:
   * - Display 0 (`!displayId || displayId === "0"`): `adb -s <serial> exec-out screencap -p` (fallback to latest OpenCU screenshot).
   * - Virtual Display (`displayId > 0`): returns latest OpenCU screenshot frame (never clobbers Display 0).
   */
  async captureAndroidFrame(sessionId: string): Promise<ComputerUseFrameEvent | null> {
    const s = this.sessionsById.get(sessionId);
    if (!s || s.platform !== "android") return null;

    // Virtual display > 0: screencap always grabs Display 0 on Android 14+, so serve OpenCU's frame directly.
    if (s.displayId && s.displayId !== "0") {
      return s.lastFrame ?? null;
    }

    if (s.androidSerial) {
      const adb = discoverAdbBinary(this.opts.runtimeDeps) ?? "adb";
      const execRaw = this.opts.execAdbRaw ?? execRawBuffer;
      const r = await execRaw(adb, ["-s", s.androidSerial, "exec-out", "screencap", "-p"], 4_000, this.opts.runtimeDeps?.env).catch(
        () => null,
      );
      if (r && r.code === 0 && r.stdout.byteLength > 24) {
        const dims = detectImageDimensions(r.stdout, "image/png");
        if (dims) {
          const frame: ComputerUseFrameEvent = {
            mime: "image/png",
            data: r.stdout.toString("base64"),
            rawBytes: r.stdout,
            width: dims.width,
            height: dims.height,
            at: Date.now(),
          };
          s.lastFrame = frame;
          if (!s.androidScreen) {
            s.androidScreen = { width: dims.width, height: dims.height };
          }
          return frame;
        }
      }
    }

    return s.lastFrame ?? null;
  }

  /**
   * Forwards remote human takeover input from Portal viewers:
   * - Android: injects via `adb -s <serial> shell input [-d <displayId>] tap|swipe|text|keyevent`.
   * - Desktop OSes: signals PortalManager to route via `osCapture.injectInput`.
   */
  async dispatchPortalInput(
    sessionId: string,
    input: PortalInputAction,
  ): Promise<{ handled: boolean; delegateToOsCapture?: boolean; targetWindowId?: string }> {
    const s = this.sessionsById.get(sessionId);
    if (!s) throw new Error(`Computer Use 会话 ${sessionId} 不存在或已关闭`);
    if (s.ownership !== "user") {
      throw new Error("当前会话未处于人工接管状态，请先点击「接管」后再操作画面");
    }

    if (s.platform !== "android") {
      if (s.platform === "macos" && s.mode === "agent-desktop" && s.displayId) {
        return {
          handled: false,
          delegateToOsCapture: true,
          targetWindowId: `display:${s.displayId.replace(/^display:/, "")}`,
        };
      }
      if (!s.windowId) {
        throw new Error("目标窗口未绑定或已失联，拒绝将输入扩大到整屏");
      }
      return { handled: false, delegateToOsCapture: true, targetWindowId: s.windowId };
    }

    if (!s.androidSerial) {
      throw new Error("Android 会话缺少设备序列号，无法注入接管输入");
    }
    const adb = discoverAdbBinary(this.opts.runtimeDeps) ?? "adb";
    const execBin = this.opts.execBin ?? this.opts.runtimeDeps?.execBin ?? defaultRuntimeExec;
    const displayArgs = s.displayId && /^\d+$/.test(s.displayId) ? ["-d", s.displayId] : [];

    // Resolve physical Android display resolution via `_meta["opencu/screen"]` or `adb shell wm size`
    // (NEVER use scaled JPEG `_meta["opencu/screenshot"]` dimensions for `adb shell input tap/swipe`!)
    if (!s.androidScreen) {
      const wmArgs =
        s.displayId && /^\d+$/.test(s.displayId) && s.displayId !== "0"
          ? ["-s", s.androidSerial, "shell", "wm", "size", "-d", s.displayId]
          : ["-s", s.androidSerial, "shell", "wm", "size"];
      let wmRes = await execBin(adb, wmArgs, 3_000, this.opts.runtimeDeps?.env).catch(() => null);
      let dims = wmRes?.code === 0 ? parseAdbWmSizeOutput(wmRes.stdout) : null;
      if (!dims && displayArgs.length > 0) {
        wmRes = await execBin(
          adb,
          ["-s", s.androidSerial, "shell", "wm", "size"],
          3_000,
          this.opts.runtimeDeps?.env,
        ).catch(() => null);
        dims = wmRes?.code === 0 ? parseAdbWmSizeOutput(wmRes.stdout) : null;
      }
      if (dims) {
        s.androidScreen = {
          width: dims.width,
          height: dims.height,
          ...(s.androidScreenshotDims
            ? { imageWidth: s.androidScreenshotDims.width, imageHeight: s.androidScreenshotDims.height }
            : {}),
        };
      }
    }

    const screenW = s.androidScreen?.width ?? s.lastFrame?.width ?? 1080;
    const screenH = s.androidScreen?.height ?? s.lastFrame?.height ?? 2400;
    const toPx = (nx: number, ny: number) => ({
      x: Math.round(Math.max(0, Math.min(1, nx)) * screenW),
      y: Math.round(Math.max(0, Math.min(1, ny)) * screenH),
    });

    if (input.type === "pointer") {
      const pt = toPx(input.nx, input.ny);
      if (input.action === "move") {
        s.androidLastPointer = pt;
        return { handled: true };
      }
      if (input.action === "down") {
        s.androidDragStart = { x: pt.x, y: pt.y, at: Date.now() };
        s.androidDragSwiped = false;
        s.androidLastPointer = pt;
        return { handled: true };
      }
      if (input.action === "up") {
        const start = s.androidDragStart;
        const alreadySwiped = Boolean(s.androidDragSwiped);
        s.androidDragStart = undefined;
        s.androidDragSwiped = false;
        s.androidLastPointer = pt;
        if (start && !alreadySwiped) {
          const dist = Math.hypot(pt.x - start.x, pt.y - start.y);
          if (dist >= 8) {
            const durMs = Math.max(120, Math.min(600, Date.now() - start.at));
            await execBin(
              adb,
              [
                "-s",
                s.androidSerial,
                "shell",
                "input",
                ...displayArgs,
                "swipe",
                String(start.x),
                String(start.y),
                String(pt.x),
                String(pt.y),
                String(durMs),
              ],
              5_000,
              this.opts.runtimeDeps?.env,
            );
          }
        }
        return { handled: true };
      }
      if (input.action === "click" || input.action === "dblclick") {
        s.androidDragStart = undefined;
        s.androidDragSwiped = false;
        s.androidLastPointer = pt;
        await execBin(
          adb,
          ["-s", s.androidSerial, "shell", "input", ...displayArgs, "tap", String(pt.x), String(pt.y)],
          5_000,
          this.opts.runtimeDeps?.env,
        );
        if (input.action === "dblclick") {
          await execBin(
            adb,
            ["-s", s.androidSerial, "shell", "input", ...displayArgs, "tap", String(pt.x), String(pt.y)],
            5_000,
            this.opts.runtimeDeps?.env,
          );
        }
        return { handled: true };
      }
      if (input.action === "drag") {
        const rawInput = input as { fromNx?: number; fromNy?: number; durationMs?: number };
        const fromPt =
          typeof rawInput.fromNx === "number" && typeof rawInput.fromNy === "number"
            ? toPx(rawInput.fromNx, rawInput.fromNy)
            : s.androidDragStart
              ? { x: s.androidDragStart.x, y: s.androidDragStart.y }
              : s.androidLastPointer
                ? { x: s.androidLastPointer.x, y: s.androidLastPointer.y }
                : { x: pt.x, y: pt.y };
        const durMs =
          typeof rawInput.durationMs === "number" && Number.isFinite(rawInput.durationMs)
            ? Math.max(80, Math.min(2000, Math.round(rawInput.durationMs)))
            : 220;
        await execBin(
          adb,
          [
            "-s",
            s.androidSerial,
            "shell",
            "input",
            ...displayArgs,
            "swipe",
            String(fromPt.x),
            String(fromPt.y),
            String(pt.x),
            String(pt.y),
            String(durMs),
          ],
          5_000,
          this.opts.runtimeDeps?.env,
        );
        s.androidDragSwiped = true;
        s.androidDragStart = { x: pt.x, y: pt.y, at: Date.now() };
        s.androidLastPointer = pt;
        return { handled: true };
      }
      return { handled: true };
    }

    if (input.type === "wheel") {
      const pt = toPx(input.nx, input.ny);
      const dy = Math.max(-400, Math.min(400, Math.round(-input.deltaY * 1.5)));
      const dx = Math.max(-300, Math.min(300, Math.round(-input.deltaX * 1.5)));
      const toX = Math.max(0, Math.min(screenW, pt.x + dx));
      const toY = Math.max(0, Math.min(screenH, pt.y + dy));
      await execBin(
        adb,
        [
          "-s",
          s.androidSerial,
          "shell",
          "input",
          ...displayArgs,
          "swipe",
          String(pt.x),
          String(pt.y),
          String(toX),
          String(toY),
          "180",
        ],
        5_000,
        this.opts.runtimeDeps?.env,
      );
      return { handled: true };
    }

    if (input.type === "text" && input.text) {
      // Android `adb shell input text` ONLY supports printable ASCII; sending UTF-8/CJK directly
      // silently drops or corrupts characters.
      if (/^[\x20-\x7e]+$/.test(input.text)) {
        const escaped = escapeAndroidInputText(input.text);
        await execBin(
          adb,
          ["-s", s.androidSerial, "shell", "input", ...displayArgs, "text", escaped],
          5_000,
          this.opts.runtimeDeps?.env,
        );
        return { handled: true };
      }

      // Non-ASCII / Unicode / multiline text: prefer live OpenCU Android `paste` tool (clipboard + KEYCODE_PASTE)
      if (s.child && s.mcpInitialized) {
        try {
          const res = (await this.sendMcpRequest(
            s, "tools/call", { name: "paste", arguments: { app: s.targetApp || "current", text: input.text, format: "text" } }, 10_000,
          )) as { isError?: boolean } | undefined;
          if (!res?.isError) return { handled: true };
        } catch {
          // Fall through to ADBKeyboard base64 broadcast check
        }
      }

      // Secondary safe fallback: ADBKeyboard base64 broadcast (never silently corrupt via `input text`)
      const b64 = Buffer.from(input.text, "utf8").toString("base64");
      const bc = await execBin(
        adb, ["-s", s.androidSerial, "shell", "am", "broadcast", "-a", "ADB_INPUT_B64", "--es", "msg", b64], 5_000, this.opts.runtimeDeps?.env,
      ).catch(() => null);
      if (bc && bc.code === 0 && /result=-1\b/i.test(bc.stdout)) return { handled: true };
      throw new Error(
        "ANDROID_NON_ASCII_INPUT_UNSUPPORTED: Android `adb shell input text` 仅支持 ASCII，无法直接输入中文/Unicode；请保持 OpenCU 引擎在线以通过剪贴板粘贴，或安装 ADBKeyboard。",
      );
    }

    if (input.type === "key" && input.key) {
      const keycode = mapKeyToAndroidKeyevent(input.key);
      if (keycode) {
        await execBin(adb, ["-s", s.androidSerial, "shell", "input", ...displayArgs, "keyevent", keycode], 5_000, this.opts.runtimeDeps?.env);
      }
      return { handled: true };
    }

    return { handled: true };
  }

  async closeSession(sessionId: string): Promise<void> {
    const s = this.sessionsById.get(sessionId);
    if (!s) return;
    s.closing = true;
    this.releaseLocksForSession(s.sessionId);
    for (const [id, pending] of s.pendingCalls) {
      clearTimeout(pending.timer);
      s.pendingCalls.delete(id);
      pending.reject(Object.assign(new Error("SESSION_CLOSED: 会话已关闭"), { code: "SESSION_CLOSED" }));
    }
    this.closeChildCleanly(s);
    this.teardownMacEventSock(s);
    this.sessions.delete(s.sessionKey);
    this.sessionsById.delete(s.sessionId);
    this.hooks.onSessionClosed?.(s.sessionId);
    if (this.activeSessionCount() === 0) notifySharedOpenCuSessionsIdle();
  }

  /** Reclaims idle MCP subprocess sessions spawned from an older OpenCU version while sparing active in-flight sessions. */
  async reclaimIdleOutdatedSessions(newVersion: string): Promise<{ closed: number; activeDeferred: number }> {
    const targetVer = newVersion.trim().replace(/^v+/i, "");
    let closed = 0;
    let activeDeferred = 0;
    for (const s of [...this.sessionsById.values()]) {
      if (s.closing || s.stoppedPermanent || !s.child) continue;
      const runningVer = (s.installedVersion ?? "").trim().replace(/^v+/i, "");
      if (targetVer && runningVer === targetVer) continue;
      if (s.pendingCalls.size > 0 || Boolean(s.consentPending)) {
        activeDeferred += 1;
        continue;
      }
      this.log("info", "cu.upgrade", `reclaiming idle outdated session ${s.sessionId} (v${runningVer || "unknown"} -> v${targetVer})`, { sessionId: s.sessionId });
      await this.closeSession(s.sessionId);
      closed += 1;
    }
    return { closed, activeDeferred };
  }

  private async reapIdleSessions(): Promise<void> {
    const gcMs = Math.max(500, this.opts.idleGcMs ?? DEFAULT_CU_IDLE_GC_MS);
    const now = Date.now();
    for (const s of [...this.sessionsById.values()]) {
      if (s.pendingCalls.size > 0 || s.stoppedPermanent) continue;
      if (now - s.lastActivityAt >= gcMs) {
        this.log("info", "cu.gc", `closing idle session ${s.sessionId}`, { sessionId: s.sessionId, target: s.target });
        await this.closeSession(s.sessionId);
      }
    }
  }

  async shutdown(): Promise<void> {
    if (this.idleTimer) { clearInterval(this.idleTimer); this.idleTimer = null; }
    for (const id of [...this.sessionsById.keys()]) await this.closeSession(id);
  }
}
