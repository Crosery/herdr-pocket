import {
  PORTAL_AUDIO_BASE64_SIZE, PORTAL_AUDIO_ENCODING, PORTAL_AUDIO_FRAMES, PORTAL_AUDIO_RATE,
  isPortalAudioEvent, isPortalAudioNonce,
  type PortalAudioEvent, type PortalAudioStatus, type PortalEgoSpaceState,
  type PortalItem, type PortalKind, type PortalStreamEvent,
} from "@herdr-pocket/protocol";
import type { CdpBrowserPool, CdpSession } from "./cdpBrowser.ts";
import type { PortalWatcherTransport } from "./lowBwProfile.ts";

/** viewerId comes from the authenticated RPC envelope, never from page or request data. */
export interface PortalOpenOptions {
  viewerId?: string;
  agentKey?: string;
  kind: PortalKind;
  target?: string;
  url?: string;
  windowId?: string;
  reveal?: boolean;
  title?: string;
  egoSpace?: PortalEgoSpaceState;
}

export interface PortalSubscribeOptions {
  portalId?: string;
  agent?: string;
  fps?: number;
  maxWidth?: number;
  quality?: number;
  showCursor?: boolean;
  binaryFrames?: boolean;
  adaptiveWindow?: boolean;
  videoCodecs?: Array<"h264" | "hevc">;
  transport?: PortalWatcherTransport;
  getBufferedBytes?: () => number;
  audio?: { nonce: unknown; authorized: () => boolean };
}

// One outstanding pull and one latest block. Never accumulate an audio recording.
const BLOCK_MS = PORTAL_AUDIO_FRAMES * 1000 / PORTAL_AUDIO_RATE;
const MAX_BACKLOG_BYTES = PORTAL_AUDIO_BASE64_SIZE * Math.ceil(250 / BLOCK_MS); // quarter-second backlog
const HEARTBEAT_MS = 500; // paused readers also check for lost ownership twice a second
const READER_LEASE_MS = HEARTBEAT_MS * 3; // allow two late pulls, then tear down even if CDP vanished
const CDP_TIMEOUT_MS = READER_LEASE_MS + HEARTBEAT_MS;
const MAX_STARTS_PER_PAGE = 4096; // bound per-page replay history; never evict a still-valid nonce

/**
 * Runs only in a private top-frame world. No bindings or functions are exposed to page JS.
 * The only CDP handle is the returned reader. It cannot select another element or URL.
 * Browser captureStream enforces origin cleanliness; we additionally reject credentials,
 * credentialed CORS loads, protected media, streams, source changes and ambiguous playback.
 */
