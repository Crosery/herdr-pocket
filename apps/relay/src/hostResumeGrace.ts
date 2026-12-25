/**
 * Relay Host Resume Grace Window (`HOST_RESUME_GRACE_MS = 30_000`).
 *
 * When a host socket drops while viewers hold active streams (portal / terminal / session),
 * the relay preserves those stream subscriptions for up to `HOST_RESUME_GRACE_MS` instead of
 * immediately tearing down viewer sessions. If the host reconnects within the grace window,
 * retained streams are rebound seamlessly to the new host socket and viewers receive a clean
 * `host_resumed` stream notification; if the grace window expires, streams and offline state
 * are finalized cleanly with zero timer/memory leaks.
 */
import { HOST_RESUME_GRACE_MS, HOST_WS_CLOSE_REPLACED_CODE } from "@herdr-pocket/protocol";

export { HOST_RESUME_GRACE_MS, HOST_WS_CLOSE_REPLACED_CODE };

export interface GraceConnLike {
  ws: { readyState: number; close(code?: number, reason?: string): void };
  device: { id: string; kind: string; name: string };
}

export interface GraceStreamLike<TConn extends GraceConnLike = GraceConnLike> {
  caller: TConn;
  callerId: string;
  target: string;
  targetConn: TConn;
  stream: string;
}

export interface HostResumeHooks<TConn extends GraceConnLike = GraceConnLike> {
  hostConns: Map<string, TConn>;
  streams: Map<string, GraceStreamLike<TConn>>;
  isClosing: () => boolean;
  failPendingForHost: (deviceId: string, conn: TConn) => void;
  failPendingForCaller: (conn: TConn) => void;
  endStreams: (conn: TConn) => void;
  sendFrame: (conn: TConn, frame: Record<string, unknown>) => void;
  syncHeartbeat: () => void;
  touchDevice: (deviceId: string) => void;
  recordEvent: (msg: string, deviceId: string) => void;
  finalizeOfflineBroadcast: (deviceId: string, name: string) => void;
}

interface ParkedHostGrace<TConn extends GraceConnLike> {
  deviceId: string;
  deviceName: string;
  oldConn: TConn;
  parkedAt: number;
  expiresAt: number;
  streamIds: string[];
  timer: ReturnType<typeof setTimeout>;
  finalize: () => void;
}

export interface HostConnectOutcome {
  resumed: boolean;
  reboundStreams: number;
  announceOnline: boolean;
  replacedPrevious: boolean;
}

export interface HostDisconnectOutcome {
  heldInGrace: boolean;
  retainedStreams: number;
  expiresAt: number | null;
}

export class HostResumeGraceManager<TConn extends GraceConnLike = GraceConnLike> {
  private readonly parked = new Map<string, ParkedHostGrace<TConn>>();
  private graceMs: number;
  private readonly now: () => number;

  constructor(opts?: { graceMs?: number; now?: () => number }) {
    this.graceMs = Math.max(1, Math.floor(opts?.graceMs ?? HOST_RESUME_GRACE_MS));
    this.now = opts?.now ?? (() => Date.now());
  }

  setGraceMs(ms: number): void {
    this.graceMs = Math.max(1, Math.floor(ms));
  }

  getGraceMs(): number {
    return this.graceMs;
  }

  hasPendingGrace(deviceId: string): boolean {
    return this.parked.has(deviceId);
  }

  pendingCount(): number {
    return this.parked.size;
  }

  /** Handles a host WS connecting: supersedes active socket with 4000, or resumes a parked grace window. */
  onHostConnect(conn: TConn, hooks: HostResumeHooks<TConn>): HostConnectOutcome {
    const deviceId = conn.device.id;
    const prev = hooks.hostConns.get(deviceId);
    let replacedPrevious = false;
    if (prev && prev !== conn) {
      hooks.hostConns.delete(deviceId);
      hooks.failPendingForHost(deviceId, prev);
      hooks.failPendingForCaller(prev);
      hooks.endStreams(prev);
      prev.ws.close(HOST_WS_CLOSE_REPLACED_CODE, "replaced");
      replacedPrevious = true;
    }

    hooks.hostConns.set(deviceId, conn);
    hooks.touchDevice(deviceId);

    const pending = this.parked.get(deviceId);
    if (pending) {
      this.parked.delete(deviceId);
      clearTimeout(pending.timer);
      const reconnectedAt = this.now();
      let reboundStreams = 0;
      for (const [, s] of hooks.streams) {
        if (s.target === deviceId && s.targetConn === pending.oldConn) {
          s.targetConn = conn;
          reboundStreams += 1;
          hooks.sendFrame(s.caller, {
            type: "stream_event",
            id: s.callerId,
            event: {
              kind: "host_resumed",
              stream: s.stream,
              resumed: true,
              reconnectedAt,
            },
          });
        }
      }
      hooks.recordEvent(
        `resumed host "${conn.device.name}" within grace (${reboundStreams} stream(s) preserved)`,
        deviceId,
      );
      return {
        resumed: true,
        reboundStreams,
        announceOnline: false,
        replacedPrevious,
      };
    }

    hooks.recordEvent(`online host "${conn.device.name}"`, deviceId);
    return {
      resumed: false,
      reboundStreams: 0,
      announceOnline: true,
      replacedPrevious,
    };
  }

