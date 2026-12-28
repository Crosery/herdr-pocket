/**
 * Production Browser Action-Chain Driver (`BrowserActionDriver`) backed directly by
 * Herdr Pocket's real `AiBrowserEngine` and live CDP session (`CdpSession`).
 *
 * Capabilities:
 * - Real CDP JPEG frame capture + O(1) `LatestFrameSlot` screencast integration
 * - Live DOM interactive candidate extraction with bounding boxes & auth/password safety probes
 * - Real CDP keyboard (`key_down`, `key_up`, `press`, sustained simultaneous multi-key `hold` chords
 *   such as `D+Space` / `Shift+W` with 20Hz `autoRepeat`), mouse (`click`, `dblclick`, `right_click`,
 *   `mouse_move`, `mouse_down`, `mouse_up`, smooth `drag`, `scroll`), and navigation
 * - High-throughput atomic `executeBatch()` with real-time `AbortSignal` emergency stop and
 *   guaranteed `releaseAllHeldInputs()` cleanup (0 stuck keys or mouse buttons)
 */
import { performance } from "node:perf_hooks";
import {
  ACTION_CHAIN_JPEG_QUALITY,
  type ActionChainMicroStep,
} from "@herdr-pocket/protocol";
import type { AiBrowserEngine } from "../aiBrowserEngine.ts";
import { sniffJpegDimensions } from "../jpeg.ts";
import { releaseAllHeldInputs, type CdpSession } from "../portal/cdpBrowser.ts";
import type { DesktopAxNode } from "./candidateRanker.ts";
import type { FrameGeometry, LogicalRect } from "./coordinateSpace.ts";
import type {
  ActionChainObservation,
  ActionChainTargetDriver,
  ActionExecutionContext,
  ActionExecutionOutcome,
  DesktopFocusState,
} from "./desktopDriver.ts";
import { BatchPreview } from "./batchPreview.ts";
import {
  LatestFrameSlot,
  type StreamFrameEntry,
} from "./latestFrameSlot.ts";
import type { HumanTakeoverGuard } from "./safetyGuard.ts";

export const BROWSER_DRIVER_DEFAULT_VIEWPORT_WIDTH = 1280;
export const BROWSER_DRIVER_DEFAULT_VIEWPORT_HEIGHT = 720;
export const BROWSER_DRIVER_DEFAULT_HOLD_MS = 120;
export const BROWSER_DRIVER_DEFAULT_DRAG_STEPS = 10;
export const BROWSER_DRIVER_DEFAULT_SCROLL_DELTA_Y = 480;
export const BROWSER_DRIVER_DEFAULT_WAIT_MS = 80;
const BROWSER_DOM_MAX_NODES = 240;
const BROWSER_VISIBLE_TEXT_MAX_CHARS = 1_200;

export interface BrowserActionDriverOptions {
  engine: AiBrowserEngine;
  spaceId?: string;
  page?: string;
  url?: string;
  agentKey?: string;
  actor?: "agent" | "user";
  profileMode?: "persistent" | "ephemeral";
  viewport?: { width: number; height: number; dpr?: number };
  jpegQuality?: number;
  attachScreencast?: boolean;
}

export type BrowserBatchStep = ActionChainMicroStep & {
  /** Optional raw CSS/ref selector fallback when no explicit point is supplied. */
  target?: string;
};

export interface BrowserBatchExecuteOptions {
  signal?: AbortSignal;
  takeoverGuard?: HumanTakeoverGuard;
  /** Capture a fresh CDP JPEG frame into `frameSlot` once batch completes cleanly (default true). */
  captureFrameAfter?: boolean;
  /** Release any still-held keys/mouse buttons when batch exits (default true; always true on abort/error). */
  releaseHeldOnExit?: boolean;
  /** Fallback click/drag point when a step does not carry its own `point`. */
  defaultPoint?: { x: number; y: number };
  /** Fallback slot text when a fill/type step does not carry `text`. */
  defaultText?: string;
}

export interface BrowserBatchOutcome {
  ok: boolean;
  stepsExecuted: number;
  aborted: boolean;
  secureInputBlocked?: boolean;
  abortLatencyMs?: number;
  elapsedMs: number;
  actionsPerSec: number;
  releasedHeldInputs?: {
    releasedKeys: string[];
    releasedMouseButtons: Array<"left" | "right" | "middle">;
  };
  latestFrame?: StreamFrameEntry | null;
  error?: string;
}

interface DomObservePayload {
  url: string;
  title: string;
  viewportW: number;
  viewportH: number;
  dpr: number;
  visibleText: string;
  focusedElementSig: string;
  focusedRole: string;
  secureEventInputEnabled: boolean;
  nodes: Array<{
    id?: string;
    role: string;
    label: string;
    value?: string;
    bounds: LogicalRect;
    enabled: boolean;
    focused: boolean;
    inActiveModal: boolean;
    isSensitive: boolean;
    isDestructive: boolean;
    actions: string[];
  }>;
}

