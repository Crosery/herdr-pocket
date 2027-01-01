import { createElement, useLayoutEffect, useRef, useState } from "react";
import { Volume1, Volume2, VolumeX } from "lucide-react";
import {
  isPortalAudioEvent, isPortalAudioNonce, PORTAL_AUDIO_ENCODING, PORTAL_AUDIO_FRAMES,
  PORTAL_AUDIO_RATE, PORTAL_HEARTBEAT_MS,
  type Agent, type PortalAudioRequest, type PortalAudioStatus, type PortalItem,
} from "@herdr-pocket/protocol";

// Keep one block of lead. A transport batch of four takes ~171ms; the
// block already on the output device is not part of that future budget.
const PACKET_SECONDS = PORTAL_AUDIO_FRAMES / PORTAL_AUDIO_RATE;
const BATCH_BLOCKS = 4;
const RECOVERY_BLOCKS = BATCH_BLOCKS - 1; // restore one free slot after overflow
// An opening can span multiple relay hops. Bound a missing confirmation by
// twelve normal portal heartbeat intervals, including a blocked audio resume.
export const PORTAL_AUDIO_WAIT_MS = PORTAL_HEARTBEAT_MS * 12;
type Status = PortalAudioStatus | "idle" | "connecting" | "receiving" | "quiet" | "timeout" | "offline";
type StopReason = Exclude<Status, "connecting" | "receiving" | "quiet" | "waiting" | "paused" | "seeking">;
const messages: Record<Status, string> = {
  idle: "收听本页",
  connecting: "正在请求本页声音",
  waiting: "等待本页播放媒体",
  paused: "本页媒体已暂停",
  seeking: "正在定位播放位置",
  quiet: "暂未检测到本页声音",
  receiving: "正在接收本页声音",
  ended: "本页已静音或播放结束",
  denied: "本页未获收听权限，仅支持同源、未受保护的音视频",
  unsupported: "仅支持来源电脑新开的独占页面和兼容的音视频",
  changed: "页面或账号已切换，已停止收听",
  busy: "本页声音通道正在使用中",
  interrupted: "声音回传已中断，请重新收听",
  timeout: "未收到本页声音状态，请重新收听",
  offline: "来源电脑已断开，恢复连接后可重新收听",
};

type Stop = () => void;
type AudioSource = Pick<PortalItem, "id" | "hostId" | "agentKey" | "kind" | "createdAt" |
  "url" | "audio" | "canInteract" | "streamError" | "aiBrowserSpaceId" | "aiBrowserPageLabel">;
type Owner = { item: AudioSource; server: string | null; viewer: string | null };
type Snapshot = Omit<Owner, "item"> & {
  item?: AudioSource;
  host?: { kind: string; id: string; online: boolean };
  agent?: Pick<Agent, "key" | "deviceId">;
  reachable: boolean;
  visible: boolean;
};

export function portalAudioBlock(owner: Owner, now: Snapshot): StopReason | null {
  const page = owner.item;
  const { item, host, agent } = now;
  if (!owner.viewer || !owner.server || owner.server !== now.server || owner.viewer !== now.viewer ||
      !now.visible || !item || !page.id || !page.hostId || page.kind !== "browser" || item.kind !== page.kind ||
      item.hostId !== page.hostId || item.id !== page.id || item.agentKey !== page.agentKey ||
      item.createdAt !== page.createdAt || item.url !== page.url ||
      item.aiBrowserSpaceId !== page.aiBrowserSpaceId || item.aiBrowserPageLabel !== page.aiBrowserPageLabel ||
      (page.agentKey !== undefined && (!page.agentKey || agent?.key !== page.agentKey || agent.deviceId !== page.hostId))) {
    return "changed";
  }
  if (!host || host.kind !== "host" || host.id !== page.hostId || !host.online || !now.reachable) return "offline";
  if (page.audio !== PORTAL_AUDIO_ENCODING || item.audio !== PORTAL_AUDIO_ENCODING) return "unsupported";
  if (!page.canInteract || !item.canInteract || item.streamError || page.streamError) return "denied";
  return null;
}

export function portalAudioNonce(crypto: Crypto): string {
  if (crypto.randomUUID) return crypto.randomUUID();
  // Some embedded contexts expose secure random bytes but not randomUUID.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  return Array.from(bytes, (byte, i) =>
    ([4, 6, 8, 10].includes(i) ? "-" : "") + byte.toString(16).padStart(2, "0")).join("");
}

