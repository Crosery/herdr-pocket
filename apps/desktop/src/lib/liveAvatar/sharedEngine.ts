/**
 * Singleton offscreen WebGL2 compositor & unified uncapped-rAF scheduler for all
 * `<LiveAvatarCanvas>` surfaces across the application.
 *
 * Performance architecture invariants:
 * 1. <= 1 WebGL2 context across the entire app regardless of how many avatar slots mount.
 * 2. Small non-interactive slots (`size <= 48px`, e.g. sidebar 22px & profile 40px)
 *    render via cached `#FFFFFF` snapshot blits updated only on rig/mood/size changes
 *    (zero WebGL2 contexts, zero continuous rAF loops).
 * 3. Active visible stage/studio surfaces run at uncapped native display refresh rate
 *    (`requestAnimationFrame`, zero artificial 30fps cap) via 100% GPU vertex shaders.
 * 4. Drops immediately to 0 FPS (0% CPU/GPU) when `document.hidden`, off-screen
 *    (`IntersectionObserver`), `reducedMotion` / calm paused, or pose delta < 1e-4.
 * 5. Zero forced synchronous layout reflows on `pointermove`: ONE shared passive global
 *    pointer listener records raw client coordinates only; each canvas caches its rect
 *    via `ResizeObserver` + passive scroll/resize invalidation and reads it inside rAF.
 */
import type { LiveAvatarRigConfigV1 } from "@herdr-pocket/protocol";
import type { CompanionMood } from "../assistantAvatarStore";
import {
  POSE_DIRTY_EPSILON,
  computeLiveAvatarPoseDelta,
  evaluateLiveAvatarPose,
  type LiveAvatarEvaluatedPose,
} from "./deform";
import {
  createLiveAvatarPhysicsState,
  triggerLiveAvatarTapHop,
  type LiveAvatarPhysicsState,
} from "./physics";
import type { LiveAvatarLayerSpec, LiveAvatarManualOverrides } from "./types";
import { isMianmian } from "./faceShaping";
import { OriginalPortraitRenderer } from "./originalPortrait";
import {
  LiveAvatarWebGLRenderer,
  type LiveAvatarRenderStats,
} from "./webglRenderer";

export const SMALL_STATIC_SLOT_MAX_PX = 48;
type Renderer = OriginalPortraitRenderer | LiveAvatarWebGLRenderer;
export const SHARED_OFFSCREEN_INITIAL_PX = 520;
const FPS_REPORT_INTERVAL_MS = 450;

export interface LiveAvatarSlotParams {
  rig: LiveAvatarRigConfigV1;
  layerSetKey: string;
  layers: readonly LiveAvatarLayerSpec[];
  resolveSrc: (asset: string) => string;
  headPivot: [number, number];
  displaySize: number;
  backingSize: number;
  mood: CompanionMood;
  speaking: boolean;
  interactive: boolean;
  motionPaused: boolean;
  reducedMotion: boolean;
  overrides?: LiveAvatarManualOverrides;
  hiddenLayerIds?: ReadonlySet<string>;
  soloLayerId?: string | null;
  showWireframe?: boolean;
  onStats?: (stats: LiveAvatarRenderStats & { fps: number }) => void;
  onBackendChange?: (backend: "webgl2" | "canvas2d") => void;
}

interface CachedRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface RegisteredSlot {
  id: number;
  canvas: HTMLCanvasElement;
  ctx2d: CanvasRenderingContext2D | null;
  params: LiveAvatarSlotParams;
  physics: LiveAvatarPhysicsState;
  inViewport: boolean;
  cachedRect: CachedRect | null;
  rectDirty: boolean;
  layersReady: boolean;
  layersVersion: number;
  layoutSignature: string;
  lastRenderedPose: LiveAvatarEvaluatedPose | null;
  lastVisualSig: string;
  startMs: number;
  lastFrameMs: number;
  fpsFrames: number;
  fpsWindowStartMs: number;
  lastReportedFps: number;
  needsRender: boolean;
  renderCount: number;
}

