/**
 * Viewer- and command-driven idle lifecycle for `portal-chrome` (`cdpBrowser.ts`).
 *
 * Prevents idle headless Chromium tabs from spinning GPU/renderer CPU indefinitely when zero
 * viewers are watching and zero AI browser commands are running:
 *   1. `CdpSessionIdleController`: freezes unwatched, command-idle pages via CDP
 *      `Page.setWebLifecycleState("frozen")` after `PORTAL_SESSION_IDLE_FREEZE_MS`, and wakes them
 *      immediately back to `"active"` on viewer attach or command start.
 *   2. `CdpPoolIdleSupervisor`: arms `PORTAL_POOL_IDLE_SHUTDOWN_MS` whenever every open session has
 *      `viewers === 0 && activeCommands === 0` (not only when `sessions.size === 0`), shutting down
 *      the managed headless browser cleanly while never touching externally attached Desktop CEF.
 *   3. `collectPortalRuntimeStats`: exposes active sessions, viewers, frozen tabs, and running
 *      commands for `sys.host_pulse` telemetry.
 */

/** Grace period (ms) with 0 viewers and 0 commands before freezing an idle tab via CDP. */
export const PORTAL_SESSION_IDLE_FREEZE_MS = 60_000;
/** Idle duration (ms) with 0 viewers and 0 commands across all tabs before shutting down headless Chrome. */
export const PORTAL_POOL_IDLE_SHUTDOWN_MS = 180_000;

/** Internal CDP housekeeping methods that must neither reset idle timers nor wake a frozen tab. */
export const PORTAL_INTERNAL_LIFECYCLE_CDP_METHODS: ReadonlySet<string> = new Set([
  "Page.stopScreencast",
  "Page.screencastFrameAck",
  "Page.setWebLifecycleState",
  "Browser.getVersion",
]);

export interface PortalRuntimeStats {
  portalSessions: number;
  portalActiveViewers: number;
  portalFrozenSessions: number;
  portalActiveCommands: number;
  portalBrowserAlive: boolean;
}

export interface CdpSessionIdleControllerOptions {
  /** Idle grace before freezing an unwatched tab (defaults to `PORTAL_SESSION_IDLE_FREEZE_MS`). */
  freezeGraceMs?: number;
  /** Whether automatic idle freezing is enabled on this session (enabled by pool registration or explicit opt-in). */
  autoFreeze?: boolean;
  /** Sends `Page.setWebLifecycleState` to Chromium (best-effort; errors are swallowed). */
  setLifecycleState: (state: "frozen" | "active") => Promise<unknown> | void;
  /** Optional pool-level notification fired when viewer/command activity transitions. */
  onActivityChange?: () => void;
}

/**
 * Per-tab idle freeze controller. Guarantees active viewers or active AI commands always keep the
 * page `"active"` and immediately cancel any pending freeze timer.
 */
export class CdpSessionIdleController {
  private readonly freezeGraceMs: number;
  private readonly setLifecycleState: (state: "frozen" | "active") => Promise<unknown> | void;
  private onActivityChange: (() => void) | undefined;
  private viewers = 0;
  private activeCommands = 0;
  private frozen = false;
  private autoFreeze: boolean;
  private closed = false;
  private freezeTimer: NodeJS.Timeout | null = null;

  constructor(opts: CdpSessionIdleControllerOptions) {
    const rawGrace = opts.freezeGraceMs ?? PORTAL_SESSION_IDLE_FREEZE_MS;
    this.freezeGraceMs = Number.isFinite(rawGrace) && rawGrace >= 0 ? Math.floor(rawGrace) : PORTAL_SESSION_IDLE_FREEZE_MS;
    this.autoFreeze = opts.autoFreeze ?? true;
    this.setLifecycleState = opts.setLifecycleState;
    this.onActivityChange = opts.onActivityChange;
  }

  get viewerCount(): number {
    return this.viewers;
  }

  get activeCommandCount(): number {
    return this.activeCommands;
  }

  isFrozen(): boolean {
    return this.frozen;
  }

  isActive(): boolean {
    return !this.closed && (this.viewers > 0 || this.activeCommands > 0);
  }

  setActivityListener(listener: (() => void) | undefined): void {
    this.onActivityChange = listener;
  }

  /** Arms idle freeze immediately if currently unwatched and command-idle (used when a session joins the pool). */
  armIfIdle(): void {
    if (this.closed) return;
    this.autoFreeze = true;
    if (this.viewers === 0 && this.activeCommands === 0) {
      this.scheduleFreeze();
    }
    this.onActivityChange?.();
  }

  onViewerCountChanged(count: number): void {
    if (this.closed) return;
    const next = Math.max(0, Math.floor(count));
    if (next === this.viewers) return;
    this.viewers = next;
    if (this.viewers > 0) {
      this.cancelFreezeTimer();
      this.wakeIfFrozen();
    } else if (this.activeCommands === 0) {
      this.scheduleFreeze();
    }
    this.onActivityChange?.();
  }