export const PORTAL_AUDIO_READER = String.raw`(() => {
  const rate = ${PORTAL_AUDIO_RATE};
  const frames = ${PORTAL_AUDIO_FRAMES};
  const heartbeat = ${HEARTBEAT_MS};
  const leaseMs = ${READER_LEASE_MS};
  const reject = state => ({ pull: () => ({ state }), stop() {} });
  if (window !== window.top || !/^https?:$/.test(location.protocol) ||
      typeof AudioContext !== "function" || typeof AbortController !== "function") return reject("unsupported");
  const media = [...document.querySelectorAll("audio,video")];
  const playing = media.filter(m => !m.paused && !m.ended && !m.muted && m.volume > 0);
  if (playing.length > 1 || (!playing.length && media.length > 1)) return reject("busy");
  const el = playing[0] || media[0];
  if (!el || typeof el.captureStream !== "function") return reject("unsupported");
  const allowedUrl = raw => {
    if (!raw) return false;
    try {
      const u = new URL(raw, location.href);
      return /^https?:$/.test(u.protocol) && u.origin === location.origin && !u.username && !u.password;
    } catch { return false; }
  };
  const sourceUrl = el.currentSrc || el.src || el.querySelector("source[src]")?.src;
  const valid = () => el.isConnected && el.ownerDocument === document && !el.srcObject &&
    !el.mediaKeys && !el.error && el.crossOrigin !== "use-credentials" && allowedUrl(sourceUrl) &&
    (el.currentSrc || el.src || el.querySelector("source[src]")?.src) === sourceUrl;
  if (!valid()) return reject("denied");
  if (el.muted || el.volume === 0) return reject("ended");

  const controller = new AbortController();
  const opts = { signal: controller.signal };
  let context, stream, node, processor, track, watchdog, expiry, waiting, pending, final;
  let state = "waiting";
  let lastBlock = performance.now();
  const release = () => {
    if (processor) processor.onaudioprocess = null;
    processor?.disconnect();
    node?.disconnect();
    if (stream) for (const t of stream.getTracks()) t.stop();
    if (context) void context.close().catch(() => {});
    processor = node = track = stream = context = null;
  };
  const deliver = value => {
    if (!waiting) { pending = value; return; }
    clearTimeout(watchdog);
    const done = waiting;
    waiting = null;
    done(value);
  };
  const finish = reason => {
    if (final) return;
    final = { state: reason };
    clearTimeout(expiry);
    controller.abort();
    release();
    deliver(final);
  };
  const touch = () => {
    clearTimeout(expiry);
    expiry = setTimeout(() => finish("interrupted"), leaseMs);
  };
  const suspend = reason => {
    if (final) return;
    release();
    state = reason;
    deliver({ state });
  };
  const check = () => {
    if (final) return false;
    if (!valid()) finish("denied");
    else if (el.muted || el.volume === 0 || el.ended) finish("ended");
    else if (el.seeking) suspend("seeking");
    else if (el.paused) suspend("paused");
    else return true;
    return false;
  };
  const begin = () => {
    if (!check() || context || el.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return;
    state = "waiting";
    try {
      stream = el.captureStream();
      for (const t of stream.getVideoTracks()) t.stop();
      const tracks = stream.getAudioTracks();
      if (tracks.length !== 1) return finish("unsupported");
      track = tracks[0];
      const ctx = context = new AudioContext({ sampleRate: rate });
      if (ctx.sampleRate !== rate || typeof ctx.createScriptProcessor !== "function") return finish("unsupported");
      node = ctx.createMediaStreamSource(stream);
      processor = ctx.createScriptProcessor(frames, 1, 1);
      lastBlock = performance.now();
      processor.onaudioprocess = ev => {
        // The local graph is a silent sink. Never route samples back to the source machine.
        ev.outputBuffer.getChannelData(0).fill(0);
        if (context !== ctx || !check()) return;
        if (track.readyState !== "live" || !track.enabled) return finish("interrupted");
        if (track.muted) {
          if (performance.now() - lastBlock >= leaseMs) finish("unsupported");
          return;
        }
        lastBlock = performance.now();
        if (!waiting && pending && pending.state !== "pcm") return;
        const src = ev.inputBuffer.getChannelData(0);
        if (src.length !== frames) return finish("unsupported");
        const bytes = new Uint8Array(frames * 2);
        const out = new DataView(bytes.buffer);
        for (let i = 0; i < frames; i++) {
          const sample = Math.max(-1, Math.min(1, src[i] * el.volume));
          out.setInt16(i * 2, Math.round(sample * 32767), true);
        }
        deliver({ state: "pcm", pcm: btoa(String.fromCharCode(...bytes)) });
      };
      node.connect(processor);
      processor.connect(ctx.destination);
      void ctx.resume().catch(() => { if (context === ctx) finish("unsupported"); });
    } catch { finish("unsupported"); }
  };
  el.addEventListener("playing", begin, opts);
  el.addEventListener("seeked", begin, opts);
  el.addEventListener("pause", () => suspend("paused"), opts);
  el.addEventListener("seeking", () => suspend("seeking"), opts);
  el.addEventListener("volumechange", check, opts);
  for (const type of ["encrypted", "emptied", "error"]) el.addEventListener(type, () => finish("denied"), opts);
  el.addEventListener("ended", () => finish("ended"), opts);
  window.addEventListener("pagehide", () => finish("changed"), opts);
  touch();
  if (!el.paused) begin();
  return {
    stop() { finish("ended"); },
    pull() {
      if (final) return final;
      touch();
      if (!valid()) finish("denied");
      if (el.muted || el.volume === 0) finish("ended");
      if (pending) {
        const next = pending;
        pending = null;
        if (next.state !== "pcm" || performance.now() - lastBlock < frames * 1000 / rate) return next;
      }
      if (waiting) return { state: "busy" };
      return new Promise(resolve => {
        waiting = resolve;
        watchdog = setTimeout(() => {
          if (context && (context.state !== "running" || performance.now() - lastBlock >= leaseMs)) finish("unsupported");
          else deliver({ state });
        }, heartbeat);
      });
    }
  };
})()`;

type AudioPool = Pick<CdpBrowserPool, "get" | "isExclusiveAudioTarget">;
type PullResult = { state: "pcm"; pcm: string } | { state: PortalAudioStatus };
interface Page {
  session: CdpSession;
  portalId: string;
  viewerId: string;
  agent?: string;
  targetId: string;
  generation: number;
  origin: string;
  hostId: string;
  used: Set<string>;
  active?: (reason?: PortalAudioStatus) => void;
}

function webOrigin(raw?: string): string | undefined {
  if (!raw) return;
  try {
    const url = new URL(raw);
    if (!/^https?:$/.test(url.protocol) || url.username || url.password) return;
    return url.origin;
  } catch {
    return;
  }
}