type AudioRuntime = {
  read: () => Snapshot;
  observe: (check: () => void) => Stop;
  context: () => AudioContext;
  nonce: () => string;
  subscribe: (host: string, kind: "portal", request: PortalAudioRequest,
    event: (value: unknown) => void, state: (value: unknown) => void) => Stop;
  report: (state: Status, listening: boolean) => void;
  deadline?: (fire: Stop) => Stop;
};

function deadline(fire: Stop): Stop {
  const timer = setTimeout(fire, PORTAL_AUDIO_WAIT_MS);
  return () => clearTimeout(timer);
}

function release(stop: Stop | undefined) {
  try { stop?.(); } catch { /* A broken transport must not prevent local teardown. */ }
}

type Session = { host: string; portal: string; stop: (reason: StopReason) => void };
let audible: Session | null = null;

export function stopNavigatingPortalAudio(item: Pick<PortalItem, "hostId" | "id">) {
  if (audible?.host === item.hostId && audible.portal === item.id) audible.stop("changed");
}

/** Construction is inert. Only start(), called synchronously inside a click,
 * creates the output context. Each run owns its nodes, callbacks and nonce. */
export function createPortalAudioOutput(runtime: AudioRuntime) {
  let run: Session | null = null;
  function start(source: Owner) {
    if (run) return;
    // Compare against the click, even if a later store update mutates a shared record in place.
    const owner = { ...source, item: { ...source.item } };
    const blocked = portalAudioBlock(owner, runtime.read());
    if (blocked) { runtime.report(blocked, false); return; }
    const { hostId, id, agentKey } = owner.item;
    audible?.stop("idle");
    const nodes = new Map<AudioBufferSourceNode, { at: number; buffer: AudioBuffer }>();
    let recovering = false;
    let context: AudioContext | undefined;
    let unsubscribe: Stop | undefined;
    let unwatch: Stop | undefined;
    let cancelDeadline: Stop | undefined;
    let lastSeq = 0;
    let nextTime = 0;
    let status: Status = "connecting";
    let opened = false;
    const session: Session = { host: hostId, portal: id, stop };
    run = audible = session;

    function remove(node: AudioBufferSourceNode) {
      node.onended = null;
      nodes.delete(node);
      release(() => node.stop());
      release(() => node.disconnect());
    }
    function flush() {
      for (const node of nodes.keys()) remove(node);
      nextTime = 0;
      recovering = false;
    }
    function stop(reason: StopReason) {
      if (run !== session) return;
      run = null;
      if (audible === session) audible = null;
      flush();
      if (context) {
        context.onstatechange = null;
        release(() => { void context!.close().catch(() => {}); });
      }
      release(cancelDeadline);
      release(unwatch);
      release(unsubscribe);
      runtime.report(reason, false);
    }
    function current() {
      if (run !== session) return false;
      const fault = portalAudioBlock(owner, runtime.read());
      if (fault) stop(fault);
      return !fault;
    }
    function update(next: Status) {
      if (status === next) return;
      status = next;
      runtime.report(next, true);
    }
    function armDeadline() {
      release(cancelDeadline);
      cancelDeadline = (runtime.deadline ?? deadline)(() => stop("timeout"));
    }
    function schedule(ctx: AudioContext, buffer: AudioBuffer, at: number) {
      const node = ctx.createBufferSource();
      nodes.set(node, { at, buffer });
      node.buffer = buffer;
      node.onended = () => { nodes.delete(node); node.disconnect(); };
      node.connect(ctx.destination);
      node.start(at);
      nextTime = at + PACKET_SECONDS;
    }
    function play(ctx: AudioContext, pcm: string) {
      const bytes = atob(pcm);
      const buffer = ctx.createBuffer(1, PORTAL_AUDIO_FRAMES, PORTAL_AUDIO_RATE);
      const samples = buffer.getChannelData(0);
      let signal = false;
      for (let i = 0; i < PORTAL_AUDIO_FRAMES; i++) {
        const word = bytes.charCodeAt(i * 2) | (bytes.charCodeAt(i * 2 + 1) << 8);
        const signed = (word << 16) >> 16;
        samples[i] = signed / 32768;
        if (signed !== 0) signal = true;
      }
      const now = ctx.currentTime;
      const pending: { node: AudioBufferSourceNode; at: number; buffer: AudioBuffer }[] = [];
      for (const [node, slot] of nodes) {
        // A delayed onended callback is not evidence of queued audio.
        if (slot.at + PACKET_SECONDS <= now) remove(node);
        else if (slot.at > now + 1 / PORTAL_AUDIO_RATE) pending.push({ node, ...slot });
      }
      if (pending.length < RECOVERY_BLOCKS) recovering = false;
      if (pending.length >= (recovering ? RECOVERY_BLOCKS : BATCH_BLOCKS)) {
        // start() is immutable. Compact only future slots, retaining the newest
        // buffers in order at the original head time. Never interrupt the head
        // already playing, or add a fresh jitter lead during a continuous burst.
        recovering = true;
        nextTime = pending[0]!.at;
        for (const slot of pending) remove(slot.node);
        for (const slot of pending.slice(1 - RECOVERY_BLOCKS)) schedule(ctx, slot.buffer, nextTime);
      }
      schedule(ctx, buffer, nextTime >= now && nextTime > 0 ? nextTime : now + PACKET_SECONDS);
      update(signal ? "receiving" : "quiet");
    }

    function subscribe(ctx: AudioContext, audioNonce: string) {
      if (!current()) return;
      if (ctx.state !== "running") { stop("interrupted"); return; }
      ctx.onstatechange = () => { if (ctx.state !== "running") stop("interrupted"); };
      const off = runtime.subscribe(hostId, "portal", { portalId: id, agent: agentKey, audioOnly: true, audioNonce },
        event => {
          if (!current()) return;
          if (!isPortalAudioEvent(event)) {
            if (!event || typeof event !== "object" || !("kind" in event)) return;
            if (event.kind === "host_resumed") stop("interrupted");
            if (event.kind === "portal_event" && "action" in event && event.action === "closed" && "item" in event) {
              const closed = event.item;
              if (closed && typeof closed === "object" && "hostId" in closed && "id" in closed &&
                  closed.hostId === hostId && closed.id === id) stop("changed");
            }
            return;
          }
          if (event.portalId !== id || event.audioNonce !== audioNonce || event.seq <= lastSeq) return;
          if (ctx.state !== "running") { stop("interrupted"); return; }
          if (lastSeq && event.seq !== lastSeq + 1) flush();
          lastSeq = event.seq;
          // Idle media emits status heartbeats too. Only a newer, bound packet
          // extends the lease, so a half-open paused stream cannot linger.
          armDeadline();
          switch (event.state) {
            case "pcm":
              try { play(ctx, event.pcm); } catch { stop("interrupted"); }
              break;
            case "waiting": case "paused": case "seeking":
              flush();
              update(event.state);
              break;
            default: stop(event.state);
          }
        },
        state => {
          if (run !== session || !state || typeof state !== "object" || !("kind" in state)) return;
          if (state.kind === "live") {
            if (opened) stop("interrupted");
            opened = true;
          } else if (state.kind === "stale") stop("offline");
          else if (state.kind === "error") {
            const code = "code" in state ? state.code : null;
            stop(code === "unsupported" ? "unsupported" : code === "forbidden" || code === "unauthorized" ? "denied" : "interrupted");
          }
        });
      // subscribeStream can synchronously report a stale/denied session.
      if (run === session) unsubscribe = off;
      else release(off);
    }

    runtime.report("connecting", true);
    try {
      const nonce = runtime.nonce();
      if (!isPortalAudioNonce(nonce)) { stop("unsupported"); return; }
      const off = runtime.observe(() => { current(); });
      if (run !== session) { release(off); return; }
      unwatch = off;
      if (!current()) return;
      armDeadline();
      const ctx = context = runtime.context();
      if (ctx.state === "running") subscribe(ctx, nonce);
      else void ctx.resume().then(() => subscribe(ctx, nonce)).catch(() => stop("interrupted"));
    } catch {
      stop(context ? "interrupted" : "unsupported");
    }
  }
  return {
    start,
    stop: () => run?.stop("idle"),
    get listening() { return run !== null; },
  };
}