function buildDomObserveExpression(maxNodes: number, maxTextChars: number): string {
  return `(function(){
    var vw = Math.max(1, window.innerWidth || document.documentElement.clientWidth || 1280);
    var vh = Math.max(1, window.innerHeight || document.documentElement.clientHeight || 720);
    function isVis(el) {
      if (!el || !el.getBoundingClientRect) return false;
      var cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) return false;
      var r = el.getBoundingClientRect();
      return r.width >= 4 && r.height >= 4 && r.bottom >= 0 && r.top <= vh + 24 && r.right >= 0 && r.left <= vw + 24;
    }
    function roleOf(el) {
      var explicit = el.getAttribute && el.getAttribute('role');
      if (explicit) return explicit;
      var t = (el.tagName || '').toLowerCase();
      if (t === 'a') return 'link';
      if (t === 'button' || t === 'summary') return 'button';
      if (t === 'select') return 'combobox';
      if (t === 'textarea') return 'textbox';
      if (t === 'canvas') return 'canvas';
      if (t === 'input') {
        var tp = (el.getAttribute('type') || 'text').toLowerCase();
        if (tp === 'password') return 'password';
        if (tp === 'search') return 'searchbox';
        if (tp === 'submit' || tp === 'button' || tp === 'reset') return 'button';
        if (tp === 'checkbox' || tp === 'radio') return tp;
        return 'textbox';
      }
      var ce = el.getAttribute && el.getAttribute('contenteditable');
      if (el.isContentEditable || ce === 'true' || ce === '') return 'textbox';
      return t || 'generic';
    }
    function labelOf(el) {
      var isPw = (el.tagName || '').toLowerCase() === 'input' && (el.getAttribute('type') || '').toLowerCase() === 'password';
      var raw = el.getAttribute && (el.getAttribute('aria-label') || el.getAttribute('aria-placeholder') || el.getAttribute('title') || el.getAttribute('placeholder') || el.getAttribute('data-label'));
      if (!raw && el.getAttribute) {
        var lb = el.getAttribute('aria-labelledby');
        if (lb) {
          raw = lb.split(/\\s+/).map(function(id){ var r = document.getElementById(id); return r ? (r.innerText || r.textContent || '') : ''; }).join(' ');
        }
      }
      if (!raw && el.id) {
        try { var lblEl = document.querySelector('label[for="' + el.id.replace(/"/g, '\\\\"') + '"]'); if (lblEl) raw = lblEl.innerText || lblEl.textContent || ''; } catch (e) {}
      }
      if (!raw && !isPw) raw = el.innerText || el.textContent || el.value || (el.getAttribute && (el.getAttribute('name') || el.getAttribute('data-testid'))) || '';
      return String(raw || '').replace(/\\s+/g, ' ').trim().slice(0, 96);
    }
    function sensitiveOf(el) {
      var t = (el.tagName || '').toLowerCase();
      if (t === 'input') {
        var tp = (el.getAttribute('type') || '').toLowerCase();
        if (tp === 'password') return true;
        var hint = ((el.getAttribute('autocomplete') || '') + ' ' + (el.getAttribute('name') || '') + ' ' + (el.getAttribute('id') || '')).toLowerCase();
        if (/(one-time-code|otp|2fa|totp|captcha|passcode)/.test(hint)) return true;
      }
      return false;
    }
    var active = document.activeElement;
    var activeRole = active ? roleOf(active) : '';
    var activeTag = active ? (active.tagName || '').toLowerCase() : '';
    var activeId = active && active.id ? '#' + active.id : '';
    var focusedElementSig = activeTag ? (activeTag + activeId + ':' + activeRole) : '';
    var secureEventInputEnabled = Boolean(active && sensitiveOf(active));
    if (!secureEventInputEnabled) {
      var pwInputs = document.querySelectorAll('input[type="password"]');
      for (var p = 0; p < pwInputs.length; p++) {
        if (isVis(pwInputs[p]) && document.activeElement === pwInputs[p]) {
          secureEventInputEnabled = true;
          break;
        }
      }
    }
    var sel = 'button, a[href], input:not([type="hidden"]), textarea, select, summary, [role="button"], [role="link"], [role="tab"], [role="menuitem"], [role="option"], [role="textbox"], [role="searchbox"], [role="combobox"], [role="checkbox"], [role="radio"], [role="switch"], [contenteditable="true"], [contenteditable=""], [data-action], [data-tile-idx], canvas';
    var rawNodes = document.querySelectorAll(sel);
    var nodes = [];
    for (var i = 0; i < rawNodes.length && nodes.length < ${maxNodes}; i++) {
      var el = rawNodes[i];
      if (!isVis(el)) continue;
      var r = el.getBoundingClientRect();
      var role = roleOf(el);
      var isSens = sensitiveOf(el);
      var lbl = labelOf(el);
      var disabled = Boolean(el.disabled || (el.getAttribute && el.getAttribute('aria-disabled') === 'true'));
      var inModal = Boolean(el.closest && el.closest('dialog[open], [role="dialog"], [role="alertdialog"]'));
      var isDestructive = Boolean(el.getAttribute && el.getAttribute('data-destructive') === 'true');
      var rawId = (el.getAttribute && (el.getAttribute('data-action-id') || el.getAttribute('data-tile-id') || el.getAttribute('data-testid'))) || el.id || undefined;
      var rawVal = !isSens ? (typeof el.value === 'string' && el.value ? el.value : (el.isContentEditable ? String(el.innerText || '').trim() : '')) : '';
      var val = rawVal ? rawVal.slice(0, 80) : undefined;
      nodes.push({
        id: rawId, role: role, label: lbl || role, value: val,
        bounds: { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) },
        enabled: !disabled, focused: active === el, inActiveModal: inModal,
        isSensitive: isSens, isDestructive: isDestructive, actions: ['click'],
      });
    }
    var bodyText = document.body ? String(document.body.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, ${maxTextChars}) : '';
    var dpr = (typeof window.devicePixelRatio === 'number' && Number.isFinite(window.devicePixelRatio) && window.devicePixelRatio > 0) ? window.devicePixelRatio : 1;
    return {
      url: location.href,
      title: document.title || '',
      viewportW: vw,
      viewportH: vh,
      dpr: dpr,
      visibleText: bodyText,
      focusedElementSig: focusedElementSig,
      focusedRole: activeRole,
      secureEventInputEnabled: secureEventInputEnabled,
      nodes: nodes,
    };
  })()`;
}