function wantsAudio(opts: PortalOpenOptions): boolean {
  return !!(opts.viewerId && opts.kind === "browser" && !opts.egoSpace && webOrigin(opts.url));
}

async function releaseReader(session: CdpSession, objectId: string): Promise<void> {
  if (session.closed) return;
  await session.rawCdp("Runtime.callFunctionOn", {
    objectId, functionDeclaration: "function () { this.stop(); }", silent: true,
  }, CDP_TIMEOUT_MS).catch(() => {});
  await session.rawCdp("Runtime.releaseObject", { objectId }, CDP_TIMEOUT_MS).catch(() => {});
}

/** An isolated world and object handle scoped to the original top-level document only. */
async function createReader(page: Page, current: () => boolean): Promise<string | undefined> {
  const s = page.session;
  const { frameTree } = await s.rawCdp("Page.getFrameTree", {}, CDP_TIMEOUT_MS);
  const frame = frameTree?.frame;
  if (!current() || !frame?.id || frame.parentId || frame.unreachableUrl ||
      webOrigin(frame.url) !== page.origin || !frame.loaderId) return;
  const { executionContextId } = await s.rawCdp("Page.createIsolatedWorld", {
    frameId: frame.id, worldName: "portal-audio-reader",
  }, CDP_TIMEOUT_MS);
  if (!current() || !Number.isSafeInteger(executionContextId) || executionContextId <= 0) return;
  const check = await s.rawCdp("Page.getFrameTree", {}, CDP_TIMEOUT_MS);
  const top = check.frameTree?.frame;
  if (!current() || top?.id !== frame.id || top.loaderId !== frame.loaderId || webOrigin(top.url) !== page.origin) return;
  const { result, exceptionDetails } = await s.rawCdp("Runtime.evaluate", {
    contextId: executionContextId, expression: PORTAL_AUDIO_READER, silent: true, returnByValue: false,
  }, CDP_TIMEOUT_MS);
  if (!exceptionDetails && typeof result?.objectId === "string") return result.objectId;
}

function audioEnabled(page: Page, pool: AudioPool): boolean {
  const s = page.session;
  return !s.closed && !s.isAuthBlackout() && s.docGeneration === page.generation &&
    s.targetId === page.targetId && webOrigin(s.url) === page.origin &&
    pool.get(page.portalId) === s && pool.isExclusiveAudioTarget(page.portalId, s);
}

/** No audio data enters the normal portal watcher set, history, or discovery events. */
export class PortalAudioRouter {
  private pages = new Map<string, Page>();

  async open(pool: CdpBrowserPool, portalId: string, url: string, opts: PortalOpenOptions, hostId: string) {
    const viewerAudioCandidate = wantsAudio(opts);
    const result = await pool.open(portalId, url, {
      ...(viewerAudioCandidate ? { viewerAudioCandidate } : {}),
      fastOpen: true,
    });
    if (viewerAudioCandidate && result.audioCandidate && opts.viewerId) {
      const session = pool.get(portalId);
      const origin = webOrigin(url);
      if (session && session.targetId === result.targetId && origin) {
        const page: Page = {
          portalId, hostId, session, origin, viewerId: opts.viewerId, agent: opts.agentKey,
          generation: session.docGeneration, targetId: session.targetId, used: new Set(),
        };
        if (audioEnabled(page, pool)) {
          this.close(portalId);
          this.pages.set(portalId, page);
        }
      }
    }
    return result;
  }

  /** Kicks off a non-blocking first frame capture after `portal.open` returns so page paint streams immediately. */
  scheduleFastInitialCapture(
    session: CdpSession | undefined,
    isStillOpen: () => boolean,
    emitFrame: (frame: NonNullable<Awaited<ReturnType<CdpSession["captureOnce"]>>>) => void,
  ): void {
    if (!session) return;
    void session
      .captureOnce()
      .then((frame) => {
        if (frame && isStillOpen()) emitFrame(frame);
      })
      .catch(() => {});
  }

  capability(portalId: string): Pick<PortalItem, "audio"> {
    return this.pages.has(portalId) ? { audio: PORTAL_AUDIO_ENCODING } : {};
  }

  /** A second viewer attaching to this specific page ends its exclusive lifetime. */
  attachViewer(portalId: string, viewerId?: string): void {
    const page = this.pages.get(portalId);
    if (page && page.viewerId !== viewerId) this.close(portalId);
  }

  close(portalId: string): void {
    const page = this.pages.get(portalId);
    this.pages.delete(portalId);
    page?.active?.("changed");
  }