// The modal supplies the existing repositories and primitive; importing this
// module alone never loads the desktop shell or connects to a relay.
type Bindings = Pick<typeof import("./store"), "settingsStore" | "liveStore" | "findAgent"> &
  Pick<typeof import("./portalClient"), "portalStore" | "selectPortalItem"> &
  Pick<typeof import("./relay"), "subscribeStream"> &
  { PocketIconButton: React.ComponentType<React.ComponentPropsWithRef<"button"> &
    { tooltip?: string; size?: "sm"; active: boolean }> };
type ButtonProps = {
  item: PortalItem;
  hostId: string;
  portalId: string | null;
  agent?: Agent;
  toast: (message: string, error?: boolean) => void;
};

export function createPortalAudioButton({
  liveStore, settingsStore, findAgent, portalStore, selectPortalItem, subscribeStream, PocketIconButton,
}: Bindings) {
  return function PortalAudioButton({ item, hostId, portalId, agent, toast }: ButtonProps) {
    const viewer = settingsStore.use(s => s.deviceId);
    const server = settingsStore.use(s => s.server);
    const output = useRef<ReturnType<typeof createPortalAudioOutput> | null>(null);
    const [status, setStatus] = useState<Status>("idle");
    const supported = item.audio === PORTAL_AUDIO_ENCODING && typeof AudioContext === "function" &&
      typeof globalThis.crypto?.getRandomValues === "function";
    useLayoutEffect(() => {
      setStatus("idle");
      return () => {
        const previous = output.current;
        output.current = null;
        previous?.stop();
      };
    }, [hostId, portalId, agent?.key, agent?.deviceId, item.id, item.hostId, item.agentKey, item.createdAt,
      item.url, item.aiBrowserPageLabel, item.aiBrowserSpaceId, supported, viewer, server]);

    function toggle() {
      if (output.current?.listening) { output.current.stop(); return; }
      if (!supported) { toast(messages.unsupported); return; }
      if (portalId !== item.id || hostId !== item.hostId ||
          (agent && (agent.deviceId !== hostId || agent.key !== item.agentKey))) {
        toast(messages.changed, true);
        return;
      }
      const controller = createPortalAudioOutput({
        read() {
          const live = liveStore.get();
          const settings = settingsStore.get();
          return {
            server: settings.server, viewer: settings.deviceId,
            host: live.devices[hostId],
            reachable: live.link !== "unauthorized" && (live.link === "online" || !!live.direct[hostId]),
            visible: document.visibilityState !== "hidden",
            item: selectPortalItem(portalStore.get(), hostId, portalId),
            agent: item.agentKey ? findAgent(item.agentKey) : undefined,
          };
        },
        observe(check) {
          const off = [liveStore.subscribe(check), settingsStore.subscribe(check), portalStore.subscribe(check)];
          document.addEventListener("visibilitychange", check);
          window.addEventListener("pagehide", controller.stop);
          return () => {
            for (const unsubscribe of off) unsubscribe();
            document.removeEventListener("visibilitychange", check);
            window.removeEventListener("pagehide", controller.stop);
          };
        },
        context: () => new AudioContext({ latencyHint: "interactive" }),
        nonce: () => portalAudioNonce(globalThis.crypto),
        subscribe: subscribeStream,
        report(next, listening) {
          if (output.current !== controller) return;
          setStatus(next);
          if (!listening && next !== "idle") toast(messages[next], next !== "ended" && next !== "changed");
          if (next === "waiting") toast(messages.waiting);
        },
      });
      output.current = controller;
      controller.start({ item, viewer, server });
    }

    const listening = !!output.current?.listening;
    const label = !supported ? "暂不支持收听本页" : listening ? "停止收听" :
      status === "idle" || status === "ended" ? "收听本页" : "重新收听";
    const props = {
      size: "sm" as const, active: listening, onClick: toggle,
      "aria-label": label, "aria-pressed": listening, "data-testid": "portal-page-audio",
      "data-audio-state": supported ? status : "unsupported",
      tooltip: !supported ? messages.unsupported : status === "idle" ? label : messages[status] + " · " + label,
    };
    return createElement(PocketIconButton, props, createElement(
      !listening ? VolumeX : status === "receiving" ? Volume2 : Volume1, { size: 14, "aria-hidden": true },
    ));
  };
}