const BROWSER_SECURITY_GATE_EXPR = `(function(){
  function isVis(el) {
    if (!el || !el.getBoundingClientRect) return false;
    var cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) return false;
    var r = el.getBoundingClientRect();
    return r.width >= 2 && r.height >= 2;
  }
  var a = document.activeElement;
  if (a && (a.tagName || '').toLowerCase() === 'input') {
    var tp = (a.getAttribute('type') || '').toLowerCase();
    var hint = ((a.getAttribute('autocomplete') || '') + ' ' + (a.getAttribute('name') || '') + ' ' + (a.getAttribute('id') || '')).toLowerCase();
    if (tp === 'password') return { blocked: true, reason: 'focused_password_input' };
    if (/(one-time-code|otp|2fa|totp|captcha|passcode)/.test(hint)) return { blocked: true, reason: 'focused_otp_or_captcha_input' };
  }
  var pw = document.querySelector('input[type="password"]');
  if (pw && isVis(pw)) return { blocked: true, reason: 'visible_password_auth_gate' };
  var otp = document.querySelector('input[autocomplete="one-time-code"],input[name*="otp" i],input[name*="2fa" i],input[id*="captcha" i],input[name*="captcha" i]');
  if (otp && isVis(otp)) return { blocked: true, reason: 'visible_otp_or_captcha_gate' };
  var iframes = document.querySelectorAll('iframe[src]');
  for (var i = 0; i < iframes.length; i++) {
    var src = (iframes[i].getAttribute('src') || '').toLowerCase();
    if ((src.indexOf('captcha') >= 0 || src.indexOf('turnstile') >= 0 || src.indexOf('recaptcha') >= 0 || src.indexOf('hcaptcha') >= 0 || src.indexOf('geetest') >= 0) && isVis(iframes[i])) {
      return { blocked: true, reason: 'visible_captcha_iframe_gate' };
    }
  }
  return { blocked: false };
})()`;

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export class BrowserActionDriver implements ActionChainTargetDriver {
  readonly mode = "browser" as const;
  private readonly engine: AiBrowserEngine;
  private readonly preview = new BatchPreview();
  private readonly actor: "agent" | "user";
  private readonly agentKey: string;
  private readonly profileMode: "persistent" | "ephemeral";
  private readonly viewport: { width: number; height: number; dpr?: number };
  private readonly jpegQuality: number;
  private readonly attachScreencast: boolean;
  private readonly initialUrl?: string;

  private spaceId?: string;
  private page?: string;
  private ownsEphemeralSpace = false;
  private initialUrlNavigated = false;
  private lastDpr = 1;
  private lastViewport: LogicalRect = {
    x: 0, y: 0, width: BROWSER_DRIVER_DEFAULT_VIEWPORT_WIDTH, height: BROWSER_DRIVER_DEFAULT_VIEWPORT_HEIGHT,
  };
  private lastTitle = "";
  private lastUrl = "";
  private framesCaptured = 0;

  constructor(opts: BrowserActionDriverOptions) {
    this.engine = opts.engine;
    this.spaceId = opts.spaceId?.trim() || undefined;
    this.page = opts.page?.trim() || undefined;
    this.initialUrl = opts.url?.trim() || undefined;
    this.actor = opts.actor ?? "agent";
    this.agentKey = opts.agentKey?.trim() || "__assistant__";
    this.profileMode = opts.profileMode ?? "ephemeral";
    this.viewport = opts.viewport ?? { width: BROWSER_DRIVER_DEFAULT_VIEWPORT_WIDTH, height: BROWSER_DRIVER_DEFAULT_VIEWPORT_HEIGHT, dpr: 1 };
    this.lastDpr = typeof this.viewport.dpr === "number" && Number.isFinite(this.viewport.dpr) && this.viewport.dpr > 0 ? this.viewport.dpr : 1;
    this.jpegQuality = opts.jpegQuality ?? ACTION_CHAIN_JPEG_QUALITY;
    this.attachScreencast = opts.attachScreencast !== false;
  }

  get frameSlot(): LatestFrameSlot {
    return this.preview.slot;
  }

  get activeSpaceId(): string | undefined {
    return this.spaceId;
  }

  get activePage(): string | undefined {
    return this.page;
  }

  get capturedFrameCount(): number {
    return this.framesCaptured;
  }

  get devicePixelRatio(): number {
    return this.lastDpr;
  }

  /**
   * Releases held inputs, detaches screencast, and closes any ephemeral browser space
   * that this driver auto-opened (preventing orphaned Chromium spaces/tabs).
   */
  async close(): Promise<void> {
    const sess = this.spaceId ? this.engine.getActiveSession(this.spaceId, this.page) : this.preview.session;
    this.preview.detach();
    if (sess) {
      await releaseAllHeldInputs(sess).catch(() => {});
    }
    if (this.ownsEphemeralSpace && this.spaceId) {
      const sid = this.spaceId;
      this.ownsEphemeralSpace = false;
      this.spaceId = undefined;
      await this.engine
        .act({
          op: "finish",
          spaceId: sid,
          actor: this.actor,
          agentKey: this.agentKey,
        })
        .catch(() => {});
    }
  }

  dispose(): void {
    void this.close();
  }

  /** Ensures a live CDP session is attached, reusing an active space or opening a fresh one cleanly. */
  async ensureSession(): Promise<{ session: CdpSession; spaceId: string; page: string }> {
    const normUrl = (u?: string) => (u ?? "").trim().replace(/\/+$/, "");
    if (!this.spaceId) {
      const status = await this.engine.getStatus({ includePreviews: false });
      const reusable = (s: (typeof status.spaces)[number]) =>
        (!s.ownership || s.ownership === "agentWorking") && (!s.ownerAgentId || s.ownerAgentId === this.agentKey);
      const picked = status.spaces.find((s) => s.id === status.activeSpaceId && reusable(s)) ?? status.spaces.find(reusable);
      if (picked) {
        this.spaceId = picked.id;
        this.page = this.page || picked.activePage || "p1";
        this.ownsEphemeralSpace = false;
      } else {
        const targetUrl = this.initialUrl || "about:blank";
        const opened = await this.engine.act({
          op: "open", url: targetUrl, actor: this.actor, agentKey: this.agentKey,
          explicitCreate: true, profileMode: this.profileMode, viewport: this.viewport,
        });
        if (!opened.ok || !opened.spaceId) {
          throw new Error(`BrowserActionDriver failed to open ${targetUrl}: ${opened.note ?? opened.code ?? "open failed"}`);
        }
        this.spaceId = opened.spaceId;
        this.page = opened.page || "p1";
        this.ownsEphemeralSpace = this.profileMode === "ephemeral";
        this.initialUrlNavigated = true;
      }
    }

    const sess = this.engine.getActiveSession(this.spaceId, this.page);
    if (!sess) {
      throw new Error(`BrowserActionDriver could not resolve active CDP session for space="${this.spaceId}" page="${this.page ?? "p1"}"`);
    }

    if (this.initialUrl && !this.initialUrlNavigated) {
      this.initialUrlNavigated = true;
      if (normUrl(sess.url) !== normUrl(this.initialUrl)) {
        const nav = await this.engine.act({
          spaceId: this.spaceId, page: this.page || "p1", op: "navigate",
          url: this.initialUrl, actor: this.actor, agentKey: this.agentKey,
        });
        if (!nav.ok) {
          throw new Error(`BrowserActionDriver failed to navigate to ${this.initialUrl}: ${nav.note ?? nav.code ?? "navigate failed"}`);
        }
        if (nav.url) this.lastUrl = nav.url;
      }
    }

    if (this.attachScreencast && this.preview.session !== sess) {
      this.preview.attach(sess);
      const probedDpr = await sess
        .evalJson<number>("typeof window.devicePixelRatio === 'number' ? window.devicePixelRatio : 1")
        .catch(() => null);
      if (typeof probedDpr === "number" && Number.isFinite(probedDpr) && probedDpr > 0) this.lastDpr = probedDpr;
    }

    const w = Number.isFinite(sess.viewportW) && sess.viewportW > 0 ? sess.viewportW : this.viewport.width;
    const h = Number.isFinite(sess.viewportH) && sess.viewportH > 0 ? sess.viewportH : this.viewport.height;
    this.lastViewport = { x: 0, y: 0, width: w, height: h };
    if (sess.url) this.lastUrl = sess.url;
    if (sess.title) this.lastTitle = sess.title;
    return { session: sess, spaceId: this.spaceId, page: this.page || "p1" };
  }

  /**
   * Captures a real CDP JPEG frame directly from Chrome and publishes it into `frameSlot`.
   * Propagates capture failures explicitly (never silently returning a stale cached frame)
   * and populates real Retina `contentScale` from `devicePixelRatio` & image pixel dimensions.
   */
  async captureFrame(): Promise<StreamFrameEntry> {
    const { session } = await this.ensureSession();
    const b64 = await session.captureScreenshot({
      format: "jpeg",
      quality: this.jpegQuality,
    });
    if (!b64 || typeof b64 !== "string") {
      throw new Error("BrowserActionDriver.captureFrame received empty screenshot data from CDP");
    }
    const jpegBytes = Buffer.from(b64, "base64");
    if (jpegBytes.length < 4 || jpegBytes[0] !== 0xff || jpegBytes[1] !== 0xd8) {
      throw new Error("BrowserActionDriver.captureFrame received non-JPEG bytes from CDP");
    }
    const logicalW = Math.max(1, session.viewportW || this.lastViewport.width);
    const logicalH = Math.max(1, session.viewportH || this.lastViewport.height);
    const [sniffW, sniffH] = sniffJpegDimensions(jpegBytes);
    const imageWidth = sniffW > 0 ? sniffW : Math.round(logicalW * this.lastDpr);
    const imageHeight = sniffH > 0 ? sniffH : Math.round(logicalH * this.lastDpr);
    const inferredScale = logicalW > 0 && imageWidth > 0 ? Number((imageWidth / logicalW).toFixed(3)) : this.lastDpr;
    const contentScale =
      Math.abs(inferredScale - this.lastDpr) <= 0.15 ? this.lastDpr : Math.max(this.lastDpr, inferredScale);

    const geometry: FrameGeometry = {
      logicalBounds: { x: 0, y: 0, width: logicalW, height: logicalH },
      imageWidth,
      imageHeight,
      contentScale,
    };
    this.framesCaptured += 1;
    return this.frameSlot.pushJpeg({
      jpegBytes,
      width: imageWidth,
      height: imageHeight,
      geometry,
    });
  }

  async getFocusState(): Promise<DesktopFocusState> {
    const { session, spaceId, page } = await this.ensureSession();
    let focusedElementSig: string | undefined;
    let focusedRole: string | undefined;
    let secureEventInputEnabled = false;
    try {
      const probe = await session.evalJson<{
        sig: string;
        role: string;
        secure: boolean;
        title: string;
      }>(`(function(){
        var a = document.activeElement;
        var tag = a ? (a.tagName || '').toLowerCase() : '';
        var tp = a && a.getAttribute ? (a.getAttribute('type') || '').toLowerCase() : '';
        var role = (a && a.getAttribute && a.getAttribute('role')) || (tag === 'input' && tp === 'password' ? 'password' : tag);
        var secure = Boolean(tag === 'input' && tp === 'password');
        return { sig: tag + (a && a.id ? '#' + a.id : '') + ':' + role, role: role, secure: secure, title: document.title || '' };
      })()`);
      if (probe) {
        focusedElementSig = probe.sig || undefined;
        focusedRole = probe.role || undefined;
        secureEventInputEnabled = Boolean(probe.secure);
        if (probe.title) this.lastTitle = probe.title;
      }
    } catch {
      // ignore transient eval failure during navigation
    }
    return {
      frontmostPid: 0,
      frontmostApp: "AiBrowser",
      focusedWindowId: `${spaceId}:${page}`,
      focusedWindowTitle: this.lastTitle || session.title || "",
      focusedElementSig,
      focusedRole,
      secureEventInputEnabled,
    };
  }

  async observe(opts?: { includeVisual?: boolean; expandScope?: boolean }): Promise<ActionChainObservation> {
    const { session, spaceId, page } = await this.ensureSession();
    let payload: DomObservePayload | null = null;
    try {
      payload = await session.evalJson<DomObservePayload>(
        buildDomObserveExpression(BROWSER_DOM_MAX_NODES, BROWSER_VISIBLE_TEXT_MAX_CHARS),
      );
    } catch {
      payload = null;
    }

    const width = Math.max(1, payload?.viewportW ?? session.viewportW ?? this.lastViewport.width);
    const height = Math.max(1, payload?.viewportH ?? session.viewportH ?? this.lastViewport.height);
    if (typeof payload?.dpr === "number" && Number.isFinite(payload.dpr) && payload.dpr > 0) {
      this.lastDpr = payload.dpr;
    }
    const bounds: LogicalRect = { x: 0, y: 0, width, height };
    this.lastViewport = bounds;
    this.lastUrl = payload?.url ?? session.url ?? this.lastUrl;
    this.lastTitle = payload?.title ?? session.title ?? this.lastTitle;

    let latestFrame = this.frameSlot.peek();
    if (opts?.includeVisual || !latestFrame) {
      latestFrame = await this.captureFrame();
    }

    const geometry: FrameGeometry = latestFrame?.geometry ?? {
      logicalBounds: bounds,
      imageWidth: Math.round(width * this.lastDpr),
      imageHeight: Math.round(height * this.lastDpr),
      contentScale: this.lastDpr,
    };

    const axRoots: DesktopAxNode[] = (payload?.nodes ?? []).map((n) => ({
      ...(n.id ? { id: n.id } : {}),
      role: n.role,
      label: n.label,
      ...(n.value !== undefined ? { value: n.value } : {}),
      bounds: n.bounds,
      enabled: n.enabled,
      focused: n.focused,
      inActiveModal: n.inActiveModal,
      isSensitive: n.isSensitive,
      isDestructive: n.isDestructive,
      inFrontmostWindow: true,
      actions: n.actions,
    }));

    return {
      appName: "AiBrowser",
      windowTitle: this.lastTitle,
      windowId: `${spaceId}:${page}`,
      url: this.lastUrl,
      bounds,
      geometry,
      axRoots,
      visibleText: payload?.visibleText ?? "",
      focusedElementSig: payload?.focusedElementSig || undefined,
      focusedRole: payload?.focusedRole || undefined,
      secureEventInputEnabled: Boolean(payload?.secureEventInputEnabled),
      frameSlot: this.frameSlot,
      latestFrame,
    };
  }

  async releaseAllModifiers(): Promise<void> {
    if (!this.spaceId) return;
    const sess = this.engine.getActiveSession(this.spaceId, this.page);
    if (sess) {
      await releaseAllHeldInputs(sess).catch(() => {});
    }
  }

  /**
   * Executes a batch of browser actions over the live CDP session with real-time
   * `AbortSignal` emergency-stop response and guaranteed held-input cleanup.
   */
  async executeBatch(
    steps: readonly BrowserBatchStep[],
    opts?: BrowserBatchExecuteOptions,
  ): Promise<BrowserBatchOutcome> {
    const startedAt = performance.now();
    const { session, spaceId, page } = await this.ensureSession();
    const signal = opts?.signal;
    const releaseHeldOnExit = opts?.releaseHeldOnExit !== false;

    let stepsExecuted = 0;
    let aborted = Boolean(signal?.aborted || opts?.takeoverGuard?.isHalted());
    let abortTriggeredAt: number | null = aborted ? startedAt : null;
    let emergencyReleasePromise: Promise<{
      releasedKeys: string[];
      releasedMouseButtons: Array<"left" | "right" | "middle">;
    }> | null = null;

    const triggerEmergencyRelease = () => {
      if (!emergencyReleasePromise) {
        emergencyReleasePromise = releaseAllHeldInputs(session);
      }
      return emergencyReleasePromise;
    };

    const onAbort = () => {
      aborted = true;
      if (abortTriggeredAt === null) {
        abortTriggeredAt = performance.now();
      }
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    let errorMessage: string | undefined;
    let secureInputBlocked = false;
    let authGateVerifiedUrl: string | null = null;
    const isMutatingKind = (kind: string): boolean =>
      kind !== "wait" && kind !== "desktop_wait_stable" && kind !== "mouse_move";
    const isTypingKind = (kind: string): boolean =>
      kind === "fill" || kind === "desktop_type" || kind === "opencu_type";

    const checkSecurityGate = async (): Promise<boolean> => {
      if (this.actor === "user") return false;
      const res = await session
        .evalJson<{ blocked?: boolean; reason?: string }>(BROWSER_SECURITY_GATE_EXPR)
        .catch(() => null);
      if (res?.blocked) {
        secureInputBlocked = true;
        errorMessage = res.reason || "secure_input_or_auth_gate_detected";
        return true;
      }
      authGateVerifiedUrl = session.url || this.lastUrl || "";
      return false;
    };

    let resume: (() => void) | undefined;
    let releasedHeldInputs: BrowserBatchOutcome["releasedHeldInputs"];
    try {
      if (!aborted && steps.some(s => s.kind && s.kind !== "wait" && s.kind !== "desktop_wait_stable")) {
        resume = this.preview.yieldForInput(session);
      }
      for (const step of steps) {
        if (aborted || signal?.aborted || opts?.takeoverGuard?.isHalted()) {
          aborted = true;
          if (abortTriggeredAt === null) abortTriggeredAt = performance.now();
          break;
        }
        const kind = step.kind ?? "wait";
        const pt = step.point ?? opts?.defaultPoint;
        const button = step.button ?? "left";
        const curUrl = session.url || this.lastUrl || "";

        // Re-check auth-gate & focused password field before mutating steps when URL changed or before typing!
        if (isMutatingKind(kind) && kind !== "navigate") {
          if (isTypingKind(kind) || authGateVerifiedUrl === null || authGateVerifiedUrl !== curUrl) {
            if (await checkSecurityGate()) break;
          }
        }

        if (kind === "key_down") {
          const key = step.key || step.keys?.[0];
          if (!key) throw new Error("key_down requires key");
          await session.keyHalf("down", key, step.modifiers);
        } else if (kind === "key_up") {
          const key = step.key || step.keys?.[0];
          if (!key) throw new Error("key_up requires key");
          await session.keyHalf("up", key, step.modifiers);
        } else if (kind === "key_hold") {
          const chord =
            step.keys && step.keys.length > 0
              ? step.keys
              : step.key
                ? [...(step.modifiers ?? []), step.key]
                : [];
          if (chord.length === 0) throw new Error("key_hold requires key or keys");
          const holdMs = step.holdMs ?? step.waitMs ?? BROWSER_DRIVER_DEFAULT_HOLD_MS;
          await session.holdKeys(chord, holdMs, { signal });
        } else if (kind === "press" || kind === "desktop_hotkey" || kind === "opencu_key") {
          const chord =
            step.keys && step.keys.length > 0
              ? step.keys
              : step.key
                ? [step.key]
                : ["Enter"];
          const hasSustainedHold =
            (typeof step.holdMs === "number" && step.holdMs > 0) || chord.length > 1;
          if (hasSustainedHold) {
            const fullChord = step.modifiers?.length
              ? [...step.modifiers, ...chord]
              : chord;
            await session.holdKeys(fullChord, step.holdMs ?? BROWSER_DRIVER_DEFAULT_HOLD_MS, { signal });
          } else {
            await session.pressKey(chord[0]!, step.modifiers ?? []);
          }
        } else if (kind === "click" || kind === "desktop_click" || kind === "opencu_click") {
          if (pt) {
            opts?.takeoverGuard?.recordAgentPointer(pt.x, pt.y);
            await session.clickPoint(pt.x, pt.y, {
              button,
              clickCount: 1,
              ...(step.holdMs && step.holdMs > 0 ? { holdMs: step.holdMs } : {}),
            });
          } else if (step.target || step.refId) {
            const res = await this.engine.act({
              spaceId,
              page,
              op: "click",
              target: step.target ?? step.refId,
              button,
              actor: this.actor,
              agentKey: this.agentKey,
            });
            if (!res.ok) throw new Error(res.note ?? res.code ?? "click failed");
          } else {
            throw new Error("click requires point or target");
          }
        } else if (kind === "dblclick" || kind === "desktop_double_click") {
          if (!pt) throw new Error("dblclick requires point");
          opts?.takeoverGuard?.recordAgentPointer(pt.x, pt.y);
          await session.clickPoint(pt.x, pt.y, { button, clickCount: 2 });
        } else if (kind === "right_click" || kind === "desktop_right_click") {
          if (!pt) throw new Error("right_click requires point");
          opts?.takeoverGuard?.recordAgentPointer(pt.x, pt.y);
          await session.clickPoint(pt.x, pt.y, { button: "right", clickCount: 1 });
        } else if (kind === "mouse_move") {
          if (!pt) throw new Error("mouse_move requires point");
          opts?.takeoverGuard?.recordAgentPointer(pt.x, pt.y);
          await session.hoverPoint(pt.x, pt.y);
        } else if (kind === "mouse_down" || kind === "mouse_up") {
          if (!pt) throw new Error(`${kind} requires point`);
          opts?.takeoverGuard?.recordAgentPointer(pt.x, pt.y);
          await session.mouseButton(kind === "mouse_down" ? "down" : "up", pt.x, pt.y, button);
        } else if (kind === "drag" || kind === "desktop_drag" || kind === "opencu_drag") {
          if (!pt || !step.dragDelta) throw new Error("drag requires point and dragDelta");
          const endX = pt.x + step.dragDelta.dx;
          const endY = pt.y + step.dragDelta.dy;
          opts?.takeoverGuard?.recordAgentPointer(endX, endY);
          await session.dragPoints(
            pt.x,
            pt.y,
            endX,
            endY,
            step.dragSteps ?? BROWSER_DRIVER_DEFAULT_DRAG_STEPS,
            {
              button,
              ...(step.dragDurationMs !== undefined ? { durationMs: step.dragDurationMs } : {}),
              signal,
            },
          );
        } else if (kind === "scroll" || kind === "desktop_scroll" || kind === "opencu_scroll") {
          const center = pt ?? {
            x: Math.round(this.lastViewport.width / 2),
            y: Math.round(this.lastViewport.height / 2),
          };
          await session.wheelAt(
            center.x,
            center.y,
            step.scrollDelta?.dx ?? 0,
            step.scrollDelta?.dy ?? BROWSER_DRIVER_DEFAULT_SCROLL_DELTA_Y,
          );
        } else if (kind === "fill" || kind === "desktop_type" || kind === "opencu_type") {
          const text = step.text ?? opts?.defaultText ?? "";
          if (pt) {
            opts?.takeoverGuard?.recordAgentPointer(pt.x, pt.y);
            await session.clickPoint(pt.x, pt.y, { button: "left", clickCount: 1 });
            // Re-verify focused input right after clicking so a password input clicked by coordinate is never filled!
            if (await checkSecurityGate()) break;
            if (kind === "fill") {
              await session.pressKey(process.platform === "darwin" ? "Meta+a" : "Control+a");
              await session.pressKey("Backspace");
            }
            if (text) await session.insertText(text);
          } else if (step.target || step.refId) {
            const res = await this.engine.act({
              spaceId,
              page,
              op: "fill",
              target: step.target ?? step.refId,
              value: text,
              actor: this.actor,
              agentKey: this.agentKey,
            });
            if (!res.ok) {
              if (res.ownership === "agentHandoff") secureInputBlocked = true;
              throw new Error(res.note ?? res.code ?? "fill failed");
            }
          } else if (text) {
            await session.insertText(text);
          }
        } else if (kind === "navigate") {
          if (!step.url) throw new Error("navigate requires url");
          const navRes = await this.engine.act({
            spaceId,
            page,
            op: "navigate",
            url: step.url,
            actor: this.actor,
            agentKey: this.agentKey,
          });
          authGateVerifiedUrl = null;
          if (!navRes.ok) throw new Error(navRes.note ?? navRes.code ?? "navigate failed");
          this.lastUrl = navRes.url ?? step.url;
          // Immediately probe auth gate on newly navigated page so subsequent batch steps never bypass it!
          if (await checkSecurityGate()) break;
        } else if (kind === "wait" || kind === "desktop_wait_stable") {
          await sleepAbortable(step.waitMs ?? BROWSER_DRIVER_DEFAULT_WAIT_MS, signal);
        } else {
          throw new Error(`BrowserActionDriver does not support action kind "${kind}"`);
        }

        if (aborted || signal?.aborted || opts?.takeoverGuard?.isHalted()) {
          aborted = true;
          if (abortTriggeredAt === null) abortTriggeredAt = performance.now();
          break;
        }
        stepsExecuted += 1;
      }
    } catch (err) {
      errorMessage = err instanceof Error ? err.message : String(err);
    } finally {
      signal?.removeEventListener("abort", onAbort);
      try {
        if (aborted || errorMessage || secureInputBlocked || releaseHeldOnExit) {
          releasedHeldInputs = await triggerEmergencyRelease().catch(() => ({ releasedKeys: [], releasedMouseButtons: [] }));
        }
      } finally {
        resume?.();
      }
    }

    const abortLatencyMs =
      aborted && abortTriggeredAt !== null
        ? Number((performance.now() - abortTriggeredAt).toFixed(2))
        : undefined;

    let latestFrame = this.frameSlot.peek();
    if (!aborted && !errorMessage && !secureInputBlocked && opts?.captureFrameAfter !== false) {
      latestFrame = await this.captureFrame();
    }

    const elapsedMs = Number(Math.max(0.01, performance.now() - startedAt).toFixed(2));
    const actionsPerSec = Number(((stepsExecuted * 1000) / Math.max(1, elapsedMs)).toFixed(2));

    return {
      ok: !aborted && !errorMessage && !secureInputBlocked,
      stepsExecuted,
      aborted,
      ...(secureInputBlocked ? { secureInputBlocked: true } : {}),
      ...(abortLatencyMs !== undefined ? { abortLatencyMs } : {}),
      elapsedMs,
      actionsPerSec,
      ...(releasedHeldInputs ? { releasedHeldInputs } : {}),
      latestFrame,
      ...(errorMessage ? { error: errorMessage } : aborted ? { error: "aborted" } : {}),
    };
  }

  async execute(ctx: ActionExecutionContext): Promise<ActionExecutionOutcome> {
    const steps: BrowserBatchStep[] = ctx.expandedMicroSteps?.length
      ? ctx.expandedMicroSteps
      : [{
          kind: ctx.action.kind === "batch" ? "wait" : ctx.action.kind,
          targetMode: ctx.action.targetMode, slotKey: ctx.action.slotKey, text: ctx.slotText ?? ctx.action.text,
          key: ctx.action.key, keys: ctx.action.keys, holdMs: ctx.action.holdMs, modifiers: ctx.action.modifiers,
          button: ctx.action.button, url: ctx.action.url, scrollDelta: ctx.action.scrollDelta,
          dragDelta: ctx.action.dragDelta, dragSteps: ctx.action.dragSteps, dragDurationMs: ctx.action.dragDurationMs,
          point: ctx.explicitPoint ?? ctx.action.point ?? ctx.targetCandidate?.center, waitMs: ctx.action.waitMs,
        }];

    // Keep explicitly pressed keys across separate single-step `key_down` -> `key_up` turns;
    // any abort, error, or multi-step batch always cleans up held inputs immediately.
    const isSingleHoldStart = steps.length === 1 && (steps[0]?.kind === "key_down" || steps[0]?.kind === "mouse_down");

    const res = await this.executeBatch(steps, {
      signal: ctx.signal, takeoverGuard: ctx.takeoverGuard,
      defaultPoint: ctx.explicitPoint ?? ctx.targetCandidate?.center,
      defaultText: ctx.slotText ?? ctx.action.text,
      releaseHeldOnExit: !isSingleHoldStart, captureFrameAfter: true,
    });

    return {
      ok: res.ok, subStepsExecuted: res.stepsExecuted,
      ...(res.secureInputBlocked ? { secureInputBlocked: true } : {}),
      ...(res.error ? { error: res.error } : {}),
      note: res.aborted ? `aborted_in_${res.abortLatencyMs ?? 0}ms` : `browser_cdp_steps=${res.stepsExecuted} rate=${res.actionsPerSec}/s`,
    };
  }
}
