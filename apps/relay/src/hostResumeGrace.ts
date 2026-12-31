/**
 * Relay Host Resume Grace Window (`HOST_RESUME_GRACE_MS = 30_000`).
 *
 * When a host socket drops while viewers hold active streams (portal / terminal / session),
 * the relay preserves those stream subscriptions for up to `HOST_RESUME_GRACE_MS` instead of
 * immediately tearing down viewer sessions. If the host reconnects within the grace window:
 * - Retained streams are rebound to the new host socket.
 * - Original `stream_subscribe` frames (preserving exact `relayId` and `params`) are replayed
 *   to the new host socket so real `hostd` immediately resumes producing frames (zero zombie streams).
 * - Viewers receive `host_resumed` stream events and any viewer that joined mid-grace receives
 *   the host `online` device broadcast.
 * - `Relay.close()` and `removeDevice()` cleanly cancel timers and tear down parked streams.
 */
import { HOST_RESUME_GRACE_MS, HOST_WS_CLOSE_REPLACED_CODE } from "@herdr-pocket/protocol";

export { HOST_RESUME_GRACE_MS, HOST_WS_CLOSE_REPLACED_CODE };

/**
 * Default presence-grace duration (ms) for unplanned/abnormal host disconnects (`closeCode === 1006`).
 * Preserves the host's last `agents` snapshot and surfaces `connectionState: "reconnecting"` instead
 * of broadcasting an immediate 1ms `agents: []` screen wipe during transient event-loop stalls.
 */
export const HOST_PRESENCE_GRACE_MS = 25_000;

/** WebSocket close code 1006 indicates an abnormal drop (heartbeat timeout / TCP reset / stall) rather than clean shutdown. */
export function isAbnormalHostClose(closeCode?: number): boolean {
  return closeCode === 1006;
}

const MAX_RETAINED_STREAM_PARAMS = 4_096;
/** Only stateless frame streams (`portal`) survive brief host disconnects; stateful terminal/session streams must immediately surface `offline` so viewers trigger full history resync on reconnect. */
const GRACE_ELIGIBLE_STREAMS = new Set(["portal"]);

export function isGraceEligibleStream(stream: string): boolean {
  return GRACE_ELIGIBLE_STREAMS.has(stream);
}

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
  endStreams: (conn: TConn, filter?: (s: { stream: string }) => boolean) => void;
  sendFrame: (conn: TConn, frame: Record<string, unknown>) => void;
  syncHeartbeat: () => void;
  touchDevice: (deviceId: string) => void;
  recordEvent: (msg: string, deviceId: string) => void;
  onPresenceGraceStart?: (deviceId: string, name: string, expiresAt: number) => void;
  finalizeOfflineBroadcast: (deviceId: string, name: string) => void;
}

export interface HostPresenceGraceInfo<TConn extends GraceConnLike = GraceConnLike> {
  deviceId: string;
  deviceName: string;
  oldConn: TConn;
  parkedAt: number;
  expiresAt: number;
}

interface ParkedPresenceGrace<TConn extends GraceConnLike> extends HostPresenceGraceInfo<TConn> {
  timer: ReturnType<typeof setTimeout>;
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
  heldInPresenceGrace?: boolean;
  retainedStreams: number;
  expiresAt: number | null;
}

export class HostResumeGraceManager<TConn extends GraceConnLike = GraceConnLike> {
  private readonly parked = new Map<string, ParkedHostGrace<TConn>>();
  private readonly presenceParked = new Map<string, ParkedPresenceGrace<TConn>>();
  private readonly streamParams = new Map<string, unknown>();
  private graceMs: number;
  private presenceGraceMs: number;
  private readonly now: () => number;

  constructor(opts?: { graceMs?: number; presenceGraceMs?: number; now?: () => number }) {
    this.graceMs = Math.max(1, Math.floor(opts?.graceMs ?? HOST_RESUME_GRACE_MS));
    this.presenceGraceMs = Math.max(1, Math.floor(opts?.presenceGraceMs ?? HOST_PRESENCE_GRACE_MS));
    this.now = opts?.now ?? (() => Date.now());
  }

