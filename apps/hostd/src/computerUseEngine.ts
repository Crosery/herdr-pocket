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
import { randomBytes } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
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

export const MIN_CU_CALL_TIMEOUT_MS = 135_000;
export const DEFAULT_CU_IDLE_GC_MS = 10 * 60 * 1000;

const STOP_ERROR_CODES = new Set(["STOPPED_BY_PERSON", "USER_STOPPED"]);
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

const OBSERVATION_TOOLS = new Set([
  "get_app_state",
  "list_apps",
  "agent_desktop",
  "get_screen_state",
  "observe",
]);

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
  windowId?: string;
  windowBounds?: { x: number; y: number; width: number; height: number };
  displayId?: string;
  androidSerial?: string;
  androidScreen?: { width: number; height: number; imageWidth?: number; imageHeight?: number };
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

/**
 * Parses an OpenCU macOS `CompanionEventPayload` (`OPENCU_EVENT_SOCK`) into a
 * normalized `0..1000` cursor overlay (privacy-safe by construction).
 */
export function parseOpenCuCompanionCursor(ev: OpenCuCompanionEvent): BrowserCursorOverlay | undefined {
  const win = ev.window;
  const act = ev.action;
  if (!win || !act || win.width <= 0 || win.height <= 0) return undefined;
  const pt = act.point ?? act.to ?? act.from;
  if (!pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.y)) return undefined;
  const op = act.kind || "click";
  return normalizeCuCursor({
    x: pt.x,
    y: pt.y,
    ...(act.from ? { fromX: act.from.x, fromY: act.from.y } : {}),
    originX: win.x,
    originY: win.y,
    refWidth: win.width,
    refHeight: win.height,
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
 * Extracts Android screen dimensions and indexed element bounds from OpenCU's
 * `_meta["opencu/screen"]` and `_meta["opencu/elements"]` metadata.
 */
export function extractAndroidMetaGeometry(meta: Record<string, unknown> | undefined): {
  screen?: { width: number; height: number; imageWidth?: number; imageHeight?: number };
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
  const rawShot = meta["opencu/screenshot"];
  if (rawShot && typeof rawShot === "object") {
    const sh = rawShot as Record<string, unknown>;
    if (sh.display !== undefined && sh.display !== null) {
      displayId = String(sh.display);
    }
    const sw = Number(sh.width);
    const shh = Number(sh.height);
    if (Number.isFinite(sw) && sw > 0 && Number.isFinite(shh) && shh > 0) {
      if (screen) {
        screen.imageWidth = sw;
        screen.imageHeight = shh;
      } else {
        screen = { width: sw, height: shh, imageWidth: sw, imageHeight: shh };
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

  return { screen, elements, ...(displayId ? { displayId } : {}) };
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

function detectImageDimensions(buf: Buffer, mime: string): { width: number; height: number } {
  // PNG header: 8-byte signature + IHDR length(4) + "IHDR"(4) + width(4 BE) + height(4 BE)
  if (buf.byteLength >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    const w = buf.readUInt32BE(16);
    const h = buf.readUInt32BE(20);
    if (w > 0 && h > 0 && w < 16384 && h < 16384) return { width: w, height: h };
  }
  // JPEG SOF0/SOF2 marker scan
  if ((mime.includes("jpeg") || mime.includes("jpg")) && buf.byteLength >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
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
  return { width: 1280, height: 800 };
}

function detectErrorCodeFromContent(
  meta: Record<string, unknown> | undefined,
  content: Array<{ type: string; text?: string }> | undefined,
  isError: boolean,
): { code?: string; message?: string } {
  const metaErr = typeof meta?.["opencu/error"] === "string" ? meta["opencu/error"].trim() : undefined;
  const textCombined = (content ?? [])
    .filter((c) => c.type === "text" && typeof c.text === "string")
    .map((c) => c.text!)
    .join("\n")
    .trim();

  if (metaErr) {
    return { code: metaErr, message: textCombined || metaErr };
  }
  const stopMatch = /\b(STOPPED_BY_PERSON|USER_STOPPED|PERSON_ACTIVE|AGENT_DISPLAY_PERSON_ACTIVE|AGENT_DESKTOP_IDLE_STOPPED|SCREEN_LOCKED|OBSERVATION_REQUIRED|DEVICE_UNAVAILABLE|UNSUPPORTED_PLATFORM)\b/.exec(
    textCombined,
  );
  if (stopMatch) {
    return { code: stopMatch[1]!, message: textCombined };
  }
  if (isError) {
    const prefixMatch = /^([A-Z][A-Z0-9_]{2,40})\s*:/.exec(textCombined);
    return {
      code: prefixMatch?.[1] || "TOOL_ERROR",
      message: textCombined || "Computer Use tool returned an error",
    };
  }
  return {};
}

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
    return `${agentKey?.trim() || "cli"}|${target}`;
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
      upstreamVersion: OPENCU_UPSTREAM.version,
      upstreamRepoUrl: OPENCU_UPSTREAM.repoUrl,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
    };
  }

  private emitChanged(s: CuSession): void {
    s.updatedAt = Date.now();
    this.hooks.onSessionChanged?.(this.toPortalSnapshot(s));
  }

  listSessions(): ComputerUseSessionSummary[] {
    return [...this.sessionsById.values()]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((s) => this.toSummary(s));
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
    const install = discoverOpenCuRuntime(this.opts.runtimeDeps);
    const adbBin = discoverAdbBinary(this.opts.runtimeDeps);
    let devices: RpcResult<"cu.status">["devices"];
    if (opts?.includeDevices) {
      const devRes = await listComputerUseDevices(this.opts.runtimeDeps);
      devices = [devRes.host, ...devRes.android];
    }
    return {
      enabled: Boolean(opts?.enabled),
      installed: install.installed,
      platform: caps.platform,
      arch: caps.arch,
      supported: caps.supported,
      backgroundControlSupported: caps.backgroundControlSupported,
      agentDesktopSupported: caps.agentDesktopSupported,
      androidAdbAvailable: Boolean(adbBin),
      ...(install.version ? { version: install.version } : {}),
      ...(install.installPath ? { installPath: install.installPath } : {}),
      source: install.source,
      upstream: { ...OPENCU_UPSTREAM, version: install.version || OPENCU_VERSION },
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
    if (params.sessionId) {
      const byId = this.sessionsById.get(params.sessionId);
      if (byId) return byId;
    }

    const norm = this.normalizeTarget(params.target);
    const key = this.makeSessionKey(params.agentKey, norm.target);
    const existing = this.sessions.get(key);
    if (existing) return existing;

    const sessionId = params.sessionId?.trim() || `cu-${randomBytes(4).toString("hex")}`;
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
   * using python3 when available. Gracefully degrades to undefined if unavailable.
   */
  private startMacEventSockListener(s: CuSession): string | undefined {
    const plat = this.opts.runtimeDeps?.platform ?? process.platform;
    if (plat !== "darwin" || this.opts.enableMacEventSock === false || this.opts.spawnOpenCu) {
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

      if (helper.stdout) {
        const rl = createInterface({ input: helper.stdout });
        s.eventSockRl = rl;
        rl.on("line", (line) => {
          const trimmed = line.trim();
          if (!trimmed) return;
          try {
            const ev = JSON.parse(trimmed) as OpenCuCompanionEvent;
            this.ingestCompanionEvent(s.sessionId, ev);
          } catch {
            // ignore malformed datagrams
          }
        });
      }

      helper.on("error", () => {
        this.teardownMacEventSock(s);
      });
      helper.on("exit", () => {
        if (s.eventSockHelper === helper) {
          s.eventSockHelper = null;
        }
      });

      return sockPath;
    } catch {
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

    if (ev.app?.name) s.targetApp = ev.app.name;
    if (ev.window && ev.window.width > 0 && ev.window.height > 0) {
      if (ev.window.id) s.windowId = String(ev.window.id);
      s.windowBounds = {
        x: ev.window.x,
        y: ev.window.y,
        width: ev.window.width,
        height: ev.window.height,
      };
    }

    if (ev.event === "stopped") {
      this.latchPersonStop(s, "STOPPED_BY_PERSON", "人工已通过本机停止 OpenCU 会话");
      return;
    }

    if (s.ownership === "agentWorking") {
      const cursor = parseOpenCuCompanionCursor(ev);
      if (cursor) {
        s.cursor = cursor;
        s.statusText = cursor.label;
      } else if (ev.event === "action_done") {
        s.statusText = ev.action?.kind ? sanitizeCuActionLabel(ev.action.kind) : s.statusText;
      }
      this.emitChanged(s);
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
    s.stdoutRl?.close();
    s.stdoutRl = null;
    if (!child) return;

    try {
      child.stdin?.end();
    } catch {
      // ignore
    }
    const killTimer = setTimeout(() => {
      try {
        if (!child.killed && child.exitCode === null) {
          child.kill("SIGTERM");
        }
      } catch {
        // ignore
      }
    }, 1500);
    killTimer.unref?.();
  }

  private async ensureMcpConnected(s: CuSession): Promise<void> {
    if (s.stoppedPermanent || s.ownership === "stoppedByPerson") {
      const code = s.stopCode ?? "STOPPED_BY_PERSON";
      throw Object.assign(new Error(`${code}: 会话已被人工急停，禁止自动重连。`), { code });
    }
    if (s.child && s.mcpInitialized) return;

    const installation = discoverOpenCuRuntime(this.opts.runtimeDeps);
    const baseEnv: NodeJS.ProcessEnv = {
      ...(this.opts.runtimeDeps?.env ?? process.env),
      OPENCU_AGENT_ID: s.agentKey || s.sessionId,
      OPENCU_AGENT_NAME: "Herdr Pocket",
      OPENCU_AGENT_COLOR: "#F472B6",
    };

    const eventSock = this.startMacEventSockListener(s);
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
      const args = [...installation.androidArgs, ...(s.androidSerial ? ["--serial", s.androidSerial] : [])];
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

    const failPending = (reason: string, code = "PROCESS_EXITED") => {
      if (s.child === child) {
        s.child = null;
        s.mcpInitialized = false;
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
      const txt = chunk.toString("utf8").trim();
      if (!txt) return;
      const stopHit = /\b(STOPPED_BY_PERSON|USER_STOPPED)\b/.exec(txt);
      if (stopHit) {
        this.latchPersonStop(s, stopHit[1] as "STOPPED_BY_PERSON" | "USER_STOPPED", txt.slice(0, 200));
      }
    });
    child.on("error", (err) => {
      if (!s.stoppedPermanent && !s.closing) {
        failPending(`OpenCU process error: ${err.message}`, "PROCESS_ERROR");
      }
    });
    child.on("exit", (code, signal) => {
      if (!s.stoppedPermanent && !s.closing) {
        failPending(`OpenCU exited (code=${code ?? "null"}, signal=${signal ?? "none"})`, "PROCESS_EXITED");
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
        clientInfo: { name: "herdr-pocket-hostd", version: OPENCU_VERSION },
      },
      Math.min(30_000, this.resolveCallTimeoutMs()),
    )) as { instructions?: string } | undefined;

    if (initRes && typeof initRes.instructions === "string") {
      s.serverInstructions = initRes.instructions;
    }
    this.sendMcpNotification(s, "notifications/initialized", {});
    s.mcpInitialized = true;
    this.emitChanged(s);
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
      s.mode = s.platform === "macos" ? "background" : "foreground";
      s.displayId = undefined;
      s.statusText = "虚拟桌面空闲自动关闭";
      this.activeDesktopOwners.delete(s.target);
      this.emitChanged(s);
    }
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
    const refW = s.lastObservedImageDims?.width ?? s.windowBounds?.width ?? s.androidScreen?.imageWidth ?? s.androidScreen?.width ?? 1280;
    const refH = s.lastObservedImageDims?.height ?? s.windowBounds?.height ?? s.androidScreen?.imageHeight ?? s.androidScreen?.height ?? 800;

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
    const tool = params.tool?.trim();
    if (!tool) {
      throw new Error("cu.act 缺少 tool 参数");
    }
    const args = params.args && typeof params.args === "object" ? { ...params.args } : {};

    const s = this.getOrCreateSession({
      sessionId: params.sessionId,
      target: params.target,
      agentKey: params.agentKey,
    });
    s.lastActivityAt = Date.now();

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

    // 1. Hard Human Kill-Switch Latch check (NEVER bypass or auto-reconnect)
    const isStatusOnlyDesktop = tool === "agent_desktop" && args.action === "status";
    if ((s.stoppedPermanent || s.ownership === "stoppedByPerson") && !isStatusOnlyDesktop) {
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

    // 2. Human Takeover gate: block AI calls while human owns the session
    if (actor === "agent" && s.ownership === "user") {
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

    // 4. Single-owner concurrency locks (app mutation & agent_desktop exclusivity)
    const appArg = typeof args.app === "string" ? args.app.trim() : undefined;
    const appLockKey = appArg && MUTATION_TOOLS.has(tool) ? `${s.target}|${appArg.toLowerCase()}` : null;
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
    }
    if (tool === "agent_desktop" && args.action === "start") {
      const desktopOwner = this.activeDesktopOwners.get(s.target);
      if (desktopOwner && desktopOwner !== s.sessionId) {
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
    }

    return this.enqueue(s, async () => {
      // Re-check gates inside serialized queue (in case takeover/stop happened while queued!)
      if (s.stoppedPermanent || s.ownership === "stoppedByPerson") {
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
      if (actor === "agent" && s.ownership === "user") {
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
          errorMessage: "USER_TAKEN_OVER: 当前会话正由人工接管。",
          durationMs: Date.now() - t0,
        };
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

      if (appArg) s.targetApp = appArg;
      if (appLockKey) this.activeAppOwners.set(appLockKey, s.sessionId);

      try {
        await this.ensureMcpConnected(s);

        if (s.ownership === "agentWorking") {
          this.synthesizePreActionCursor(s, tool, args);
        }

        const timeoutMs = this.resolveCallTimeoutMs(params.timeoutMs);
        const rawRes = (await this.sendMcpRequest(
          s,
          "tools/call",
          { name: tool, arguments: args },
          timeoutMs,
        )) as {
          content?: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
          isError?: boolean;
          _meta?: Record<string, unknown>;
        };

        s.lastActivityAt = Date.now();
        const content = Array.isArray(rawRes?.content) ? rawRes.content : [];
        const meta = rawRes?._meta && typeof rawRes._meta === "object" ? rawRes._meta : undefined;
        const isError = Boolean(rawRes?.isError);

        // Extract Android geometry & display metadata
        const androidGeo = extractAndroidMetaGeometry(meta);
        if (androidGeo.screen) s.androidScreen = androidGeo.screen;
        if (androidGeo.elements.size > 0) s.androidElements = androidGeo.elements;
        if (androidGeo.displayId) s.displayId = androidGeo.displayId;

        // Extract desktop window / display metadata if provided
        if (meta) {
          if (meta["opencu/displayId"] !== undefined) s.displayId = String(meta["opencu/displayId"]);
          if (meta["opencu/display"] && typeof meta["opencu/display"] === "object") {
            const d = meta["opencu/display"] as Record<string, unknown>;
            if (d.id !== undefined) s.displayId = String(d.id);
          }
          if (meta["opencu/window"] && typeof meta["opencu/window"] === "object") {
            const w = meta["opencu/window"] as Record<string, unknown>;
            if (w.id !== undefined) s.windowId = String(w.id);
            const box = parseBoundsLike(w);
            if (box) s.windowBounds = box;
          }
        }

        // Track agent_desktop lifecycle transitions
        if (tool === "agent_desktop" && !isError) {
          if (args.action === "start") {
            s.mode = "agent-desktop";
            this.activeDesktopOwners.set(s.target, s.sessionId);
            // Parse displayId from text if not in _meta
            if (!s.displayId) {
              const txt = content.map((c) => c.text ?? "").join("\n");
              const dm = /display(?:Id|_id|\s+id)?[:=\s]+(\d+)/i.exec(txt);
              if (dm?.[1]) s.displayId = dm[1];
            }
          } else if (args.action === "stop") {
            s.mode = s.platform === "macos" ? "background" : "foreground";
            s.displayId = undefined;
            this.activeDesktopOwners.delete(s.target);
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

        // Inspect errors & hard stop codes
        const detectedErr = detectErrorCodeFromContent(meta, content, isError);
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

        if (detectedErr.code === "PERSON_ACTIVE" || detectedErr.code === "AGENT_DISPLAY_PERSON_ACTIVE") {
          s.ownership = "agentHandoff";
          s.handoffReason = detectedErr.code;
          s.statusText = "检测到人工正在操作，已暂停让权";
          s.cursor = undefined;
        } else if (detectedErr.code === "SCREEN_LOCKED") {
          s.handoffReason = "SCREEN_LOCKED";
          s.statusText = "屏幕已锁定";
        } else if (!isError && OBSERVATION_TOOLS.has(tool)) {
          // Fresh get_app_state clears post-resume observation requirement!
          if (tool === "get_app_state" || tool === "get_screen_state" || tool === "observe") {
            s.needsObservation = false;
          }
          if (s.ownership === "agentWorking") {
            s.statusText = s.targetApp ? `观察 ${s.targetApp}` : sanitizeCuActionLabel(tool, args);
          }
        }

        this.emitChanged(s);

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
          ...(detectedErr.message && isError ? { errorMessage: detectedErr.message } : {}),
          ...(screenshotBase64 ? { screenshotBase64 } : {}),
          ...(s.cursor ? { cursor: s.cursor } : {}),
          durationMs: Date.now() - t0,
        };
      } catch (err) {
        const code = typeof (err as { code?: unknown })?.code === "string" ? String((err as { code: string }).code) : "RUNTIME_ERROR";
        const msg = err instanceof Error ? err.message : String(err);
        if (STOP_ERROR_CODES.has(code)) {
          this.latchPersonStop(s, code as "STOPPED_BY_PERSON" | "USER_STOPPED", msg);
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
        if (appLockKey && this.activeAppOwners.get(appLockKey) === s.sessionId) {
          this.activeAppOwners.delete(appLockKey);
        }
      }
    });
  }

  /**
   * Lists MCP tools & server instructions for a persistent session (used by `hrp cu mcp`).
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
        const res = (await this.sendMcpRequest(s, "tools/list", {}, Math.min(30_000, this.resolveCallTimeoutMs()))) as
          | { tools?: Array<Record<string, unknown>> }
          | undefined;
        s.cachedTools = Array.isArray(res?.tools) ? res.tools : [];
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
      const targetWindowId =
        s.platform === "macos" && s.mode === "agent-desktop" && s.displayId
          ? `display:${s.displayId.replace(/^display:/, "")}`
          : s.windowId || "screen:0";
      return { handled: false, delegateToOsCapture: true, targetWindowId };
    }

    if (!s.androidSerial) {
      throw new Error("Android 会话缺少设备序列号，无法注入接管输入");
    }
    const adb = discoverAdbBinary(this.opts.runtimeDeps) ?? "adb";
    const execBin = this.opts.execBin ?? this.opts.runtimeDeps?.execBin ?? defaultRuntimeExec;
    const displayArgs = s.displayId && /^\d+$/.test(s.displayId) ? ["-d", s.displayId] : [];
    const screenW = s.androidScreen?.width ?? s.lastFrame?.width ?? 1080;
    const screenH = s.androidScreen?.height ?? s.lastFrame?.height ?? 2400;
    const toPx = (nx: number, ny: number) => ({
      x: Math.round(Math.max(0, Math.min(1, nx)) * screenW),
      y: Math.round(Math.max(0, Math.min(1, ny)) * screenH),
    });

    if (input.type === "pointer") {
      if (input.action === "click" || input.action === "dblclick") {
        const pt = toPx(input.nx, input.ny);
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
        const pt = toPx(input.nx, input.ny);
        await execBin(
          adb,
          ["-s", s.androidSerial, "shell", "input", ...displayArgs, "tap", String(pt.x), String(pt.y)],
          5_000,
          this.opts.runtimeDeps?.env,
        );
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
      const escaped = escapeAndroidInputText(input.text);
      await execBin(
        adb,
        ["-s", s.androidSerial, "shell", "input", ...displayArgs, "text", escaped],
        5_000,
        this.opts.runtimeDeps?.env,
      );
      return { handled: true };
    }

    if (input.type === "key" && input.key) {
      const keycode = mapKeyToAndroidKeyevent(input.key);
      if (keycode) {
        await execBin(
          adb,
          ["-s", s.androidSerial, "shell", "input", ...displayArgs, "keyevent", keycode],
          5_000,
          this.opts.runtimeDeps?.env,
        );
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
  }

  private async reapIdleSessions(): Promise<void> {
    const gcMs = Math.max(500, this.opts.idleGcMs ?? DEFAULT_CU_IDLE_GC_MS);
    const now = Date.now();
    for (const s of [...this.sessionsById.values()]) {
      if (s.pendingCalls.size > 0) continue;
      if (s.stoppedPermanent) continue; // Keep stopped latch visible until explicit close or shutdown
      if (now - s.lastActivityAt >= gcMs) {
        this.log("info", "cu.gc", `closing idle session ${s.sessionId}`, { sessionId: s.sessionId, target: s.target });
        await this.closeSession(s.sessionId);
      }
    }
  }

  async shutdown(): Promise<void> {
    if (this.idleTimer) {
      clearInterval(this.idleTimer);
      this.idleTimer = null;
    }
    for (const id of [...this.sessionsById.keys()]) {
      await this.closeSession(id);
    }
  }
}