function buildVisualSignature(slot: RegisteredSlot): string {
  const { rig, layerSetKey, backingSize, hiddenLayerIds, soloLayerId, showWireframe } = slot.params;
  const accKey = rig.appearance.accessories.join(",");
  const hidKey = hiddenLayerIds && hiddenLayerIds.size > 0 ? [...hiddenLayerIds].sort().join(",") : "";
  return [
    layerSetKey,
    slot.layersVersion,
    backingSize,
    rig.appearance.hairTintHex ?? "",
    rig.appearance.irisTintHex ?? "",
    accKey,
    rig.appearance.defaultExpression,
    rig.appearance.scale, rig.appearance.offsetX, rig.appearance.offsetY,
    slot.layoutSignature,
    hidKey,
    soloLayerId ?? "",
    showWireframe ? "w1" : "w0",
  ].join("|");
}

function isStaticSmallSlot(params: LiveAvatarSlotParams): boolean {
  return !params.interactive && params.displaySize <= SMALL_STATIC_SLOT_MAX_PX;
}

function isSlotAnimating(slot: RegisteredSlot): boolean {
  if (!slot.inViewport) return false;
  if (isStaticSmallSlot(slot.params)) return false;
  if (slot.params.motionPaused || slot.params.reducedMotion) return false;
  return true;
}

export class SharedLiveAvatarEngine {
  private original: OriginalPortraitRenderer | null = null;
  private renderer: LiveAvatarWebGLRenderer | null = null;
  private slots = new Map<number, RegisteredSlot>();
  private canvasToSlotId = new WeakMap<HTMLCanvasElement, number>();
  private nextSlotId = 1;

  private rafId: number | null = null;
  private pointerListenersAttached = false;
  private layoutListenersAttached = false;
  private visibilityListenerAttached = false;
  private intersectionObserver: IntersectionObserver | null = null;
  private resizeObserver: ResizeObserver | null = null;

  private pointerClientX = 0;
  private pointerClientY = 0;
  private pointerActive = false;
  private pageHidden = false;

  // Bounded snapshot cache for small static slots sharing identical rig/mood/size
  private staticSnapshotCache = new Map<string, HTMLCanvasElement>();
  private static readonly MAX_STATIC_SNAPSHOTS = 24;

  // Diagnostics counters (read by regression & perf tests)
  private totalCompositorDraws = 0;

  private readonly handlePointerMove = (e: PointerEvent): void => {
    // STRICT: Zero DOM queries / zero getBoundingClientRect calls inside pointermove!
    this.pointerClientX = e.clientX;
    this.pointerClientY = e.clientY;
    this.pointerActive = true;
    this.ensureLoopState();
  };

  private readonly handlePointerLeave = (): void => {
    this.pointerActive = false;
  };

  private readonly handleLayoutShift = (): void => {
    for (const slot of this.slots.values()) {
      slot.rectDirty = true;
    }
  };

  private readonly handleVisibilityChange = (): void => {
    this.pageHidden = typeof document !== "undefined" && Boolean(document.hidden);
    if (this.pageHidden) {
      this.stopLoop();
    } else {
      const now = this.now();
      for (const slot of this.slots.values()) {
        slot.lastFrameMs = now;
        slot.rectDirty = true;
        slot.needsRender = true;
      }
      this.ensureLoopState();
    }
  };

  private now(): number {
    return typeof performance !== "undefined" && typeof performance.now === "function"
      ? performance.now()
      : Date.now();
  }

  private ensureRenderer(params: LiveAvatarSlotParams): Renderer | null {
    if (typeof document === "undefined") return null;
    if (isMianmian(params.rig)) return this.original ??= new OriginalPortraitRenderer();
    if (this.renderer) return this.renderer;
    const offscreen = document.createElement("canvas");
    offscreen.width = SHARED_OFFSCREEN_INITIAL_PX;
    offscreen.height = SHARED_OFFSCREEN_INITIAL_PX;
    this.renderer = new LiveAvatarWebGLRenderer(offscreen);
    return this.renderer;
  }