  setGraceMs(ms: number): void {
    const safe = Math.max(1, Math.floor(ms));
    this.graceMs = safe;
    this.presenceGraceMs = safe;
  }

  getGraceMs(): number {
    return this.graceMs;
  }

  getPresenceGraceMs(): number {
    return this.presenceGraceMs;
  }

  hasPendingGrace(deviceId: string): boolean {
    return this.parked.has(deviceId);
  }

  hasPresenceGrace(deviceId: string): boolean {
    return this.presenceParked.has(deviceId) || this.parked.has(deviceId);
  }

  getPresenceGrace(deviceId: string): HostPresenceGraceInfo<TConn> | undefined {
    const p = this.presenceParked.get(deviceId);
    if (p) return { deviceId: p.deviceId, deviceName: p.deviceName, oldConn: p.oldConn, parkedAt: p.parkedAt, expiresAt: p.expiresAt };
    const s = this.parked.get(deviceId);
    if (s) return { deviceId: s.deviceId, deviceName: s.deviceName, oldConn: s.oldConn, parkedAt: s.parkedAt, expiresAt: s.expiresAt };
    return undefined;
  }

  presencePendingCount(): number {
    return this.presenceParked.size;
  }

  pendingCount(): number {
    return this.parked.size;
  }

  recordStreamParams(relayId: string, params: unknown): void {
    this.streamParams.set(relayId, params);
    if (this.streamParams.size > MAX_RETAINED_STREAM_PARAMS) {
      const oldest = this.streamParams.keys().next().value;
      if (oldest !== undefined) this.streamParams.delete(oldest);
    }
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
      for (const [relayId, s] of hooks.streams) {
        if (s.target === deviceId && s.targetConn === pending.oldConn) {
          s.targetConn = conn;
          reboundStreams += 1;
          // Replay original stream_subscribe to the new host socket so hostd rebuilds active streams immediately.
          hooks.sendFrame(conn, {
            type: "stream_subscribe",
            id: relayId,
            from: s.caller.device.id,
            stream: s.stream,
            params: this.streamParams.get(relayId),
          });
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
        `resumed host "${conn.device.name}" within grace (${reboundStreams} stream(s) replayed)`,
        deviceId,
      );
      return {
        resumed: true,
        reboundStreams,
        // Announce online so any viewer that joined during the grace window updates online status.
        announceOnline: true,
        replacedPrevious,
      };
    }

    const pendingPresence = this.presenceParked.get(deviceId);
    if (pendingPresence) {
      this.presenceParked.delete(deviceId);
      clearTimeout(pendingPresence.timer);
      hooks.recordEvent(`resumed host "${conn.device.name}" within presence grace`, deviceId);
      return {
        resumed: true,
        reboundStreams: 0,
        announceOnline: true,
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

  /** Handles a host WS disconnecting: holds active portal streams or unplanned drops in grace before wiping offline. */
  onHostDisconnect(
    conn: TConn,
    hooks: HostResumeHooks<TConn>,
    opts?: { closeCode?: number },
  ): HostDisconnectOutcome {
    const deviceId = conn.device.id;
    if (hooks.hostConns.get(deviceId) !== conn) {
      return { heldInGrace: false, heldInPresenceGrace: false, retainedStreams: 0, expiresAt: null };
    }
    hooks.hostConns.delete(deviceId);
    hooks.syncHeartbeat();
    hooks.touchDevice(deviceId);
    hooks.failPendingForHost(deviceId, conn);
    hooks.failPendingForCaller(conn);

    const activeStreamIds: string[] = [];
    let hasNonGraceStream = false;
    for (const [relayId, s] of hooks.streams) {
      if (s.target === deviceId && s.targetConn === conn) {
        if (isGraceEligibleStream(s.stream)) activeStreamIds.push(relayId);
        else hasNonGraceStream = true;
      }
    }

    if (activeStreamIds.length === 0 || hooks.isClosing()) {
      hooks.endStreams(conn);
      if (!hooks.isClosing() && isAbnormalHostClose(opts?.closeCode)) {
        const prevPresence = this.presenceParked.get(deviceId);
        if (prevPresence) {
          clearTimeout(prevPresence.timer);
          this.presenceParked.delete(deviceId);
        }
        const parkedAt = this.now();
        const expiresAt = parkedAt + this.presenceGraceMs;
        const timer = setTimeout(() => {
          const cur = this.presenceParked.get(deviceId);
          if (!cur || cur.oldConn !== conn) return;
          this.presenceParked.delete(deviceId);
          if (hooks.isClosing() || hooks.hostConns.has(deviceId)) return;
          hooks.finalizeOfflineBroadcast(deviceId, conn.device.name);
        }, this.presenceGraceMs);
        timer.unref?.();
        this.presenceParked.set(deviceId, {
          deviceId,
          deviceName: conn.device.name,
          oldConn: conn,
          parkedAt,
          expiresAt,
          timer,
        });
        hooks.recordEvent(
          `presence-grace host "${conn.device.name}" (${this.presenceGraceMs}ms window, preserving agents snapshot)`,
          deviceId,
        );
        hooks.onPresenceGraceStart?.(deviceId, conn.device.name, expiresAt);
        return { heldInGrace: false, heldInPresenceGrace: true, retainedStreams: 0, expiresAt };
      }
      hooks.finalizeOfflineBroadcast(deviceId, conn.device.name);
      return { heldInGrace: false, heldInPresenceGrace: false, retainedStreams: 0, expiresAt: null };
    }

    // Immediately notify stateful non-portal streams (e.g. terminal) of disconnect while holding portal streams in grace.
    if (hasNonGraceStream) hooks.endStreams(conn, (s) => !isGraceEligibleStream(s.stream));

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
      for (const sid of current.streamIds) this.streamParams.delete(sid);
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
    hooks.onPresenceGraceStart?.(deviceId, conn.device.name, expiresAt);
    return {
      heldInGrace: true,
      heldInPresenceGrace: true,
      retainedStreams: activeStreamIds.length,
      expiresAt,
    };
  }

  /** Immediately cancels a parked host grace entry (e.g. on device revocation) and ends its retained streams. */
  cancelHostGrace(deviceId: string, endStreams?: (oldConn: TConn) => void): boolean {
    let canceled = false;
    const presence = this.presenceParked.get(deviceId);
    if (presence) {
      this.presenceParked.delete(deviceId);
      clearTimeout(presence.timer);
      canceled = true;
    }
    const entry = this.parked.get(deviceId);
    if (!entry) return canceled;
    this.parked.delete(deviceId);
    clearTimeout(entry.timer);
    for (const sid of entry.streamIds) this.streamParams.delete(sid);
    endStreams?.(entry.oldConn);
    return true;
  }

  /** Cancels and disposes all pending grace timers (e.g. during Relay.close()). */
  disposeAll(): void {
    for (const entry of this.parked.values()) {
      clearTimeout(entry.timer);
    }
    this.parked.clear();
    for (const entry of this.presenceParked.values()) {
      clearTimeout(entry.timer);
    }
    this.presenceParked.clear();
    this.streamParams.clear();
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

export function recordRelayStreamParams(relayInstance: object, relayId: string, params: unknown): void {
  getHostResumeGraceManager(relayInstance).recordStreamParams(relayId, params);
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
  opts?: { closeCode?: number },
): HostDisconnectOutcome {
  return getHostResumeGraceManager<TConn>(relayInstance).onHostDisconnect(conn, hooks, opts);
}

export function getRelayHostPresenceGrace<TConn extends GraceConnLike>(
  relayInstance: object,
  deviceId: string,
): HostPresenceGraceInfo<TConn> | undefined {
  return getHostResumeGraceManager<TConn>(relayInstance).getPresenceGrace(deviceId);
}

export function cancelRelayHostGrace<TConn extends GraceConnLike>(
  relayInstance: object,
  deviceId: string,
  endStreams?: (oldConn: TConn) => void,
): boolean {
  return getHostResumeGraceManager<TConn>(relayInstance).cancelHostGrace(deviceId, endStreams);
}

export function disposeRelayHostGrace(relayInstance: object): void {
  getHostResumeGraceManager(relayInstance).disposeAll();
}
