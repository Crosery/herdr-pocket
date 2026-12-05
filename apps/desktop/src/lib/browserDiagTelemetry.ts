/**
 * Browser diagnostic telemetry and secret-redacted Chinese scenario reproduction report
 * builder (`BUG-AIB-DIAG-001`).
 *
 * Tracks stage geometry fill ratios, cursor ownership / double-cursor / stuck-cursor
 * states, thumbnail quality decisions, and browser toolbar tool actions in a bounded
 * ring buffer while forwarding entries into the desktop structured log pipeline.
 */
import { log, redact } from "./log";

export type BrowserDiagKind =
  | "stage.geometry"
  | "cursor.state"
  | "tool.action"
  | "thumb.quality"
  | "blank.stage"
  | "frame.cadence"
  | "engine.select"
  | "act.timing"
  | "cookie.diff";

export interface BrowserDiagEvent {
  ts: number;
  kind: BrowserDiagKind;
  level: "info" | "warn" | "error";
  summary: string;
  data: Record<string, unknown>;
}

export interface StageGeometrySample {
  engine: string;
  stageWidth: number;
  stageHeight: number;
  frameWidth: number;
  frameHeight: number;
  viewportWidth: number;
  viewportHeight: number;
  dpr: number;
  zoom: number;
}

export interface CursorStateSample {
  engine: string;
  owner: "agent" | "user" | "none";
  overlayCount: number;
  hovering: boolean;
  cursorKind?: string;
  x?: number;
  y?: number;
}

export interface ToolActionSample {
  engine: string;
  tool:
    | "grab"
    | "annotate"
    | "markup"
    | "find"
    | "zoom"
    | "viewport"
    | "color-scheme"
    | "devtools"
    | "cookie"
    | "nav"
    | "history"
    | "more"
    | "split"
    | "subtab"
    | "hub"
    | "external"
    | "copy-url"
    | "repro";
  phase: "start" | "ok" | "error";
  detail?: string;
  durationMs?: number;
}

export interface ThumbQualitySample {
  spaceId: string;
  width: number;
  height: number;
  maxChannelStd: number;
  dominantRatio: number;
  accepted: boolean;
  reason?: string;
}

export interface BlankStageSample {
  engine: string;
  spaceId?: string;
  portalId?: string;
  blankMs: number;
  recovered: boolean;
  reason?: string;
}

export interface FrameCadenceSample {
  engine: string;
  fpsAvg: number;
  frameP95Ms: number;
  frameMaxMs: number;
  displayHz: number;
  droppedFrames: number;
  sampleCount: number;
}

export interface EngineSelectionSample {
  engine: string;
  reason: string;
  spaceId?: string;
  hostId?: string;
  proprietaryCodecs?: boolean;
  displayHz?: number;
}

export interface BrowserActTimingSample {
  engine: string;
  op: string;
  ms: number;
  ok: boolean;
  fastOpen?: boolean;
  direct?: boolean;
  spaceId?: string;
}

export interface CookieSyncDiffSample {
  target: string;
  status: string;
  totalRead?: number;
  changed?: number;
  unchanged?: number;
  imported?: number;
  domains?: number;
  skipped?: number;
  chunks?: number;
  durationMs?: number;
}

export interface ScenarioReproSnapshot {
  engine: string;
  url?: string;
  stageRect?: { width: number; height: number };
  viewport?: { width: number; height: number };
  cursorOwner?: string;
  annotationCount?: number;
  activeTool?: string;
}

const MAX_DIAG_EVENTS = 80;
const FILL_RATIO_WARN_THRESHOLD = 0.75;
const events: BrowserDiagEvent[] = [];
const lastThumbDiagSigBySpace = new Map<string, string>();