  clear(): void {
    for (const id of this.pages.keys()) this.close(id);
  }

  subscribe(
    params: PortalSubscribeOptions, viewerId: string | undefined, send: (ev: PortalStreamEvent) => void,
    pool: AudioPool, hostId: () => string, item: () => PortalItem | undefined,
  ): () => void {
    const { portalId, audio } = params;
    const audioNonce = audio?.nonce;
    if (!portalId || !audio || !isPortalAudioNonce(audioNonce)) throw new Error("无效的本页收听请求");
    let seq = 0;
    const deliver = (data: PullResult) => {
      const frame: PortalAudioEvent = { kind: "portal_audio", portalId, audioNonce, seq: ++seq, ...data };
      if (!isPortalAudioEvent(frame)) throw new Error("无效的声音数据");
      send(frame);
    };
    const page = this.pages.get(portalId);
    const refuse = (state: PortalAudioStatus) => {
      // Stream-open is synchronous. Never deliver a frame before its envelope exists.
      let live = true;
      queueMicrotask(() => {
        if (live) try { deliver({ state }); } catch { /* connection closed */ }
      });
      return () => { live = false; };
    };
    if (!page || !viewerId || viewerId !== page.viewerId || params.agent !== page.agent ||
        !audio.authorized() || page.hostId !== hostId()) return refuse("denied");
    if (page.used.has(audioNonce) || page.used.size >= MAX_STARTS_PER_PAGE) return refuse("interrupted");
    page.used.add(audioNonce);
    if (page.active) return refuse("busy");
    const session = page.session;
    let active = true;
    let reader: string | undefined;
    let off: (() => void) | undefined;
    const stop = (reason?: PortalAudioStatus) => {
      // Disconnect before reporting; a late close cannot affect the next reader.
      if (!active) return;
      active = false;
      if (page.active === stop) page.active = undefined;
      off?.();
      if (reader) void releaseReader(session, reader);
      if (reason) {
        try { deliver({ state: reason }); } catch { /* the viewer may already have left */ }
      }
    };
    const current = () => {
      if (!active) return false;
      const now = item();
      if (page.active !== stop || this.pages.get(portalId) !== page || !audio.authorized() ||
          !now || now.hostId !== page.hostId || page.hostId !== hostId() || now.id !== portalId ||
          now.kind !== "browser" || now.agentKey !== page.agent || now.egoSpace || now.aiBrowserSpaceId ||
          now.audio !== PORTAL_AUDIO_ENCODING || !audioEnabled(page, pool)) {
        stop("changed");
        return false;
      }
      return true;
    };

    const run = async () => {
      if (!current()) return;
      off = session.onCdpEvent((method, data) => {
        if ((method === "Page.frameNavigated" && !data?.frame?.parentId) ||
            method === "Page.navigatedWithinDocument" || method === "Runtime.executionContextsCleared" ||
            method === "Inspector.detached" || method === "Inspector.targetCrashed") stop("changed");
        if (method === "Network.responseReceived" && data?.type === "Media" &&
            webOrigin(data?.response?.url) !== page.origin) stop("denied");
      });
      deliver({ state: "waiting" });
      reader = await createReader(page, current);
      if (!active) {
        if (reader) await releaseReader(session, reader);
        return;
      }
      if (!reader) return stop("unsupported");

      let pressuredAt: number | undefined;
      while (current()) {
        const { result, exceptionDetails } = await session.rawCdp("Runtime.callFunctionOn", {
          objectId: reader, functionDeclaration: "function () { return this.pull(); }",
          returnByValue: true, awaitPromise: true, silent: true,
        }, CDP_TIMEOUT_MS);
        if (!current()) return;
        const value = result?.value;
        if (exceptionDetails || !value) return stop("unsupported");
        const state = value.state;
        // Rebuild, never spread, data from the renderer. Only fixed audio blocks or known statuses.
        if (state === "pcm") {
          const buffered = params.getBufferedBytes?.() ?? 0;
          if (!Number.isFinite(buffered) || buffered > MAX_BACKLOG_BYTES) {
            pressuredAt ??= performance.now();
            if (performance.now() - pressuredAt >= READER_LEASE_MS) return stop("interrupted");
            continue;
          }
          pressuredAt = undefined;
          deliver({ state, pcm: value.pcm });
        } else if (state === "paused" || state === "waiting" || state === "seeking") {
          deliver({ state });
        } else {
          return stop(state === "ended" || state === "denied" || state === "changed" ||
            state === "interrupted" || state === "busy" ? state : "unsupported");
        }
      }
    };
    page.active = stop;
    queueMicrotask(() => { void run().catch(() => stop("interrupted")); });
    return () => stop();
  }
}