  /** Handles a host WS disconnecting: holds active streams for `graceMs` or finalizes offline immediately. */
  onHostDisconnect(conn: TConn, hooks: HostResumeHooks<TConn>): HostDisconnectOutcome {
    const deviceId = conn.device.id;
    if (hooks.hostConns.get(deviceId) !== conn) {
      return { heldInGrace: false, retainedStreams: 0, expiresAt: null };
    }
    hooks.hostConns.delete(deviceId);
    hooks.syncHeartbeat();
    hooks.touchDevice(deviceId);
    hooks.failPendingForHost(deviceId, conn);
    hooks.failPendingForCaller(conn);

    const activeStreamIds: string[] = [];
    for (const [relayId, s] of hooks.streams) {
      if (s.target === deviceId && s.targetConn === conn) {
        activeStreamIds.push(relayId);
      }
    }

    if (activeStreamIds.length === 0 || hooks.isClosing()) {
      hooks.endStreams(conn);
      hooks.finalizeOfflineBroadcast(deviceId, conn.device.name);
      return { heldInGrace: false, retainedStreams: 0, expiresAt: null };
    }

    const existing = this.parked.get(deviceId);
    if (existing) {
      clearTimeout(existing.timer);
      this.parked.delete(deviceId);
    }

    const parkedAt = this.now();
    const expiresAt = parkedAt + this.graceMs;
    const finalize = () => {
      const current = this.parked.get(deviceId);
      if (!current || current.oldConn !== conn) return;
      this.parked.delete(deviceId);
      clearTimeout(current.timer);
      if (hooks.isClosing()) return;
      if (hooks.hostConns.has(deviceId)) return;
      hooks.endStreams(conn);
      hooks.finalizeOfflineBroadcast(deviceId, conn.device.name);
    };

    const timer = setTimeout(finalize, this.graceMs);
    timer.unref?.();

    this.parked.set(deviceId, {
      deviceId,
      deviceName: conn.device.name,
      oldConn: conn,
      parkedAt,
      expiresAt,
      streamIds: activeStreamIds,
      timer,
      finalize,
    });

    hooks.recordEvent(
      `grace-hold host "${conn.device.name}" (${activeStreamIds.length} active stream(s), ${this.graceMs}ms window)`,
      deviceId,
    );
    return {
      heldInGrace: true,
      retainedStreams: activeStreamIds.length,
      expiresAt,
    };
  }

  /** Cancels and disposes all pending grace timers (e.g. during server shutdown). */
  disposeAll(): void {
    for (const entry of this.parked.values()) {
      clearTimeout(entry.timer);
    }
    this.parked.clear();
  }
}

const relayGraceRegistry = new WeakMap<object, HostResumeGraceManager<GraceConnLike>>();

export function getHostResumeGraceManager<TConn extends GraceConnLike = GraceConnLike>(
  relayInstance: object,
): HostResumeGraceManager<TConn> {
  let mgr = relayGraceRegistry.get(relayInstance);
  if (!mgr) {
    mgr = new HostResumeGraceManager<GraceConnLike>();
    relayGraceRegistry.set(relayInstance, mgr);
  }
  return mgr as unknown as HostResumeGraceManager<TConn>;
}

export function setHostResumeGraceMsForRelay(relayInstance: object, graceMs: number): void {
  getHostResumeGraceManager(relayInstance).setGraceMs(graceMs);
}

export function handleRelayHostConnect<TConn extends GraceConnLike>(
  relayInstance: object,
  conn: TConn,
  hooks: HostResumeHooks<TConn>,
): HostConnectOutcome {
  return getHostResumeGraceManager<TConn>(relayInstance).onHostConnect(conn, hooks);
}

export function handleRelayHostDisconnect<TConn extends GraceConnLike>(
  relayInstance: object,
  conn: TConn,
  hooks: HostResumeHooks<TConn>,
): HostDisconnectOutcome {
  return getHostResumeGraceManager<TConn>(relayInstance).onHostDisconnect(conn, hooks);
}

const HOST_GRACE_GLOBAL_KEY = Symbol.for("herdr.hostResumeGrace");
(globalThis as Record<symbol, unknown>)[HOST_GRACE_GLOBAL_KEY] = {
  handleRelayHostConnect,
  handleRelayHostDisconnect,
  getHostResumeGraceManager,
  setHostResumeGraceMsForRelay,
};