const EXTRA_REDACTIONS: Array<[RegExp, string]> = [
  [/\b(Bearer|Basic)\s+[^\s;,"']+/gi, "$1 ***"],
  [/\b((?:set-)?cookie\s*:\s*)[^\r\n]+/gim, "$1***"],
  [
    /([?&#](?:token|access_token|auth_token|refresh_token|session|session_id|sessionid|sid|sess|jwt|key|api_key|apikey|secret|password|passwd|code|sig|signature|auth|cookie)=)[^&#\s"']+/gi,
    "$1***",
  ],
  [
    /(\b(?:sessionid|sessdata|session_id|session|access_token|refresh_token|token|cookie|secret|password|authorization)\s*[:=]\s*)[^;\s,"'&]+/gi,
    "$1***",
  ],
];

function redactDiagText(raw: string): string {
  let out = redact(raw);
  for (const [re, rep] of EXTRA_REDACTIONS) {
    out = out.replace(re, rep);
  }
  return out;
}

function sanitizeDiagData(data: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data)) {
    if (v === undefined) continue;
    if (typeof v === "string") {
      out[k] = redactDiagText(v).slice(0, 320);
    } else if (typeof v === "number" || typeof v === "boolean" || v === null) {
      out[k] = v;
    } else {
      try {
        out[k] = redactDiagText(JSON.stringify(v)).slice(0, 320);
      } catch {
        out[k] = redactDiagText(String(v)).slice(0, 160);
      }
    }
  }
  return out;
}

function pushDiagEvent(
  kind: BrowserDiagKind,
  level: "info" | "warn" | "error",
  summary: string,
  data: Record<string, unknown>,
): void {
  const cleanSummary = redactDiagText(summary).slice(0, 400);
  const cleanData = sanitizeDiagData(data);
  const entry: BrowserDiagEvent = {
    ts: Date.now(),
    kind,
    level,
    summary: cleanSummary,
    data: cleanData,
  };
  events.push(entry);
  if (events.length > MAX_DIAG_EVENTS) {
    events.splice(0, events.length - MAX_DIAG_EVENTS);
  }
  log(level, `browser.${kind}`, cleanSummary, cleanData);
}

function isPositiveFinite(n: unknown): n is number {
  return typeof n === "number" && Number.isFinite(n) && n > 0;
}

function fmtDim(n: number): number {
  return Number.isFinite(n) ? Math.round(n) : 0;
}

/** Tracks browser stage/frame/viewport geometry and flags shrunken or mismatched frames (`fillRatio < 0.75`). */
export function trackBrowserStageGeometry(
  data: StageGeometrySample,
): { anomalous: boolean; fillRatio: number; reason?: string } {
  const engineLabel = redactDiagText(String(data.engine ?? "")).slice(0, 64);
  const hasInvalidDim =
    !isPositiveFinite(data.stageWidth) ||
    !isPositiveFinite(data.stageHeight) ||
    !isPositiveFinite(data.frameWidth) ||
    !isPositiveFinite(data.frameHeight) ||
    !isPositiveFinite(data.viewportWidth) ||
    !isPositiveFinite(data.viewportHeight);

  const safeZoom = isPositiveFinite(data.zoom) ? data.zoom : 1;

  let fillRatio = 0;
  if (!hasInvalidDim) {
    const vpFillW = data.frameWidth / data.viewportWidth;
    const vpFillH = data.frameHeight / data.viewportHeight;
    const vpFill = Math.min(vpFillW, vpFillH);
    const stageFillMax = Math.max(data.frameWidth / data.stageWidth, data.frameHeight / data.stageHeight);
    const effectiveFill = safeZoom < 0.99 ? vpFill : Math.min(vpFill, stageFillMax);
    fillRatio = Number.isFinite(effectiveFill)
      ? Number(Math.max(0, Math.min(1, effectiveFill)).toFixed(3))
      : 0;
  }

  const anomalous = hasInvalidDim || !Number.isFinite(fillRatio) || fillRatio < FILL_RATIO_WARN_THRESHOLD;

  const reason = anomalous
    ? `画面填充率异常 (${Math.round(fillRatio * 100)}%，帧 ${fmtDim(data.frameWidth)}×${fmtDim(data.frameHeight)} / 视口 ${fmtDim(data.viewportWidth)}×${fmtDim(data.viewportHeight)} / 舞台 ${fmtDim(data.stageWidth)}×${fmtDim(data.stageHeight)})`
    : undefined;

  const summary = anomalous
    ? `[${engineLabel}] ${reason}`
    : `[${engineLabel}] 舞台几何正常 (${fmtDim(data.frameWidth)}×${fmtDim(data.frameHeight)}, fill=${Math.round(fillRatio * 100)}%)`;

  pushDiagEvent("stage.geometry", anomalous ? "warn" : "info", summary, {
    ...data,
    engine: engineLabel,
    fillRatio,
    anomalous,
    ...(reason ? { reason } : {}),
  });

  return anomalous ? { anomalous: true, fillRatio, reason } : { anomalous: false, fillRatio };
}

/** Tracks cursor ownership and overlay count, flagging double cursors (`overlayCount > 1`) and stuck idle cursors (`owner === "none" && overlayCount > 0`). */
export function trackBrowserCursorState(
  data: CursorStateSample,
): { anomalous: boolean; reason?: string } {
  const engineLabel = redactDiagText(String(data.engine ?? "")).slice(0, 64);
  const overlayCount =
    typeof data.overlayCount === "number" && !Number.isNaN(data.overlayCount)
      ? Math.max(0, data.overlayCount)
      : 0;

  let reason: string | undefined;
  if (overlayCount > 1) {
    reason = `检测到重复光标叠加 (overlayCount=${overlayCount}, owner=${data.owner})`;
  } else if (data.owner === "none" && overlayCount > 0) {
    reason = `空闲态残留伪光标 (owner=none, overlayCount=${overlayCount})`;
  }

  const anomalous = Boolean(reason);
  const summary = anomalous
    ? `[${engineLabel}] ${reason}`
    : `[${engineLabel}] 光标状态正常 (owner=${data.owner}, overlays=${overlayCount}, hovering=${data.hovering})`;

  pushDiagEvent("cursor.state", anomalous ? "warn" : "info", summary, {
    ...data,
    engine: engineLabel,
    overlayCount,
    anomalous,
    ...(reason ? { reason } : {}),
  });

  return anomalous ? { anomalous: true, reason } : { anomalous: false };
}

/** Records browser parity toolbar actions (`grab`, `annotate`, `markup`, `find`, `zoom`, `viewport`, `color-scheme`, `devtools`, `cookie`). */
export function trackBrowserToolAction(data: ToolActionSample): void {
  const level: "info" | "error" = data.phase === "error" ? "error" : "info";
  const cleanDetail = data.detail ? redactDiagText(data.detail) : "";
  const dur = typeof data.durationMs === "number" ? ` (${Math.round(data.durationMs)}ms)` : "";
  const summary = `[${data.engine}] 工具 ${data.tool} · ${data.phase}${dur}${cleanDetail ? `：${cleanDetail}` : ""}`;
  pushDiagEvent("tool.action", level, summary, {
    engine: data.engine,
    tool: data.tool,
    phase: data.phase,
    ...(cleanDetail ? { detail: cleanDetail } : {}),
    ...(typeof data.durationMs === "number" ? { durationMs: data.durationMs } : {}),
  });
}

/** Records thumbnail pixel-quality guard outcomes (accepted vs rejected solid/collapsed frames), deduplicating identical consecutive verdicts per space. */
export function trackBrowserThumbQuality(data: ThumbQualitySample): void {
  const sig = `${data.width}x${data.height}:${data.maxChannelStd.toFixed(2)}:${data.dominantRatio.toFixed(3)}:${data.accepted ? 1 : 0}:${data.reason ?? ""}`;
  if (lastThumbDiagSigBySpace.get(data.spaceId) === sig) {
    return;
  }
  lastThumbDiagSigBySpace.set(data.spaceId, sig);
  if (lastThumbDiagSigBySpace.size > 64) {
    const oldest = lastThumbDiagSigBySpace.keys().next().value;
    if (oldest !== undefined) lastThumbDiagSigBySpace.delete(oldest);
  }
  const level: "info" | "warn" = data.accepted ? "info" : "warn";
  const summary = data.accepted
    ? `缩略图校验通过 (${data.spaceId}, ${data.width}×${data.height}, std=${data.maxChannelStd.toFixed(1)})`
    : `拦截异常缩略图 (${data.spaceId}, ${data.width}×${data.height}, std=${data.maxChannelStd.toFixed(1)}, dom=${(data.dominantRatio * 100).toFixed(1)}%, reason=${data.reason ?? "invalid"})`;
  pushDiagEvent("thumb.quality", level, summary, { ...data });
}

/** Records blank/white-stage wait duration before first valid painted frame commits. */
export function trackBrowserBlankStage(data: BlankStageSample): void {
  const blankMs = Math.max(0, Math.round(data.blankMs));
  const level: "info" | "warn" = !data.recovered || blankMs >= 500 ? "warn" : "info";
  const summary = `[${data.engine}] 舞台白屏等待 ${blankMs}ms${data.recovered ? "（已恢复首帧）" : "（尚未出帧）"}${data.reason ? ` · ${data.reason}` : ""}`;
  pushDiagEvent("blank.stage", level, summary, { ...data, blankMs });
}

/** Records rolling frame cadence (avg fps, p95/max frame interval, display Hz, dropped frames). */
export function trackBrowserFrameCadence(data: FrameCadenceSample): void {
  const fpsAvg = Number(Math.max(0, data.fpsAvg).toFixed(1));
  const frameP95Ms = Number(Math.max(0, data.frameP95Ms).toFixed(1));
  const frameMaxMs = Number(Math.max(0, data.frameMaxMs).toFixed(1));
  const anomalous = frameMaxMs >= 100 || (data.displayHz >= 90 && fpsAvg > 0 && fpsAvg < 30);
  const level: "info" | "warn" = anomalous ? "warn" : "info";
  const summary = `[${data.engine}] 帧率采样 avg=${fpsAvg}fps (屏幕 ${data.displayHz}Hz, p95=${frameP95Ms}ms, max=${frameMaxMs}ms, 丢帧=${data.droppedFrames})`;
  pushDiagEvent("frame.cadence", level, summary, {
    ...data,
    fpsAvg,
    frameP95Ms,
    frameMaxMs,
  });
}

/** Records why a specific browser rendering engine (`cef`, `cdp`, `native`) was chosen for a space. */
export function trackBrowserEngineSelection(data: EngineSelectionSample): void {
  const summary = `[${data.engine}] 引擎选择：${data.reason}${typeof data.displayHz === "number" ? ` (${data.displayHz}Hz)` : ""}`;
  pushDiagEvent("engine.select", "info", summary, { ...data });
}

/** Records `browser.act` timing breakdown so slow local browser actions are immediately visible. */
export function trackBrowserActBreakdown(data: BrowserActTimingSample): void {
  const ms = Math.max(0, Math.round(data.ms));
  const level: "info" | "warn" = !data.ok || ms >= 800 ? "warn" : "info";
  const summary = `[${data.engine}] browser.act(${data.op}) ${ms}ms · ${data.ok ? "ok" : "fail"}${data.fastOpen ? " [fastOpen]" : ""}`;
  pushDiagEvent("act.timing", level, summary, { ...data, ms });
}

/** Records incremental cookie sync diff statistics (counts & duration only, zero secret values). */
export function trackBrowserCookieSyncDiff(data: CookieSyncDiffSample): void {
  const durationMs = typeof data.durationMs === "number" ? Math.max(0, Math.round(data.durationMs)) : undefined;
  const level: "info" | "warn" = typeof durationMs === "number" && durationMs >= 200 ? "warn" : "info";
  const summary = `[cookie:${data.target}] ${data.status} (changed=${data.changed ?? data.imported ?? 0}, unchanged=${data.unchanged ?? 0}, chunks=${data.chunks ?? 0}${durationMs !== undefined ? `, ${durationMs}ms` : ""})`;
  pushDiagEvent("cookie.diff", level, summary, {
    ...data,
    ...(durationMs !== undefined ? { durationMs } : {}),
  });
}

/** Returns recent diagnostic events (oldest-to-newest, optionally capped to the latest `limit`). */
export function getRecentBrowserDiagEvents(limit?: number): BrowserDiagEvent[] {
  if (limit === undefined) return events.slice();
  const n = Math.max(0, Math.floor(limit));
  return n === 0 ? [] : events.slice(-n);
}

/** Clears the in-memory diagnostic ring buffer. */
export function clearBrowserDiagEvents(): void {
  events.length = 0;
  lastThumbDiagSigBySpace.clear();
}

function formatDiagTime(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

/** Formats a structured, secret-redacted Chinese scenario reproduction report for 1-click issue sharing. */
export function formatScenarioReproReport(snapshot: ScenarioReproSnapshot): string {
  const recent = getRecentBrowserDiagEvents(25);
  const anomalies = recent.filter((e) => e.level === "warn" || e.level === "error");
  const safeEngine = redactDiagText(String(snapshot.engine ?? "")).slice(0, 120);
  const safeUrl = snapshot.url ? redactDiagText(snapshot.url).slice(0, 320) : "(未打开页面)";
  const stageText = snapshot.stageRect
    ? `${fmtDim(snapshot.stageRect.width)}×${fmtDim(snapshot.stageRect.height)}`
    : "未知";
  const viewportText = snapshot.viewport
    ? `${fmtDim(snapshot.viewport.width)}×${fmtDim(snapshot.viewport.height)}`
    : "未知";
  const safeAnnCount =
    typeof snapshot.annotationCount === "number" && Number.isFinite(snapshot.annotationCount)
      ? Math.max(0, Math.floor(snapshot.annotationCount))
      : 0;

  const lines: string[] = [
    "# Herdr Pocket 浏览器场景复现报告",
    "",
    "## 当前状态快照",
    `- 引擎：${safeEngine}`,
    `- 页面：${safeUrl}`,
    `- 舞台尺寸：${stageText}`,
    `- 视口尺寸：${viewportText}`,
    `- 光标归属：${snapshot.cursorOwner || "未知"}`,
    `- 当前工具：${snapshot.activeTool || "无"}`,
    `- 批注数量：${safeAnnCount}`,
    "",
    `## 异常告警 (${anomalies.length})`,
  ];

  if (anomalies.length === 0) {
    lines.push("- 未检测到明显异常告警");
  } else {
    for (const item of anomalies.slice(-10)) {
      lines.push(`- [${item.level.toUpperCase()}] ${formatDiagTime(item.ts)} (${item.kind}) ${item.summary}`);
    }
  }

  lines.push("", `## 诊断事件时间线 (最近 ${recent.length} 条)`);
  if (recent.length === 0) {
    lines.push("- 暂无诊断事件记录");
  } else {
    for (const item of recent) {
      lines.push(`- ${formatDiagTime(item.ts)} [${item.level.toUpperCase()}] [${item.kind}] ${item.summary}`);
    }
  }

  return redactDiagText(lines.join("\n"));
}