  /**
   * Marks an active AI browser / interactive CDP command in flight so the tab stays `"active"` and
   * blocks pool idle shutdown until the command completes. Internal lifecycle calls are ignored.
   */
  beginCommand(method?: string): () => void {
    if (this.closed || (method !== undefined && PORTAL_INTERNAL_LIFECYCLE_CDP_METHODS.has(method))) {
      return () => {};
    }
    this.activeCommands += 1;
    this.cancelFreezeTimer();
    this.wakeIfFrozen();
    this.onActivityChange?.();
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      this.activeCommands = Math.max(0, this.activeCommands - 1);
      if (!this.closed && this.viewers === 0 && this.activeCommands === 0) {
        this.scheduleFreeze();
      }
      if (!this.closed) this.onActivityChange?.();
    };
  }

  freezeNow(): boolean {
    if (this.closed || this.frozen || this.viewers > 0 || this.activeCommands > 0) return false;
    this.cancelFreezeTimer();
    this.frozen = true;
    try {
      const res = this.setLifecycleState("frozen");
      if (res && typeof (res as Promise<unknown>).catch === "function") {
        void (res as Promise<unknown>).catch(() => {});
      }
    } catch {
      // Best-effort: older Chromium/CEF builds may not implement setWebLifecycleState.
    }
    this.onActivityChange?.();
    return true;
  }

  wakeIfFrozen(): boolean {
    if (this.closed || !this.frozen) return false;
    this.frozen = false;
    try {
      const res = this.setLifecycleState("active");
      if (res && typeof (res as Promise<unknown>).catch === "function") {
        void (res as Promise<unknown>).catch(() => {});
      }
    } catch {
      // Best-effort wake.
    }
    return true;
  }

  private cancelFreezeTimer(): void {
    if (!this.freezeTimer) return;
    clearTimeout(this.freezeTimer);
    this.freezeTimer = null;
  }

  private scheduleFreeze(): void {
    if (this.closed || !this.autoFreeze || this.frozen || this.freezeTimer || this.viewers > 0 || this.activeCommands > 0) return;
    const delay = this.freezeGraceMs;
    this.freezeTimer = setTimeout(() => {
      this.freezeTimer = null;
      this.freezeNow();
    }, delay);
    this.freezeTimer.unref?.();
  }

  dispose(): void {
    if (this.closed) return;
    this.closed = true;
    this.cancelFreezeTimer();
    this.viewers = 0;
    this.activeCommands = 0;
    this.frozen = false;
    this.onActivityChange = undefined;
  }
}

export interface PoolIdleActivitySnapshot {
  hasRunningBrowser: boolean;
  attachedExternalCef: boolean;
  totalViewers: number;
  totalActiveCommands: number;
}

export interface CdpPoolIdleSupervisorOptions {
  /** Idle shutdown timeout (defaults to `PORTAL_POOL_IDLE_SHUTDOWN_MS`). */
  idleShutdownMs?: number;
  readActivity: () => PoolIdleActivitySnapshot;
  onIdleShutdown: () => void;
}

/**
 * Pool-level idle shutdown supervisor. Arms shutdown whenever a managed headless browser has
 * `0` active viewers AND `0` active AI commands across all open sessions (even if idle tabs remain
 * open in the map), and immediately cancels shutdown on any viewer attach or command start.
 */
export class CdpPoolIdleSupervisor {
  private readonly idleShutdownMs: number;
  private readonly readActivity: () => PoolIdleActivitySnapshot;
  private readonly onIdleShutdown: () => void;
  private timer: NodeJS.Timeout | null = null;
  private disposed = false;

  constructor(opts: CdpPoolIdleSupervisorOptions) {
    const rawShutdown = opts.idleShutdownMs ?? PORTAL_POOL_IDLE_SHUTDOWN_MS;
    this.idleShutdownMs =
      Number.isFinite(rawShutdown) && rawShutdown >= 0 ? Math.floor(rawShutdown) : PORTAL_POOL_IDLE_SHUTDOWN_MS;
    this.readActivity = opts.readActivity;
    this.onIdleShutdown = opts.onIdleShutdown;
  }

  isArmed(): boolean {
    return this.timer !== null;
  }

  cancel(): void {
    if (!this.timer) return;
    clearTimeout(this.timer);
    this.timer = null;
  }

  reconcile(): void {
    if (this.disposed) return;
    const snap = this.readActivity();
    const shouldStayAlive =
      !snap.hasRunningBrowser ||
      snap.attachedExternalCef ||
      snap.totalViewers > 0 ||
      snap.totalActiveCommands > 0;
    if (shouldStayAlive) {
      this.cancel();
      return;
    }
    if (this.timer) return;
    const delay = this.idleShutdownMs;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.disposed) return;
      const latest = this.readActivity();
      if (
        latest.hasRunningBrowser &&
        !latest.attachedExternalCef &&
        latest.totalViewers === 0 &&
        latest.totalActiveCommands === 0
      ) {
        this.onIdleShutdown();
      }
    }, delay);
    this.timer.unref?.();
  }

  dispose(): void {
    this.disposed = true;
    this.cancel();
  }
}

export interface InspectableIdleSession {
  closed: boolean;
  getIdleStats: () => { viewers: number; activeCommands: number; frozen: boolean };
}

/** Aggregates live portal-chrome tab, viewer, freeze, and command counts for `sys.host_pulse`. */
export function collectPortalRuntimeStats(
  sessions: Iterable<InspectableIdleSession>,
  portalBrowserAlive: boolean,
): PortalRuntimeStats {
  let portalSessions = 0;
  let portalActiveViewers = 0;
  let portalFrozenSessions = 0;
  let portalActiveCommands = 0;
  for (const sess of sessions) {
    if (sess.closed) continue;
    portalSessions += 1;
    const s = sess.getIdleStats();
    portalActiveViewers += s.viewers;
    portalActiveCommands += s.activeCommands;
    if (s.frozen) portalFrozenSessions += 1;
  }
  return {
    portalSessions,
    portalActiveViewers,
    portalFrozenSessions,
    portalActiveCommands,
    portalBrowserAlive,
  };
}