  private ensureObservers(): void {
    if (typeof window === "undefined" || typeof document === "undefined") return;

    if (!this.visibilityListenerAttached) {
      this.pageHidden = Boolean(document.hidden);
      document.addEventListener("visibilitychange", this.handleVisibilityChange);
      this.visibilityListenerAttached = true;
    }

    if (!this.intersectionObserver && typeof IntersectionObserver !== "undefined") {
      try {
        this.intersectionObserver = new IntersectionObserver(
          (entries) => {
            for (const entry of entries) {
              const id = this.canvasToSlotId.get(entry.target as HTMLCanvasElement);
              if (id === undefined) continue;
              const slot = this.slots.get(id);
              if (!slot) continue;
              const visible = entry.isIntersecting;
              if (slot.inViewport !== visible) {
                slot.inViewport = visible;
                if (visible) {
                  slot.lastFrameMs = this.now();
                  slot.rectDirty = true;
                  slot.needsRender = true;
                }
              }
            }
            this.syncGlobalPointerListeners();
            this.ensureLoopState();
          },
          { threshold: 0 },
        );
      } catch {
        this.intersectionObserver = null;
      }
    }

    if (!this.resizeObserver && typeof ResizeObserver !== "undefined") {
      try {
        this.resizeObserver = new ResizeObserver((entries) => {
          for (const entry of entries) {
            const id = this.canvasToSlotId.get(entry.target as HTMLCanvasElement);
            if (id === undefined) continue;
            const slot = this.slots.get(id);
            if (slot) slot.rectDirty = true;
          }
        });
      } catch {
        this.resizeObserver = null;
      }
    }

    if (!this.layoutListenersAttached) {
      window.addEventListener("resize", this.handleLayoutShift, { passive: true });
      window.addEventListener("scroll", this.handleLayoutShift, { capture: true, passive: true });
      this.layoutListenersAttached = true;
    }
  }

  private syncGlobalPointerListeners(): void {
    if (typeof window === "undefined" || typeof document === "undefined") return;
    let needsPointer = false;
    for (const slot of this.slots.values()) {
      if (
        slot.inViewport &&
        slot.params.interactive &&
        slot.params.rig.motion.pointerFollow &&
        !slot.params.motionPaused &&
        !slot.params.reducedMotion
      ) {
        needsPointer = true;
        break;
      }
    }

    if (needsPointer && !this.pointerListenersAttached) {
      window.addEventListener("pointermove", this.handlePointerMove, { passive: true });
      window.addEventListener("blur", this.handlePointerLeave);
      document.addEventListener("mouseleave", this.handlePointerLeave);
      this.pointerListenersAttached = true;
    } else if (!needsPointer && this.pointerListenersAttached) {
      window.removeEventListener("pointermove", this.handlePointerMove);
      window.removeEventListener("blur", this.handlePointerLeave);
      document.removeEventListener("mouseleave", this.handlePointerLeave);
      this.pointerListenersAttached = false;
      this.pointerActive = false;
    }
  }

  private prepareTargetCanvas(canvas: HTMLCanvasElement, backingSize: number): CanvasRenderingContext2D | null {
    const px = Math.max(1, Math.round(backingSize));
    if (canvas.width !== px || canvas.height !== px) {
      canvas.width = px;
      canvas.height = px;
    }
    const ctx = canvas.getContext("2d", { alpha: false });
    if (ctx) {
      ctx.fillStyle = "#FFFFFF";
      ctx.fillRect(0, 0, px, px);
    }
    return ctx;
  }

  register(canvas: HTMLCanvasElement, params: LiveAvatarSlotParams): number {
    this.ensureObservers();
    const renderer = this.ensureRenderer(params);
    const id = this.nextSlotId++;
    const now = this.now();
    const ctx2d = this.prepareTargetCanvas(canvas, params.backingSize);

    const slot: RegisteredSlot = {
      id,
      canvas,
      ctx2d,
      params,
      physics: createLiveAvatarPhysicsState(),
      inViewport: true,
      cachedRect: null,
      rectDirty: true,
      layersReady: false,
      layersVersion: 0,
      layoutSignature: JSON.stringify(params.rig.customLayout) ?? "",
      lastRenderedPose: null,
      lastVisualSig: "",
      startMs: now,
      lastFrameMs: now,
      fpsFrames: 0,
      fpsWindowStartMs: now,
      lastReportedFps: 0,
      needsRender: true,
      renderCount: 0,
    };

    this.slots.set(id, slot);
    this.canvasToSlotId.set(canvas, id);
    this.intersectionObserver?.observe(canvas);
    this.resizeObserver?.observe(canvas);

    if (renderer) {
      params.onBackendChange?.(renderer.backend);
      this.loadSlotLayers(slot, renderer);
    }

    this.syncGlobalPointerListeners();
    this.ensureLoopState();
    return id;
  }

  update(slotId: number, nextParams: LiveAvatarSlotParams): void {
    const slot = this.slots.get(slotId);
    if (!slot) return;
    const prev = slot.params;
    slot.params = nextParams;
    if (prev.rig.customLayout !== nextParams.rig.customLayout) {
      slot.layoutSignature = JSON.stringify(nextParams.rig.customLayout) ?? "";
    }

    if (prev.backingSize !== nextParams.backingSize) {
      slot.ctx2d = this.prepareTargetCanvas(slot.canvas, nextParams.backingSize);
      slot.rectDirty = true;
    }

    const renderer = this.ensureRenderer(nextParams);
    if (renderer && prev.layerSetKey !== nextParams.layerSetKey) {
      // Never carry a previous drawing's recoil or head turn into a new face.
      slot.physics = createLiveAvatarPhysicsState();
      nextParams.onBackendChange?.(renderer.backend);
      slot.layersReady = false;
      this.loadSlotLayers(slot, renderer);
    }

    slot.needsRender = true;
    this.syncGlobalPointerListeners();

    if (slot.layersReady && (!isSlotAnimating(slot) || isStaticSmallSlot(slot.params))) {
      this.renderSingleSlotNow(slot, true);
    }
    this.ensureLoopState();
  }

  /** Capture the actual resting portrait, not a temporary wink, hidden part or mesh overlay. */
  portrait(canvas: HTMLCanvasElement | null, rig: LiveAvatarRigConfigV1, size: number): HTMLCanvasElement | null {
    const id = canvas && this.canvasToSlotId.get(canvas);
    const slot = id != null ? this.slots.get(id) : null;
    if (!slot?.layersReady || slot.params.rig !== rig) return null;
    const renderer = this.ensureRenderer(slot.params);
    if (!renderer) return null;
    const stats = renderer.getStats(slot.params.layerSetKey);
    if (!stats.loadedLayers || stats.loadedLayers !== stats.totalLayers) return null;
    const target = document.createElement("canvas");
    const ctx2d = this.prepareTargetCanvas(target, size);
    if (!ctx2d) return null;
    this.renderStaticSmallSlot({
      ...slot, canvas: target, ctx2d, physics: createLiveAvatarPhysicsState(),
      params: {
        ...slot.params, mood: "idle", speaking: false, backingSize: size,
        overrides: undefined, hiddenLayerIds: undefined, soloLayerId: null, showWireframe: false,
      },
    }, renderer);
    return target;
  }

  unregister(slotId: number): void {
    const slot = this.slots.get(slotId);
    if (!slot) return;
    this.intersectionObserver?.unobserve(slot.canvas);
    this.resizeObserver?.unobserve(slot.canvas);
    this.canvasToSlotId.delete(slot.canvas);
    this.slots.delete(slotId);

    this.syncGlobalPointerListeners();
    this.ensureLoopState();

    if (this.slots.size === 0) {
      this.detachIdleListeners();
    }
  }

  triggerTapHop(slotId: number): void {
    const slot = this.slots.get(slotId);
    if (!slot) return;
    if (!slot.params.interactive || slot.params.motionPaused || slot.params.reducedMotion) return;
    triggerLiveAvatarTapHop(slot.physics, slot.params.rig.motion.physicsStrength);
    slot.needsRender = true;
    this.ensureLoopState();
  }

  private loadSlotLayers(slot: RegisteredSlot, renderer: Renderer): void {
    const targetKey = slot.params.layerSetKey;
    void renderer
      .ensureLayerSet(targetKey, slot.params.layers, slot.params.resolveSrc)
      .then(() => {
        const liveSlot = this.slots.get(slot.id);
        if (!liveSlot || liveSlot.params.layerSetKey !== targetKey) return;
        liveSlot.layersReady = true;
        liveSlot.layersVersion += 1;
        liveSlot.needsRender = true;
        liveSlot.lastRenderedPose = null;
        this.renderSingleSlotNow(liveSlot, !isSlotAnimating(liveSlot));
        const st = renderer.getStats(targetKey);
        liveSlot.params.onStats?.({ ...st, fps: liveSlot.lastReportedFps });
        this.ensureLoopState();
      });
  }

  private computeNormalizedPointer(slot: RegisteredSlot): { x: number; y: number; active: boolean } {
    if (
      !this.pointerActive ||
      !slot.params.interactive ||
      !slot.params.rig.motion.pointerFollow
    ) {
      return { x: 0, y: 0, active: false };
    }
    // Lazily refresh cached rect ONLY inside rAF when marked dirty by ResizeObserver/scroll/resize
    if (slot.rectDirty || !slot.cachedRect) {
      const r = slot.canvas.getBoundingClientRect();
      slot.cachedRect = { left: r.left, top: r.top, width: r.width, height: r.height };
      slot.rectDirty = false;
    }
    const rect = slot.cachedRect;
    if (rect.width <= 0 || rect.height <= 0) {
      return { x: 0, y: 0, active: false };
    }
    const cx = rect.left + rect.width * 0.5;
    const cy = rect.top + rect.height * 0.5;
    const radius = Math.max(rect.width * 1.4, 220);
    const nx = Math.max(-1, Math.min(1, (this.pointerClientX - cx) / radius));
    const ny = Math.max(-1, Math.min(1, (this.pointerClientY - cy) / radius));
    return { x: nx, y: ny, active: true };
  }

  private blitOffscreenToSlot(slot: RegisteredSlot, renderPx: number, renderer: Renderer): void {
    if (!slot.ctx2d) {
      slot.ctx2d = this.prepareTargetCanvas(slot.canvas, slot.params.backingSize);
    }
    const ctx = slot.ctx2d;
    if (!ctx) return;
    const targetW = slot.canvas.width;
    const targetH = slot.canvas.height;
    ctx.fillStyle = "#FFFFFF";
    ctx.fillRect(0, 0, targetW, targetH);
    ctx.drawImage(renderer.backingCanvas, 0, 0, renderPx, renderPx, 0, 0, targetW, targetH);
  }

  private renderStaticSmallSlot(slot: RegisteredSlot, renderer: Renderer): void {
    const px = Math.max(1, Math.round(slot.params.backingSize));
    const cacheKey = [buildVisualSignature(slot), slot.params.mood, slot.params.speaking, JSON.stringify(slot.params.overrides)].join("|");
    const cached = this.staticSnapshotCache.get(cacheKey);
    if (cached && slot.ctx2d) {
      slot.ctx2d.fillStyle = "#FFFFFF";
      slot.ctx2d.fillRect(0, 0, slot.canvas.width, slot.canvas.height);
      slot.ctx2d.drawImage(cached, 0, 0, slot.canvas.width, slot.canvas.height);
      slot.needsRender = false;
      slot.renderCount += 1;
      return;
    }

    const pose = evaluateLiveAvatarPose({
      rig: slot.params.rig,
      physics: slot.physics,
      mood: slot.params.mood,
      elapsedSec: 0,
      dtSec: 0,
      pointerX: 0,
      pointerY: 0,
      pointerActive: false,
      speaking: slot.params.speaking,
      overrides: slot.params.overrides,
      reducedMotion: true,
    });

    this.ensureOffscreenCapacity(renderer, px);
    renderer.render({
      rig: slot.params.rig,
      pose,
      headPivot: slot.params.headPivot,
      hiddenLayerIds: slot.params.hiddenLayerIds,
      soloLayerId: slot.params.soloLayerId,
      showWireframe: slot.params.showWireframe,
      layerSetKey: slot.params.layerSetKey,
      viewport: { width: px, height: px },
    });
    this.totalCompositorDraws += 1;
    this.blitOffscreenToSlot(slot, px, renderer);
    slot.lastRenderedPose = pose;
    slot.lastVisualSig = buildVisualSignature(slot);
    slot.needsRender = false;
    slot.renderCount += 1;

    // Cache snapshot for sibling small slots (e.g. sidebar + profile badges sharing the same rig)
    if (typeof document !== "undefined") {
      if (this.staticSnapshotCache.size >= SharedLiveAvatarEngine.MAX_STATIC_SNAPSHOTS) {
        const firstKey = this.staticSnapshotCache.keys().next().value;
        if (firstKey) this.staticSnapshotCache.delete(firstKey);
      }
      const snap = document.createElement("canvas");
      snap.width = px;
      snap.height = px;
      const sctx = snap.getContext("2d", { alpha: false });
      if (sctx) {
        sctx.fillStyle = "#FFFFFF";
        sctx.fillRect(0, 0, px, px);
        sctx.drawImage(renderer.backingCanvas, 0, 0, px, px, 0, 0, px, px);
        this.staticSnapshotCache.set(cacheKey, snap);
      }
    }
  }

  private ensureOffscreenCapacity(renderer: Renderer, minPx: number): void {
    const offscreen = renderer.backingCanvas;
    if (offscreen.width < minPx || offscreen.height < minPx) {
      const next = Math.max(offscreen.width, offscreen.height, minPx);
      renderer.resize(next, next);
    }
  }

  private renderSingleSlotNow(slot: RegisteredSlot, frozen: boolean): void {
    const renderer = this.ensureRenderer(slot.params);
    if (!renderer || !slot.layersReady) return;
    if (!slot.inViewport || this.pageHidden) return;

    if (isStaticSmallSlot(slot.params)) {
      this.renderStaticSmallSlot(slot, renderer);
      return;
    }

    const now = this.now();
    const dtSec = frozen ? 0 : Math.max(0, (now - slot.lastFrameMs) / 1000);
    const elapsedSec = frozen ? 0 : Math.max(0, (now - slot.startMs) / 1000);
    slot.lastFrameMs = now;

    const ptr = frozen ? { x: 0, y: 0, active: false } : this.computeNormalizedPointer(slot);
    const pose = evaluateLiveAvatarPose({
      rig: slot.params.rig,
      physics: slot.physics,
      mood: slot.params.mood,
      elapsedSec,
      dtSec,
      pointerX: ptr.x,
      pointerY: ptr.y,
      pointerActive: ptr.active,
      speaking: slot.params.speaking,
      overrides: slot.params.overrides,
      reducedMotion: frozen,
    });

    const visualSig = buildVisualSignature(slot);
    const delta = computeLiveAvatarPoseDelta(slot.lastRenderedPose, pose);
    if (!slot.needsRender && visualSig === slot.lastVisualSig && delta < POSE_DIRTY_EPSILON) {
      return;
    }

    const renderPx = Math.max(1, Math.round(slot.params.backingSize));
    this.ensureOffscreenCapacity(renderer, renderPx);
    renderer.render({
      rig: slot.params.rig,
      pose,
      headPivot: slot.params.headPivot,
      hiddenLayerIds: slot.params.hiddenLayerIds,
      soloLayerId: slot.params.soloLayerId,
      showWireframe: slot.params.showWireframe,
      layerSetKey: slot.params.layerSetKey,
      viewport: { width: renderPx, height: renderPx },
    });
    this.totalCompositorDraws += 1;
    this.blitOffscreenToSlot(slot, renderPx, renderer);

    slot.lastRenderedPose = pose;
    slot.lastVisualSig = visualSig;
    slot.needsRender = false;
    slot.renderCount += 1;

    // Telemetry FPS calculation (true uncapped native frame rate)
    if (!frozen && slot.params.onStats) {
      slot.fpsFrames += 1;
      const elapsedWindow = now - slot.fpsWindowStartMs;
      if (elapsedWindow >= FPS_REPORT_INTERVAL_MS) {
        const fps = Math.round((slot.fpsFrames * 1000) / elapsedWindow);
        slot.fpsFrames = 0;
        slot.fpsWindowStartMs = now;
        slot.lastReportedFps = fps;
        slot.params.onStats({ ...renderer.getStats(slot.params.layerSetKey), fps });
      }
    }
  }

  private readonly tick = (): void => {
    this.rafId = null;
    if (this.pageHidden) return;

    let anyAnimating = false;
    for (const slot of this.slots.values()) {
      if (!slot.layersReady || !slot.inViewport) continue;
      if (isSlotAnimating(slot)) {
        anyAnimating = true;
        this.renderSingleSlotNow(slot, false);
      } else if (slot.needsRender) {
        this.renderSingleSlotNow(slot, true);
      }
    }

    if (anyAnimating && !this.pageHidden) {
      this.rafId = requestAnimationFrame(this.tick);
    }
  };

  private ensureLoopState(): void {
    if (this.pageHidden) {
      this.stopLoop();
      return;
    }
    let hasActiveWork = false;
    for (const slot of this.slots.values()) {
      if (slot.inViewport && (isSlotAnimating(slot) || (slot.layersReady && slot.needsRender))) {
        hasActiveWork = true;
        break;
      }
    }
    if (hasActiveWork && this.rafId === null && typeof requestAnimationFrame === "function") {
      this.rafId = requestAnimationFrame(this.tick);
    } else if (!hasActiveWork && this.rafId !== null) {
      this.stopLoop();
    }
  }

  private stopLoop(): void {
    if (this.rafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  private detachIdleListeners(): void {
    this.stopLoop();
    if (typeof window !== "undefined") {
      if (this.layoutListenersAttached) {
        window.removeEventListener("resize", this.handleLayoutShift);
        window.removeEventListener("scroll", this.handleLayoutShift, true);
        this.layoutListenersAttached = false;
      }
    }
  }

  /** Diagnostics helper for automated performance regression tests. */
  getDiagnostics(): {
    slotCount: number;
    animatingSlotCount: number;
    hasWebGL2Renderer: boolean;
    backend: "webgl2" | "canvas2d" | "none";
    totalCompositorDraws: number;
    rafActive: boolean;
    pointerListenersAttached: boolean;
  } {
    let animatingSlotCount = 0;
    for (const slot of this.slots.values()) {
      if (isSlotAnimating(slot)) animatingSlotCount += 1;
    }
    return {
      slotCount: this.slots.size,
      animatingSlotCount,
      hasWebGL2Renderer: Boolean(this.renderer),
      backend: this.renderer?.backend ?? this.original?.backend ?? "none",
      totalCompositorDraws: this.totalCompositorDraws,
      rafActive: this.rafId !== null,
      pointerListenersAttached: this.pointerListenersAttached,
    };
  }

  dispose(): void {
    this.stopLoop();
    if (typeof window !== "undefined" && typeof document !== "undefined") {
      if (this.pointerListenersAttached) {
        window.removeEventListener("pointermove", this.handlePointerMove);
        window.removeEventListener("blur", this.handlePointerLeave);
        document.removeEventListener("mouseleave", this.handlePointerLeave);
        this.pointerListenersAttached = false;
      }
      if (this.layoutListenersAttached) {
        window.removeEventListener("resize", this.handleLayoutShift);
        window.removeEventListener("scroll", this.handleLayoutShift, true);
        this.layoutListenersAttached = false;
      }
      if (this.visibilityListenerAttached) {
        document.removeEventListener("visibilitychange", this.handleVisibilityChange);
        this.visibilityListenerAttached = false;
      }
    }
    this.intersectionObserver?.disconnect();
    this.intersectionObserver = null;
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.slots.clear();
    this.staticSnapshotCache.clear();
    this.renderer?.dispose();
    this.renderer = null;
    this.original = null;
  }
}

let sharedEngineSingleton: SharedLiveAvatarEngine | null = null;

export function getSharedLiveAvatarEngine(): SharedLiveAvatarEngine {
  if (!sharedEngineSingleton) {
    sharedEngineSingleton = new SharedLiveAvatarEngine();
  }
  return sharedEngineSingleton;
}

export function resetSharedLiveAvatarEngineForTests(): void {
  if (sharedEngineSingleton) {
    sharedEngineSingleton.dispose();
    sharedEngineSingleton = null;
  }
}
