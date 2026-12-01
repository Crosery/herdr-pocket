/**
 * Executable failing performance-regression benchmarks for CONFIRMED REAL latency
 * and throughput bottlenecks across `apps/hostd/src/**`, `apps/relay/src/**`,
 * and `apps/desktop/src/**`.
 *
 * Every test measures real deterministic quantitative metrics (p50, p95, p99, max,
 * throughput, RPC count, event-loop lag) against strict target budgets so that:
 *   1. Unoptimized production code FAILS RED strictly on budget assertions.
 *   2. Once production code is optimized, this exact READ-ONLY suite flips GREEN
 *      and permanently guards against latency regressions.
 *
 * Companion catalog: `tests/bugs/perf-latency-bugs.md`.
 * Benchmark table runner: `node scripts/verify/perf.mjs [--report-only] [--json]`.
 *
 * Run directly from repository root (zero external loader required):
 *   node --test tests/bugs/perf-latency-bugs.test.ts
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire, registerHooks, stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { WebSocket as WsType } from "ws";

// ---------------------------------------------------------------------------
// Deterministic Hook & Module Loader (zero Vite/JSX toolchain required)
// ---------------------------------------------------------------------------

interface HookSlot {
  val?: unknown;
  current?: unknown;
  fn?: unknown;
  deps?: unknown[];
  cleanup?: (() => void) | void;
}

class MiniReactHookRuntime {
  private idx = 0;
  private slots: HookSlot[] = [];
  private effects: Array<() => void> = [];

  beginRender(): void {
    this.idx = 0;
    this.effects = [];
  }

  commitEffects(): void {
    for (const run of this.effects.splice(0)) run();
  }

  reset(): void {
    for (const s of this.slots) {
      if (s && typeof s.cleanup === "function") s.cleanup();
    }
    this.slots = [];
    this.effects = [];
    this.idx = 0;
  }

  private depsChanged(prev: unknown[] | undefined, next: unknown[] | undefined): boolean {
    if (!prev || !next) return true;
    if (prev.length !== next.length) return true;
    for (let i = 0; i < prev.length; i++) {
      if (!Object.is(prev[i], next[i])) return true;
    }
    return false;
  }

  useState<T>(init: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
    const i = this.idx++;
    if (!this.slots[i]) {
      this.slots[i] = { val: typeof init === "function" ? (init as () => T)() : init };
    }
    const slot = this.slots[i]!;
    return [
      slot.val as T,
      (next) => {
        slot.val = typeof next === "function" ? (next as (p: T) => T)(slot.val as T) : next;
      },
    ];
  }

  useRef<T>(init: T): { current: T } {
    const i = this.idx++;
    if (!this.slots[i]) this.slots[i] = { current: init };
    return this.slots[i] as { current: T };
  }

  useCallback<T>(fn: T, deps?: unknown[]): T {
    const i = this.idx++;
    const prev = this.slots[i];
    if (!prev || this.depsChanged(prev.deps, deps)) {
      this.slots[i] = { fn, deps };
    }
    return this.slots[i]!.fn as T;
  }

  useMemo<T>(fn: () => T, deps?: unknown[]): T {
    const i = this.idx++;
    const prev = this.slots[i];
    if (!prev || this.depsChanged(prev.deps, deps)) {
      this.slots[i] = { val: fn(), deps };
    }
    return this.slots[i]!.val as T;
  }

  useEffect(fn: () => (() => void) | void, deps?: unknown[]): void {
    const i = this.idx++;
    const prev = this.slots[i];
    if (!prev || this.depsChanged(prev.deps, deps)) {
      this.effects.push(() => {
        if (typeof prev?.cleanup === "function") prev.cleanup();
        const cleanup = fn();
        this.slots[i] = { deps, cleanup };
      });
    }
  }

  useLayoutEffect(fn: () => (() => void) | void, deps?: unknown[]): void {
    this.useEffect(fn, deps);
  }

  useSyncExternalStore<T>(_subscribe: (cb: () => void) => () => void, getSnap: () => T): T {
    return getSnap();
  }
}

const miniReact = new MiniReactHookRuntime();
(globalThis as unknown as { __HP_PERF_REACT__: MiniReactHookRuntime }).__HP_PERF_REACT__ = miniReact;

const protoUrl = new URL("../../packages/protocol/src/index.ts", import.meta.url).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") {
      return nextResolve(protoUrl, context);
    }
    if (specifier.endsWith(".css")) {
      return { url: "herdr-perf-stub:css", shortCircuit: true };
    }
    if (specifier === "react") {
      return { url: "herdr-perf-stub:react", shortCircuit: true };
    }
    if (
      specifier === "lucide-react" ||
      specifier.startsWith("@xterm/") ||
      specifier.startsWith("@tauri-apps/")
    ) {
      return { url: `herdr-perf-stub:noop:${specifier}`, shortCircuit: true };
    }
    try {
      return nextResolve(specifier, context);
    } catch (err: unknown) {
      if (
        (err as NodeJS.ErrnoException)?.code === "ERR_MODULE_NOT_FOUND" &&
        (specifier.startsWith("./") || specifier.startsWith("../")) &&
        !/\.[a-z]+$/i.test(specifier)
      ) {
        for (const ext of [".ts", ".tsx"]) {
          try {
            return nextResolve(specifier + ext, context);
          } catch {
            // try next extension
          }
        }
      }
      throw err;
    }
  },
  load(url, context, nextLoad) {
    if (url === "herdr-perf-stub:css") {
      return { format: "module", shortCircuit: true, source: "export default {};" };
    }
    if (url === "herdr-perf-stub:react") {
      return {
        format: "module",
        shortCircuit: true,
        source: [
          "const R = globalThis.__HP_PERF_REACT__;",
          "export const useState = (...a) => R.useState(...a);",
          "export const useRef = (...a) => R.useRef(...a);",
          "export const useCallback = (...a) => R.useCallback(...a);",
          "export const useMemo = (...a) => R.useMemo(...a);",
          "export const useEffect = (...a) => R.useEffect(...a);",
          "export const useLayoutEffect = (...a) => R.useLayoutEffect(...a);",
          "export const useSyncExternalStore = (...a) => R.useSyncExternalStore(...a);",
          "export default R;",
        ].join("\n"),
      };
    }
    if (url.startsWith("herdr-perf-stub:noop:")) {
      return {
        format: "module",
        shortCircuit: true,
        source: [
          "export const ChevronDown = () => null;",
          "export const ChevronUp = () => null;",
          "export const X = () => null;",
          "export class Terminal {}",
          "export class FitAddon {}",
          "export class ImageAddon {}",
          "export class Unicode11Addon {}",
          "export class WebglAddon {}",
          "export const listen = async () => () => {};",
          "export default {};",
        ].join("\n"),
      };
    }
    if (url.endsWith("/apps/desktop/src/components/TerminalSurface.tsx")) {
      // Load real TerminalSurface.tsx logic up to the final JSX return and expose `sendInput` / `sendAutoInput`.
      const src = readFileSyncUtf8(fileURLToPath(url));
      const cut = src.indexOf("\n  return (\n    <div");
      if (cut < 0) {
        throw new Error("Unexpected TerminalSurface.tsx layout: JSX return anchor not found");
      }
      const pureTs = `${src.slice(0, cut)}\n  return { sendInput, sendAutoInput } as unknown as never;\n}\n`;
      return {
        format: "module",
        shortCircuit: true,
        source: stripTypeScriptTypes(pureTs),
      };
    }
    if (url.endsWith(".tsx")) {
      return {
        format: "module",
        shortCircuit: true,
        source: [
          "export const PocketActionIcon = () => null;",
          "export const PocketModal = () => null;",
          "export const useToast = () => ({ show: () => {} });",
          "export default {};",
        ].join("\n"),
      };
    }
    return nextLoad(url, context);
  },
});

import { readFileSync as readFileSyncUtf8 } from "node:fs";

const relayRequire = createRequire(new URL("../../apps/relay/package.json", import.meta.url));
const hostdRequire = createRequire(new URL("../../apps/hostd/package.json", import.meta.url));
const { WebSocket: NodeWebSocket } = relayRequire("ws") as { WebSocket: typeof WsType };
const { RTCPeerConnection: WeriftPeerConnection } = hostdRequire("werift") as {
  RTCPeerConnection: new (cfg: Record<string, unknown>) => any;
};

// Dynamic imports after registerHooks so desktop/hostd/relay modules resolve cleanly.
const { Relay } = await import("../../apps/relay/src/server.ts");
const { Store } = await import("../../apps/relay/src/store.ts");
const { HcAdapter } = await import("../../apps/hostd/src/hc.ts");
const { HcScreens } = await import("../../apps/hostd/src/hcscreen.ts");
const { PortalManager } = await import("../../apps/hostd/src/portal/index.ts");
const { hydrateAntigravityEvents } = await import("../../apps/hostd/src/uniflo.ts");
const { WebRtcDirectServer, patchWeriftSctpInternals } = await import("../../apps/hostd/src/webrtc.ts");

const {
  isDirectConnected,
  rpcCall,
  startRelayLink,
  stopRelayLink,
} = await import("../../apps/desktop/src/lib/relay.ts");
const { liveStore, settingsStore } = await import("../../apps/desktop/src/lib/store.ts");
const {
  resetPortalClientStateForTest,
  subscribeAgentPortalUpdates,
} = await import("../../apps/desktop/src/lib/portalClient.ts");
const { useHerdrDocSync } = await import("../../apps/desktop/src/shell/herdrDocSync.ts");
const { TerminalSurface } = await import("../../apps/desktop/src/components/TerminalSurface.tsx");

// ---------------------------------------------------------------------------
// Deterministic Utilities & Structured Benchmark Reporting
// ---------------------------------------------------------------------------

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Deterministic Mulberry32 PRNG (zero unseeded randomness). */
function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function percentile(samples: readonly number[], p: number): number {
  if (samples.length === 0) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return Number(sorted[idx]!.toFixed(2));
}

function round2(n: number): number {
  return Number(n.toFixed(2));
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

interface PerfMetricEntry {
  metric: string;
  measured: number;
  unit: string;
  budget: string;
  pass: boolean;
}

interface PerfScenarioReport {
  id: string;
  title: string;
  metrics: PerfMetricEntry[];
  extra?: Record<string, unknown>;
}

function emitPerfReport(
  t: { diagnostic: (msg: string) => void },
  report: PerfScenarioReport,
): void {
  t.diagnostic(`__PERF_RESULT__:${JSON.stringify(report)}`);
}

// ---------------------------------------------------------------------------
// Benchmark Suites (PERF-01 .. PERF-05)
// ---------------------------------------------------------------------------

describe("Performance & Latency Regression Benchmarks", () => {
  test("PERF-01A: lossy WebRTC P2P (15% UDP loss, 30ms RTT) must not stall interactive terminal.input behind bulk traffic when 30ms Relay is healthy", async (t) => {
    const rng = createMulberry32(20261201);
    const activeTimers = new Set<ReturnType<typeof setTimeout>>();
    const schedule = (fn: () => void, ms: number) => {
      const handle = setTimeout(() => {
        activeTimers.delete(handle);
        fn();
      }, ms);
      handle.unref?.();
      activeTimers.add(handle);
      return handle;
    };

    const udpStats = { sent: 0, dropped: 0, bytesSent: 0, bytesRecv: 0 };
    const clientWeriftPcs: any[] = [];

    const wrapSctpTransport = (sctp: any, lossRate: number, oneWayMs: number) => {
      if (!sctp?.transport || sctp.__hpLossWrapped) return;
      sctp.__hpLossWrapped = true;
      const origSend = sctp.transport.send.bind(sctp.transport);
      sctp.transport.send = (buf: Buffer) => {
        udpStats.sent += 1;
        udpStats.bytesSent += buf?.length ?? 0;
        if (rng() < lossRate) {
          udpStats.dropped += 1;
          return Promise.resolve();
        }
        const copy = Buffer.from(buf);
        return new Promise<void>((resolve) => {
          schedule(() => {
            udpStats.bytesRecv += copy.length;
            Promise.resolve(origSend(copy)).then(
              () => resolve(),
              () => resolve(),
            );
          }, oneWayMs);
        });
      };
    };

    // Standard browser-DOM DataChannel & RTCPeerConnection adapters backed by real `werift`.
    class DomDataChannelAdapter {
      private _dc: any;
      label: string;
      binaryType = "arraybuffer";
      onopen: ((ev: Event) => void) | null = null;
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      onclose: ((ev: Event) => void) | null = null;
      onerror: ((ev: Event) => void) | null = null;
      onbufferedamountlow: ((ev: Event) => void) | null = null;

      constructor(dc: any) {
        this._dc = dc;
        this.label = dc.label;
        dc.stateChanged.subscribe((st: string) => {
          if (st === "open") this.onopen?.(new Event("open"));
          else if (st === "closed") this.onclose?.(new Event("close"));
        });
        dc.onMessage.subscribe((msg: string | Buffer) => {
          const data =
            typeof msg === "string"
              ? msg
              : msg.buffer.slice(msg.byteOffset, msg.byteOffset + msg.byteLength);
          this.onmessage?.({ data });
        });
      }
      get readyState(): string {
        return this._dc.readyState;
      }
      get bufferedAmount(): number {
        return this._dc.bufferedAmount ?? 0;
      }
      set bufferedAmountLowThreshold(v: number) {
        this._dc.bufferedAmountLowThreshold = v;
      }
      send(data: string | ArrayBuffer | ArrayBufferView): void {
        if (data instanceof ArrayBuffer) this._dc.send(Buffer.from(data));
        else if (ArrayBuffer.isView(data)) {
          this._dc.send(Buffer.from(data.buffer, data.byteOffset, data.byteLength));
        } else {
          this._dc.send(data);
        }
      }
      close(): void {
        try {
          this._dc.close();
        } catch {
          // ignore
        }
      }
    }

    class DomRtcPeerConnectionAdapter {
      private _pc: any;
      onicecandidate: ((ev: { candidate: { candidate: string } | null }) => void) | null = null;
      onicegatheringstatechange: ((ev: Event) => void) | null = null;
      onconnectionstatechange: ((ev: Event) => void) | null = null;

      constructor() {
        this._pc = new WeriftPeerConnection({ iceServers: [], iceUseIpv4: true, iceUseIpv6: false });
        clientWeriftPcs.push(this._pc);
        this._pc.onIceCandidate.subscribe((c: { candidate: string } | null) => {
          this.onicecandidate?.({ candidate: c ? { candidate: c.candidate } : null });
        });
        this._pc.connectionStateChange.subscribe(() => {
          this.onconnectionstatechange?.(new Event("connectionstatechange"));
        });
      }
      get connectionState(): string {
        return this._pc.connectionState;
      }
      get iceGatheringState(): string {
        return this._pc.iceGatheringState;
      }
      get localDescription(): unknown {
        return this._pc.localDescription;
      }
      createDataChannel(label: string, init?: Record<string, unknown>): DomDataChannelAdapter {
        return new DomDataChannelAdapter(this._pc.createDataChannel(label, init));
      }
      createOffer(): Promise<unknown> {
        return this._pc.createOffer();
      }
      setLocalDescription(desc: unknown): Promise<void> {
        return this._pc.setLocalDescription(desc);
      }
      setRemoteDescription(desc: unknown): Promise<void> {
        return this._pc.setRemoteDescription(desc);
      }
      async getStats(): Promise<Map<string, Record<string, unknown>>> {
        // Expose realistic candidate-pair stats reflecting exact real injected UDP packets & drops
        // (0% loss before loss wraps, ~15% cumulative AND delta loss once 15% loss is active).
        const baseStun = 20;
        const reqSent = baseStun + udpStats.sent;
        const resRecv = Math.max(0, baseStun + udpStats.sent - udpStats.dropped);
        const m = new Map<string, Record<string, unknown>>();
        m.set("loc-1", {
          id: "loc-1",
          type: "local-candidate",
          candidateType: "srflx",
          protocol: "udp",
          address: "192.0.2.10",
          port: 50001,
        });
        m.set("rem-1", {
          id: "rem-1",
          type: "remote-candidate",
          candidateType: "srflx",
          protocol: "udp",
          address: "198.51.100.20",
          port: 50002,
        });
        m.set("pair-1", {
          id: "pair-1",
          type: "candidate-pair",
          state: "succeeded",
          nominated: true,
          selected: true,
          localCandidateId: "loc-1",
          remoteCandidateId: "rem-1",
          currentRoundTripTime: 0.032,
          bytesSent: udpStats.bytesSent,
          bytesReceived: udpStats.bytesRecv,
          requestsSent: reqSent,
          responsesReceived: resRecv,
        });
        return m;
      }
      close(): void {
        try {
          this._pc.sctpTransport?.sctp?.timer3Cancel?.();
        } catch {
          // ignore
        }
        void this._pc.close().catch(() => {});
      }
    }

    // 15ms one-way (30ms RTT, 0% loss) browser WS shim to our real in-process Relay; rejects direct TCP WS
    // to mirror cross-ISP NAT / Tailscale-unavailable topology where client falls back to WebRTC P2P.
    class DelayedRelayBrowserWs {
      static readonly CONNECTING = 0;
      static readonly OPEN = 1;
      static readonly CLOSING = 2;
      static readonly CLOSED = 3;
      readonly CONNECTING = 0;
      readonly OPEN = 1;
      readonly CLOSING = 2;
      readonly CLOSED = 3;
      readyState = 0;
      binaryType = "arraybuffer";
      onopen: ((ev: Event) => void) | null = null;
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      onclose: ((ev: { code: number; reason: string }) => void) | null = null;
      onerror: ((ev: Event) => void) | null = null;
      private _ws: WsType | null = null;

      constructor(url: string) {
        if (!url.includes("/v1/ws")) {
          schedule(() => {
            this.readyState = 3;
            this.onerror?.(new Event("error"));
            this.onclose?.({ code: 1006, reason: "direct-tcp-unavailable" });
          }, 5);
          return;
        }
        const ws = new NodeWebSocket(url);
        this._ws = ws;
        ws.on("open", () => {
          this.readyState = 1;
          this.onopen?.(new Event("open"));
        });
        ws.on("message", (d) => {
          const text = d.toString("utf8");
          schedule(() => {
            if (this.readyState === 1) this.onmessage?.({ data: text });
          }, 15);
        });
        ws.on("close", (code, reason) => {
          this.readyState = 3;
          this.onclose?.({ code, reason: String(reason ?? "") });
        });
        ws.on("error", () => {
          this.onerror?.(new Event("error"));
        });
      }
      send(data: string): void {
        if (!this._ws || this.readyState !== 1) return;
        const ws = this._ws;
        schedule(() => {
          if (ws.readyState === NodeWebSocket.OPEN) ws.send(data);
        }, 15);
      }
      close(code?: number, reason?: string): void {
        this.readyState = 3;
        try {
          this._ws?.close(code, reason);
        } catch {
          // ignore
        }
      }
    }

    const relay = new Relay({ dbPath: ":memory:", adminToken: "perf-admin-token-01", log: () => {} });
    const port = await relay.listen(0, "127.0.0.1");
    const hostDev = relay.store.createDevice({ name: "PerfHost", kind: "host", platform: "darwin" });
    const viewerDev = relay.store.createDevice({ name: "PerfViewer", kind: "viewer", platform: "darwin" });
    const bulkPayload = "L".repeat(24 * 1024);

    let hostWs: WsType | null = null;
    let hostWebRtc: InstanceType<typeof WebRtcDirectServer> | null = null;
    const origWs = globalThis.WebSocket;
    const origRtc = (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection;
    const origFetch = globalThis.fetch;
    const prevSettings = settingsStore.get();

    try {
      const dispatchHostRpc = async (
        method: string,
        params: unknown,
        from: string,
      ): Promise<unknown> => {
        if (method === "terminal.input") return { ok: true };
        if (method === "files.read" || method === "herdr.doc.get" || method === "portal.list") {
          return { text: bulkPayload, items: [], version: 1 };
        }
        if (method === "direct.offer") {
          return {
            addrs: [],
            port: 0,
            ticket: "none",
            key: Buffer.alloc(32).toString("base64"),
            expiresAt: Date.now() + 60_000,
          };
        }
        if (method === "webrtc.offer") {
          return await hostWebRtc!.acceptOffer(from, params as any);
        }
        return { ok: true };
      };

      hostWebRtc = new WebRtcDirectServer({
        hostId: () => hostDev.device.id,
        iceServers: [],
        onFrame: (peer, f) => {
          if (f.type === "ping") {
            peer.send({ type: "pong", t: f.t });
            return;
          }
          if (f.type === "rpc" && typeof f.id === "string" && typeof f.method === "string") {
            void dispatchHostRpc(f.method, f.params, peer.deviceId).then(
              (result) => peer.send({ type: "rpc_result", id: f.id, result }),
              (err: Error) =>
                peer.send({ type: "rpc_result", id: f.id, error: { code: "internal", message: err.message } }),
            );
          }
        },
        onClose: () => {},
      });

      hostWs = new NodeWebSocket(`ws://127.0.0.1:${port}/v1/ws`, {
        headers: { Authorization: `Bearer ${hostDev.token}` },
      });
      await new Promise<void>((resolve, reject) => {
        hostWs!.once("open", () => resolve());
        hostWs!.once("error", reject);
      });
      hostWs.on("message", (raw) => {
        const f = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
        if (f.type === "rpc" && typeof f.id === "string" && typeof f.method === "string") {
          void dispatchHostRpc(f.method, f.params, String(f.from ?? viewerDev.device.id)).then(
            (result) => {
              if (hostWs?.readyState === NodeWebSocket.OPEN) {
                hostWs.send(JSON.stringify({ type: "rpc_result", id: f.id, result }));
              }
            },
            (err: Error) => {
              if (hostWs?.readyState === NodeWebSocket.OPEN) {
                hostWs.send(
                  JSON.stringify({
                    type: "rpc_result",
                    id: f.id,
                    error: { code: "internal", message: err.message },
                  }),
                );
              }
            },
          );
        }
      });

      // Publish host online via empty snapshot so SocketClient dials WebRTC P2P automatically.
      hostWs.send(JSON.stringify({ type: "snapshot", agents: [] }));

      (globalThis as unknown as { WebSocket: unknown }).WebSocket = DelayedRelayBrowserWs;
      (globalThis as unknown as { RTCPeerConnection: unknown }).RTCPeerConnection = DomRtcPeerConnectionAdapter;
      globalThis.fetch = (async () =>
        new Response("{}", { status: 404, headers: { "content-type": "application/json" } })) as typeof fetch;
      settingsStore.set({ server: `http://127.0.0.1:${port}`, notifications: false });

      startRelayLink(`http://127.0.0.1:${port}`, viewerDev.token);

      const dialT0 = performance.now();
      while (!isDirectConnected(hostDev.device.id) && performance.now() - dialT0 < 5_000) {
        await sleep(25);
      }
      assert.equal(isDirectConnected(hostDev.device.id), true, "expected WebRTC P2P DirectLink to open on loopback");

      // Wait for DirectLink's initial 60ms handshake ping to settle cleanly on the healthy link (matching
      // production where initial iceRtt/appRtt ~ 30-34ms before cross-ISP UDP loss & bulk traffic begin).
      await sleep(140);

      // Engage deterministic 15% UDP loss + 15ms one-way (30ms RTT) on both real werift SCTP peers.
      for (const cpc of clientWeriftPcs) wrapSctpTransport(cpc.sctpTransport?.sctp, 0.15, 15);
      const hostPeers = (hostWebRtc as unknown as { peers: Map<string, { pc: any }> }).peers;
      for (const p of hostPeers.values()) wrapSctpTransport(p.pc?.sctpTransport?.sctp, 0.15, 15);

      // Run concurrent bulk traffic (24KB files.read, herdr.doc.get, portal.list with realistic 15s timeout)
      // for a 3.1s quality-gate observation window BEFORE user typing begins. A healthy <= 3s quality gate
      // observes the 15% UDP loss in pc.getStats() and/or slow bulk RPCs and routes interactive traffic
      // to the healthy 30ms Relay before keystroke #0, so even the user's FIRST keystroke avoids SCTP stalls.
      let stopBulk = false;
      const bulkMethods = ["files.read", "herdr.doc.get", "portal.list"] as const;
      const bulkRtts: number[] = [];
      const bulkLoop = (async () => {
        let n = 0;
        while (!stopBulk) {
          const method = bulkMethods[n++ % bulkMethods.length]!;
          const b0 = performance.now();
          void rpcCall(hostDev.device.id, method, { agent: "a1", path: "log.txt" }, 15_000)
            .then(() => {
              bulkRtts.push(performance.now() - b0);
            })
            .catch(() => {});
          await sleep(140);
        }
      })();

      // 3.1s observation window of background traffic + active 15% UDP loss (no sacrificed keystroke!)
      await sleep(3_100);

      // Measure ALL 10 interactive terminal.input probes (including the user's very first keystroke).
      const measuredRtts: number[] = [];
      let failedInputs = 0;
      for (let i = 0; i < 10; i++) {
        const t0 = performance.now();
        await rpcCall(hostDev.device.id, "terminal.input", { agent: "a1", data: `k${i}` }, 6_000).catch(() => {
          failedInputs += 1;
        });
        measuredRtts.push(performance.now() - t0);
        await sleep(40);
      }

      stopBulk = true;
      await bulkLoop;

      const p50 = percentile(measuredRtts, 0.5);
      const p95 = percentile(measuredRtts, 0.95);
      const maxMs = percentile(measuredRtts, 1);

      emitPerfReport(t, {
        id: "PERF-01A",
        title: "Lossy WebRTC P2P (15% UDP loss, 30ms RTT) vs 30ms Relay failover",
        metrics: [
          { metric: "terminal.input p50", measured: p50, unit: "ms", budget: "<= 120ms", pass: p50 <= 120 },
          { metric: "terminal.input p95", measured: p95, unit: "ms", budget: "<= 200ms", pass: p95 <= 200 },
          { metric: "terminal.input max", measured: maxMs, unit: "ms", budget: "<= 450ms", pass: maxMs <= 450 },
        ],
        extra: {
          steadyRttsMs: measuredRtts.map(round2),
          failedInputs,
          bulkCompletedCount: bulkRtts.length,
          bulkP95Ms: percentile(bulkRtts, 0.95),
          directStillOpen: isDirectConnected(hostDev.device.id),
          udpSent: udpStats.sent,
          udpDropped: udpStats.dropped,
        },
      });

      assert.equal(
        failedInputs,
        0,
        `PERF-01A: ${failedInputs}/10 interactive terminal.input RPCs failed/timed out instead of succeeding over healthy 30ms Relay`,
      );
      assert.ok(
        p95 <= 200,
        `PERF-01A: interactive terminal.input p95=${p95}ms exceeds 200ms budget under 15% WebRTC UDP loss with healthy 30ms Relay (rtts=${JSON.stringify(measuredRtts.map(Math.round))})`,
      );
      assert.ok(
        maxMs <= 450,
        `PERF-01A: interactive terminal.input max=${maxMs}ms exceeds 450ms budget (HoL / SCTP RTO stall not avoided)`,
      );
    } finally {
      stopRelayLink();
      for (const cpc of clientWeriftPcs) {
        try {
          cpc.sctpTransport?.sctp?.timer3Cancel?.();
        } catch {
          // ignore
        }
        await cpc.close().catch(() => {});
      }
      if (hostWebRtc) {
        const hostPeers = (hostWebRtc as unknown as { peers: Map<string, { pc: any }> }).peers;
        for (const p of hostPeers.values()) {
          try {
            p.pc?.sctpTransport?.sctp?.timer3Cancel?.();
          } catch {
            // ignore
          }
        }
        hostWebRtc.stop();
      }
      hostWs?.close();
      await relay.close();
      for (const h of activeTimers) clearTimeout(h);
      settingsStore.set(prevSettings);
      globalThis.WebSocket = origWs;
      if (origRtc === undefined) delete (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection;
      else (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection = origRtc;
      globalThis.fetch = origFetch;
    }
  });

  test("PERF-01B: hostd werift SCTP patch (patchWeriftSctpInternals) must recover cleanly under 5% UDP loss without 1,000ms+ RTO freeze", async (t) => {
    const rng = createMulberry32(900101);
    const activeTimers = new Set<ReturnType<typeof setTimeout>>();
    const schedule = (fn: () => void, ms: number) => {
      const handle = setTimeout(() => {
        activeTimers.delete(handle);
        fn();
      }, ms);
      handle.unref?.();
      activeTimers.add(handle);
      return handle;
    };

    const clientPc = new WeriftPeerConnection({ iceServers: [], iceUseIpv4: true, iceUseIpv6: false });
    const hostPc = new WeriftPeerConnection({ iceServers: [], iceUseIpv4: true, iceUseIpv6: false });

    try {
      const clientDc = clientPc.createDataChannel("hp-rpc", { ordered: true });
      let hostDc: any = null;
      const hostOpen = new Promise<void>((resolve) => {
        hostPc.onDataChannel.subscribe((dc: any) => {
          hostDc = dc;
          patchWeriftSctpInternals(hostPc.sctpTransport?.sctp);
          if (dc.readyState === "open") resolve();
          else dc.stateChanged.subscribe((st: string) => st === "open" && resolve());
        });
      });
      const clientOpen = new Promise<void>((resolve) => {
        if (clientDc.readyState === "open") resolve();
        else clientDc.stateChanged.subscribe((st: string) => st === "open" && resolve());
      });

      const offer = await clientPc.createOffer();
      await clientPc.setLocalDescription(offer);
      await hostPc.setRemoteDescription(clientPc.localDescription);
      const ans = await hostPc.createAnswer();
      await hostPc.setLocalDescription(ans);
      await clientPc.setRemoteDescription(hostPc.localDescription);
      await Promise.all([clientOpen, hostOpen]);

      const hostSctp = hostPc.sctpTransport?.sctp;
      const initialRtoMs = Math.round(Number(hostSctp?.rto ?? 3) * 1000);

      // Inject deterministic 5% UDP loss + 10ms one-way delay on host->client (`hostSctp`, where
      // `patchWeriftSctpInternals` runs) and clean 10ms one-way delay (0% loss) on client->host
      // so the benchmark isolates hostd's werift SCTP loss-recovery behavior without blaming unpatched test peer.
      const wrapTransport = (sctp: any, lossRate: number) => {
        const origSend = sctp.transport.send.bind(sctp.transport);
        sctp.transport.send = (buf: Buffer) => {
          if (lossRate > 0 && rng() < lossRate) return Promise.resolve();
          const copy = Buffer.from(buf);
          return new Promise<void>((resolve) => {
            schedule(() => {
              Promise.resolve(origSend(copy)).then(
                () => resolve(),
                () => resolve(),
              );
            }, 10);
          });
        };
      };
      wrapTransport(clientPc.sctpTransport.sctp, 0);
      wrapTransport(hostSctp, 0.05);

      const pending = new Map<string, (ts: number) => void>();
      const bulkChunk = "B".repeat(16 * 1024);
      hostDc.onMessage.subscribe((raw: string | Buffer) => {
        const msg = JSON.parse(typeof raw === "string" ? raw : raw.toString("utf8")) as {
          type?: string;
          id?: string;
        };
        if (msg.type === "rpc" && msg.id) {
          hostDc.send(JSON.stringify({ type: "rpc_result", id: msg.id, result: { ok: true } }));
          hostDc.send(JSON.stringify({ type: "stream_event", data: bulkChunk }));
        }
      });
      clientDc.onMessage.subscribe((raw: string | Buffer) => {
        const msg = JSON.parse(typeof raw === "string" ? raw : raw.toString("utf8")) as {
          type?: string;
          id?: string;
        };
        if (msg.type === "rpc_result" && msg.id && pending.has(msg.id)) {
          const resolve = pending.get(msg.id)!;
          pending.delete(msg.id);
          resolve(performance.now());
        }
      });

      const rtts: number[] = [];
      for (let i = 0; i < 10; i++) {
        const id = `sctp-${i}`;
        const t0 = performance.now();
        const done = new Promise<number>((resolve) => {
          const guard = schedule(() => {
            pending.delete(id);
            resolve(t0 + 4_500);
          }, 4_500);
          pending.set(id, (ts) => {
            clearTimeout(guard);
            activeTimers.delete(guard);
            resolve(ts);
          });
        });
        clientDc.send(JSON.stringify({ type: "rpc", id, method: "terminal.input", params: { data: "x" } }));
        rtts.push((await done) - t0);
      }

      const p50 = percentile(rtts, 0.5);
      const p95 = percentile(rtts, 0.95);
      const maxMs = percentile(rtts, 1);

      emitPerfReport(t, {
        id: "PERF-01B",
        title: "Hostd werift SCTP recovery under 5% UDP loss + 16KB bulk bursts",
        metrics: [
          { metric: "SCTP initial RTO", measured: initialRtoMs, unit: "ms", budget: "<= 500ms", pass: initialRtoMs <= 500 },
          { metric: "5%-loss RPC p95", measured: p95, unit: "ms", budget: "<= 400ms", pass: p95 <= 400 },
          { metric: "5%-loss RPC max", measured: maxMs, unit: "ms", budget: "<= 800ms", pass: maxMs <= 800 },
        ],
        extra: { p50Ms: p50, rttsMs: rtts.map(round2) },
      });

      assert.ok(
        initialRtoMs <= 500,
        `PERF-01B: hostd werift SCTP initial RTO=${initialRtoMs}ms exceeds 500ms budget (unpatched 3,000ms RTO_INITIAL)`,
      );
      assert.ok(
        p95 <= 400,
        `PERF-01B: 5%-loss SCTP interactive RPC p95=${p95}ms exceeds 400ms budget (rtts=${JSON.stringify(rtts.map(Math.round))})`,
      );
      assert.ok(
        maxMs <= 800,
        `PERF-01B: 5%-loss SCTP interactive RPC max=${maxMs}ms exceeds 800ms budget (1,000ms+ RTO_MIN / cwnd=1200 collapse)`,
      );
    } finally {
      try {
        clientPc.sctpTransport?.sctp?.timer3Cancel?.();
        hostPc.sctpTransport?.sctp?.timer3Cancel?.();
      } catch {
        // ignore
      }
      await clientPc.close().catch(() => {});
      await hostPc.close().catch(() => {});
      for (const h of activeTimers) clearTimeout(h);
    }
  });

  test("PERF-02: TerminalSurface sendInput must coalesce/pipeline 20 rapid keystrokes (1 char / 10ms over 40ms RTT) within 280ms", async (t) => {
    const origWs = globalThis.WebSocket;
    const origFetch = globalThis.fetch;
    const prevSettings = settingsStore.get();
    const rpcCalls: Array<{ id: string; data: string }> = [];
    const activeTimers = new Set<ReturnType<typeof setTimeout>>();

    let resolveOpened!: () => void;
    const opened = new Promise<void>((resolve) => {
      resolveOpened = resolve;
    });

    class Mock40msRelayWs {
      static readonly CONNECTING = 0;
      static readonly OPEN = 1;
      static readonly CLOSING = 2;
      static readonly CLOSED = 3;
      readonly CONNECTING = 0;
      readonly OPEN = 1;
      readonly CLOSING = 2;
      readonly CLOSED = 3;
      readyState = 0;
      onopen: ((ev: Event) => void) | null = null;
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      onclose: ((ev: { code: number; reason: string }) => void) | null = null;
      onerror: ((ev: Event) => void) | null = null;

      constructor(url: string) {
        if (url.includes("/v1/ws")) {
          queueMicrotask(() => {
            this.readyState = 1;
            this.onopen?.(new Event("open"));
            this.onmessage?.({
              data: JSON.stringify({ type: "welcome", deviceId: "viewer-perf", serverVersion: "0.2.76" }),
            });
            resolveOpened();
          });
        }
      }
      send(raw: string): void {
        const f = JSON.parse(raw) as { type?: string; id?: string; method?: string; params?: { data?: string } };
        if (f.type === "rpc" && f.id) {
          const delayMs = f.method === "terminal.input" ? 40 : 5;
          if (f.method === "terminal.input") {
            rpcCalls.push({ id: f.id, data: String(f.params?.data ?? "") });
          }
          const h = setTimeout(() => {
            activeTimers.delete(h);
            if (this.readyState === 1) {
              this.onmessage?.({ data: JSON.stringify({ type: "rpc_result", id: f.id, result: { ok: true } }) });
            }
          }, delayMs);
          activeTimers.add(h);
        }
      }
      close(): void {
        this.readyState = 3;
      }
    }

    try {
      (globalThis as unknown as { WebSocket: unknown }).WebSocket = Mock40msRelayWs;
      globalThis.fetch = (async () =>
        new Response("{}", { status: 404, headers: { "content-type": "application/json" } })) as typeof fetch;
      settingsStore.set({ server: "http://127.0.0.1:7310", notifications: false });

      startRelayLink("http://127.0.0.1:7310", "tok-perf-02");
      await opened;

      miniReact.reset();
      miniReact.beginRender();
      const surface = (TerminalSurface as unknown as (props: Record<string, unknown>) => {
        sendInput: (data: string) => Promise<void>;
      })({
        agent: {
          key: "host-1/herdr:t1",
          deviceId: "host-1",
          source: "herdr",
          localId: "t1",
          name: "t1",
          harness: "claude-code",
          status: "idle",
          isShell: false,
          cwd: "/tmp",
          updatedAt: 1,
        },
        active: true,
        focused: true,
      });

      const burst = "abcdefghijklmnopqrst"; // 20 rapid keystrokes @ 1 char / 10ms (190ms typing window)
      const t0 = performance.now();
      const inflight: Array<Promise<void>> = [];
      for (let i = 0; i < burst.length; i++) {
        inflight.push(surface.sendInput(burst[i]!));
        if (i + 1 < burst.length) await sleep(10);
      }
      await Promise.all(inflight);
      const totalFlushMs = round2(performance.now() - t0);
      const rpcCount = rpcCalls.length;
      const reconstructed = rpcCalls.map((c) => c.data).join("");

      emitPerfReport(t, {
        id: "PERF-02",
        title: "TerminalSurface rapid 20-keystroke burst (1 char/10ms over 40ms RTT)",
        metrics: [
          { metric: "total flush latency", measured: totalFlushMs, unit: "ms", budget: "<= 280ms", pass: totalFlushMs <= 280 },
          { metric: "terminal.input RPCs", measured: rpcCount, unit: "rpcs", budget: "<= 8 rpcs", pass: rpcCount <= 8 },
        ],
        extra: { exactOrderPreserved: reconstructed === burst, reconstructedLen: reconstructed.length },
      });

      assert.equal(reconstructed, burst, "exact keystroke byte order must be preserved");
      assert.ok(
        totalFlushMs <= 280,
        `PERF-02: 20-keystroke burst took ${totalFlushMs}ms (budget <= 280ms; stop-and-wait serialized ${rpcCount} RTTs)`,
      );
      assert.ok(
        rpcCount <= 8,
        `PERF-02: 20-keystroke burst sent ${rpcCount} uncoalesced terminal.input RPCs (budget <= 8; zero-delay coalescing optimum is ~6)`,
      );
    } finally {
      miniReact.reset();
      stopRelayLink();
      for (const h of activeTimers) clearTimeout(h);
      settingsStore.set(prevSettings);
      globalThis.WebSocket = origWs;
      globalThis.fetch = origFetch;
    }
  });

  test("PERF-03: hostd event loop, concurrent terminal.input, and HcAdapter.docGet must stay within latency budgets under load", {
    skip: process.platform === "win32" && "Unix ps/shebang harness",
  }, async (t) => {
    const dir = makeTempDir("hp-perf03-");

    // 1. Spawn an 8-deep nested child chain in its own process group (killed cleanly in finally)
    //    to exercise PortalManager's full 8-hop synchronous parent-PID walk (`execFileSync("ps", ...)`).
    const chainScript = `
      const depth = Number(process.argv[1] || "0");
      setTimeout(() => process.exit(0), 10000).unref();
      if (depth <= 0) {
        process.stdout.write(String(process.pid) + "\\n");
        setInterval(() => {}, 1000);
      } else {
        const { spawn } = require("node:child_process");
        const c = spawn(process.execPath, ["-e", process.argv[2], String(depth - 1), process.argv[2]], { stdio: ["ignore", "pipe", "ignore"] });
        c.stdout.on("data", (d) => process.stdout.write(d));
      }
    `;
    const rootChild = spawn(process.execPath, ["-e", chainScript, "8", chainScript], {
      stdio: ["ignore", "pipe", "ignore"],
      detached: true,
    });
    rootChild.unref();
    const leafPid = await new Promise<number>((resolve, reject) => {
      const guard = setTimeout(() => reject(new Error("timed out spawning process chain")), 5_000);
      rootChild.stdout!.once("data", (d) => {
        clearTimeout(guard);
        resolve(Number(d.toString("utf8").trim()));
      });
    });

    // 2. Fake `hc` supporting oneShot JSON-RPC, persistent line-mode JSON-RPC, AND framed `hc connect`.
    const fakeHc = join(dir, "hc");
    writeFileSync(
      fakeHc,
      `#!/usr/bin/env node
const H = 9;
const frame = (ch, kind, p) => {
  const h = Buffer.alloc(H);
  h.writeUInt32LE(ch, 0);
  h[4] = kind;
  h.writeUInt32LE(p.length, 5);
  return Buffer.concat([h, p]);
};
let buf = Buffer.alloc(0), framed = false;
process.stdin.on("data", (d) => {
  buf = Buffer.concat([buf, d]);
  while (!framed) {
    const nl = buf.indexOf(10);
    if (nl < 0) return;
    const line = buf.subarray(0, nl).toString("utf8").trim();
    buf = buf.subarray(nl + 1);
    if (!line) continue;
    const m = JSON.parse(line);
    if (m.method === "hello") {
      const wantsFramed = Boolean(m.params && m.params.framed);
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { features: ["framed"] } }) + "\\n");
      if (wantsFramed) {
        framed = true;
        break;
      }
    } else if (m.method === "doc.get") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { value: { tabs: [] }, version: 1 } }) + "\\n");
    } else if (m.method === "terminal.list") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { terminals: [] } }) + "\\n");
    } else if (m.id !== undefined) {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: {} }) + "\\n");
    }
  }
  while (framed && buf.length >= H) {
    const ch = buf.readUInt32LE(0), kind = buf[4], len = buf.readUInt32LE(5);
    if (buf.length < H + len) return;
    const p = buf.subarray(H, H + len);
    buf = buf.subarray(H + len);
    if (ch === 0) {
      const m = JSON.parse(p.toString("utf8"));
      if (m.method === "terminal.attach") {
        process.stdout.write(frame(0, 0, Buffer.from(JSON.stringify({
          jsonrpc: "2.0",
          id: m.id,
          result: { channel: 7, automatic_input: true, terminal: { cols: 120, rows: 40 } },
        }))));
        const chunk = Buffer.from("\\x1b[32m" + "pty-stream-line-0123456789abcdef\\n".repeat(1600));
        for (let i = 0; i < 20; i++) {
          setTimeout(() => { process.stdout.write(frame(7, 0, chunk)); }, i * 10);
        }
      } else if (m.method === "doc.get") {
        process.stdout.write(frame(0, 0, Buffer.from(JSON.stringify({
          jsonrpc: "2.0",
          id: m.id,
          result: { value: { tabs: [] }, version: 1 },
        }))));
      } else if (m.id !== undefined) {
        process.stdout.write(frame(0, 0, Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: {} }))));
      }
    }
  }
});
`,
    );
    chmodSync(fakeHc, 0o755);

    // 3. Large 24MB sibling transcript_full.jsonl to exercise `hydrateAntigravityEvents` sync read path.
    const srcPath = join(dir, "transcript.jsonl");
    const fullPath = join(dir, "transcript_full.jsonl");
    writeFileSync(srcPath, '{"step_index":1}\n');
    const transcriptLines: string[] = [];
    for (let i = 1; i <= 6_000; i++) {
      transcriptLines.push(JSON.stringify({ step_index: i, content: `HEAD-${"A".repeat(4000)}-TAIL` }));
    }
    writeFileSync(fullPath, `${transcriptLines.join("\n")}\n`);

    const hc = new HcAdapter(fakeHc);
    const screens = new HcScreens(fakeHc);
    const pm = new PortalManager({
      deviceId: "host-perf",
      getAgents: () => [
        {
          key: "host-perf/herdr:t1",
          deviceId: "host-perf",
          source: "herdr",
          localId: "t1",
          name: "t1",
          harness: "claude-code",
          status: "idle",
          isShell: false,
          cwd: dir,
          updatedAt: 1,
        },
      ],
      getTerminals: () => new Map([["t1", { address: "t1", pid: 999999, foreground: { pid: 999998 } } as any]]),
      hasRemoteViewers: () => true,
      getDirectInfo: () => ({ port: 0, addrs: ["127.0.0.1"] }),
      onChange: () => {},
    });

    try {
      await pm.capabilities();
      await screens.input("t1", "w", 120, 40); // warm persistent framed attach
      await hc.docGet("herdr-app"); // warm call (persistent channel setup if optimized)

      let rawPtyBytes = 0;
      const stopRaw = await screens.watchRaw("t1", { cols: 120, rows: 40 }, (b) => {
        rawPtyBytes += b.length;
      });

      const elHist = monitorEventLoopDelay({ resolution: 10 });
      elHist.enable();

      // Measure real interactive terminal.input scheduling + handler latency via 10ms periodic probes
      // (capturing event-loop stalls that delay incoming terminal.input callbacks!).
      const inputLatencies: number[] = [];
      let probing = true;
      const probeLoop = (async () => {
        while (probing) {
          const scheduledAt = performance.now();
          await new Promise<void>((resolve) => {
            setTimeout(async () => {
              await screens.input("t1", "k", 120, 40);
              const totalMs = performance.now() - scheduledAt;
              inputLatencies.push(Math.max(0, totalMs - 10));
              resolve();
            }, 10);
          });
        }
      })();

      const docLatencies: number[] = [];
      await Promise.all([
        (async () => {
          for (let i = 0; i < 5; i++) {
            await pm.handleHookOpen({
              ppid: leafPid,
              tool: "herdr-pocket-open",
              target: "https://pocket.example.com",
            });
            await sleep(12);
          }
        })(),
        (async () => {
          await sleep(20);
          await hydrateAntigravityEvents(
            "antigravity:perf-sess",
            [
              {
                id: "s5999:a",
                kind: "assistant",
                ts: 1,
                text: "HEAD-AAAA\n<truncated 3992 bytes>\nAAAA-TAIL",
              },
            ],
            srcPath,
            dir,
          );
        })(),
        (async () => {
          for (let i = 0; i < 10; i++) {
            const t0 = performance.now();
            const doc = await hc.docGet("herdr-app");
            assert.ok(doc, "docGet must return a document");
            docLatencies.push(performance.now() - t0);
          }
        })(),
      ]);

      probing = false;
      await probeLoop;
      elHist.disable();
      stopRaw();

      const elP99 = round2(elHist.percentile(99) / 1e6);
      const elMax = round2(elHist.max / 1e6);
      const inputP99 = percentile(inputLatencies, 0.99);
      const docP95 = percentile(docLatencies, 0.95);

      emitPerfReport(t, {
        id: "PERF-03",
        title: "Hostd event-loop lag, terminal.input jitter & HcAdapter.docGet under concurrent load",
        metrics: [
          { metric: "event-loop p99", measured: elP99, unit: "ms", budget: "<= 25ms", pass: elP99 <= 25 },
          { metric: "event-loop max", measured: elMax, unit: "ms", budget: "<= 80ms", pass: elMax <= 80 },
          { metric: "terminal.input p99", measured: inputP99, unit: "ms", budget: "<= 10ms", pass: inputP99 <= 10 },
          { metric: "HcAdapter.docGet p95", measured: docP95, unit: "ms", budget: "<= 15ms", pass: docP95 <= 15 },
        ],
        extra: {
          rawPtyBytes,
          inputProbeCount: inputLatencies.length,
          docP50Ms: percentile(docLatencies, 0.5),
        },
      });

      assert.ok(elP99 <= 25, `PERF-03: hostd event-loop p99=${elP99}ms exceeds 25ms budget (sync ps/uniflo blockers)`);
      assert.ok(elMax <= 80, `PERF-03: hostd event-loop max=${elMax}ms exceeds 80ms budget`);
      assert.ok(
        inputP99 <= 10,
        `PERF-03: concurrent terminal.input scheduling+handler p99=${inputP99}ms exceeds 10ms budget`,
      );
      assert.ok(
        docP95 <= 15,
        `PERF-03: HcAdapter.docGet p95=${docP95}ms exceeds 15ms budget (spawns fresh hc connect subprocess per call)`,
      );
    } finally {
      pm.stop();
      screens.stop();
      hc.stop();
      rootChild.stdout?.destroy();
      try {
        if (rootChild.pid) process.kill(-rootChild.pid, "SIGKILL");
      } catch {
        try {
          rootChild.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
    }
  });

  test("PERF-04: Relay forwarding overhead and on-disk Store.putEvents(200) ingestion latency must stay within budgets", async (t) => {
    const dir = makeTempDir("hp-perf04-");
    const dbPath = join(dir, "relay.db");
    const relay = new Relay({ dbPath, adminToken: "perf-admin-token-04", log: () => {} });
    const port = await relay.listen(0, "127.0.0.1");
    const baseUrl = `ws://127.0.0.1:${port}/v1/ws`;
    const hostDev = relay.store.createDevice({ name: "PerfHost4", kind: "host", platform: "darwin" });
    const viewerDev = relay.store.createDevice({ name: "PerfViewer4", kind: "viewer", platform: "darwin" });

    const hWs = new NodeWebSocket(baseUrl, { headers: { Authorization: `Bearer ${hostDev.token}` } });
    const vWs = new NodeWebSocket(baseUrl, { headers: { Authorization: `Bearer ${viewerDev.token}` } });

    try {
      await Promise.all([
        new Promise<void>((resolve, reject) => {
          hWs.once("open", () => resolve());
          hWs.once("error", reject);
        }),
        new Promise<void>((resolve, reject) => {
          vWs.once("open", () => resolve());
          vWs.once("error", reject);
        }),
      ]);

      // Host answers terminal.input immediately so measured time reflects pure Relay forwarding overhead.
      hWs.on("message", (raw) => {
        const f = JSON.parse(raw.toString("utf8")) as { type?: string; id?: string; method?: string };
        if (f.type === "rpc" && f.id) {
          hWs.send(JSON.stringify({ type: "rpc_result", id: f.id, result: { ok: true } }));
        } else if (f.type === "stream_subscribe" && f.id) {
          hWs.send(JSON.stringify({ type: "stream_open", id: f.id, result: { ok: true } }));
        }
      });

      const pendingRpc = new Map<string, (ts: number) => void>();
      let streamOpenResolve: (() => void) | null = null;
      const streamOpened = new Promise<void>((resolve) => {
        streamOpenResolve = resolve;
      });
      vWs.on("message", (raw) => {
        const f = JSON.parse(raw.toString("utf8")) as { type?: string; id?: string };
        if (f.type === "stream_open" && f.id === "sub-term-perf") {
          streamOpenResolve?.();
        } else if (f.type === "rpc_result" && f.id && pendingRpc.has(f.id)) {
          const done = pendingRpc.get(f.id)!;
          pendingRpc.delete(f.id);
          done(performance.now());
        }
      });

      vWs.send(
        JSON.stringify({
          type: "stream_subscribe",
          id: "sub-term-perf",
          to: hostDev.device.id,
          stream: "terminal",
          params: { target: "t1" },
        }),
      );
      await streamOpened;

      const putTimes: number[] = [];
      const fwdTimes: number[] = [];
      const payload16k = Buffer.alloc(16 * 1024, 0x41).toString("base64");
      const realisticData = JSON.stringify({
        method: "portal.list",
        ms: 3,
        host: hostDev.device.id,
        detail: "x".repeat(180),
      });

      const makeBatch = (batchIdx: number) =>
        Array.from({ length: 200 }, (_, i) => ({
          ts: 1_700_000_000_000 + batchIdx * 1000 + i,
          source: "host" as const,
          device: hostDev.device.id,
          kind: "rpc.read",
          level: "info" as const,
          msg: `rpc.read portal.list ${i}ms`,
          data: realisticData,
        }));

      // Interleave 10x Store.putEvents(200) on-disk batches with 100 interactive terminal.input RPCs
      // and 40x 16KB terminal_data frames through the live Relay!
      for (let batch = 0; batch < 10; batch++) {
        // Blast 4x 16KB terminal_data stream frames
        for (let s = 0; s < 4; s++) {
          hWs.send(
            JSON.stringify({
              type: "stream_event",
              id: "sub-term-perf",
              event: { kind: "terminal_data", data: payload16k, cols: 120, rows: 40 },
            }),
          );
        }

        // Fire 10 interactive terminal.input RPCs while ingesting a 200-row event batch mid-flight.
        const batchRows = makeBatch(batch);
        const batchTimer = setTimeout(() => {
          const p0 = performance.now();
          relay.store.putEvents(batchRows);
          putTimes.push(performance.now() - p0);
        }, 2);

        for (let k = 0; k < 10; k++) {
          const id = `fwd-${batch}-${k}`;
          const t0 = performance.now();
          const done = new Promise<number>((resolve) => {
            pendingRpc.set(id, resolve);
          });
          vWs.send(
            JSON.stringify({
              type: "rpc",
              id,
              to: hostDev.device.id,
              method: "terminal.input",
              params: { agent: "a1", data: "x" },
            }),
          );
          fwdTimes.push((await done) - t0);
          await sleep(1);
        }

        // Wait until the scheduled batch ingestion completes if still pending.
        clearTimeout(batchTimer);
        if (putTimes.length <= batch) {
          const p0 = performance.now();
          relay.store.putEvents(batchRows);
          putTimes.push(performance.now() - p0);
        }
      }

      // Inspect Store PRAGMA synchronous directly on a fresh on-disk Store as diagnostic metadata.
      const checkStore = new Store(dbPath);
      const syncMode = Number(
        (
          (checkStore as unknown as { db: { prepare: (s: string) => { get: () => { synchronous: number } } } }).db
            .prepare("PRAGMA synchronous")
            .get()
        ).synchronous,
      );
      checkStore.close();

      const putP50 = percentile(putTimes, 0.5);
      const putP95 = percentile(putTimes, 0.95);
      const fwdP50 = percentile(fwdTimes, 0.5);
      const fwdP95 = percentile(fwdTimes, 0.95);
      const fwdP99 = percentile(fwdTimes, 0.99);

      emitPerfReport(t, {
        id: "PERF-04",
        title: "Relay terminal.input forwarding + on-disk Store.putEvents(200) ingestion",
        metrics: [
          { metric: "Store.putEvents(200) p50", measured: putP50, unit: "ms", budget: "<= 5ms", pass: putP50 <= 5 },
          { metric: "Store.putEvents(200) p95", measured: putP95, unit: "ms", budget: "<= 15ms", pass: putP95 <= 15 },
          { metric: "relay fwd p95", measured: fwdP95, unit: "ms", budget: "<= 5ms", pass: fwdP95 <= 5 },
          { metric: "relay fwd p99", measured: fwdP99, unit: "ms", budget: "<= 15ms", pass: fwdP99 <= 15 },
        ],
        extra: {
          sqliteSynchronous: syncMode,
          fwdP50Ms: fwdP50,
          putBatchesMs: putTimes.map(round2),
        },
      });

      assert.ok(
        putP50 <= 5,
        `PERF-04: Store.putEvents(200) p50=${putP50}ms exceeds 5ms budget (unbatched inserts, synchronous=${syncMode})`,
      );
      assert.ok(
        putP95 <= 15,
        `PERF-04: Store.putEvents(200) p95=${putP95}ms exceeds 15ms budget (unbatched inserts, synchronous=${syncMode})`,
      );
      assert.ok(
        fwdP95 <= 5,
        `PERF-04: Relay terminal.input forwarding p95=${fwdP95}ms exceeds 5ms budget under concurrent putEvents + 16KB terminal_data`,
      );
      assert.ok(
        fwdP99 <= 15,
        `PERF-04: Relay terminal.input forwarding p99=${fwdP99}ms exceeds 15ms budget under concurrent putEvents + 16KB terminal_data`,
      );
    } finally {
      hWs.close();
      vWs.close();
      await relay.close();
    }
  });

  test("PERF-05: client polling storm guards — portal.list must stop polling on stream recovery and herdr.doc.get must not storm on unchanged host sets", async (t) => {
    const origWs = globalThis.WebSocket;
    const origFetch = globalThis.fetch;
    const origSetInterval = globalThis.setInterval;
    const origClearInterval = globalThis.clearInterval;
    const prevSettings = settingsStore.get();
    const prevLive = liveStore.get();

    const rpcLog: string[] = [];
    const trackedIntervals: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
    let resolveOpened!: () => void;
    const opened = new Promise<void>((resolve) => {
      resolveOpened = resolve;
    });

    class MockPollingRelayWs {
      static readonly CONNECTING = 0;
      static readonly OPEN = 1;
      static readonly CLOSING = 2;
      static readonly CLOSED = 3;
      readonly CONNECTING = 0;
      readonly OPEN = 1;
      readonly CLOSING = 2;
      readonly CLOSED = 3;
      readyState = 0;
      onopen: ((ev: Event) => void) | null = null;
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      onclose: ((ev: { code: number; reason: string }) => void) | null = null;
      onerror: ((ev: Event) => void) | null = null;

      constructor(url: string) {
        if (url.includes("/v1/ws")) {
          queueMicrotask(() => {
            this.readyState = 1;
            this.onopen?.(new Event("open"));
            this.onmessage?.({
              data: JSON.stringify({ type: "welcome", deviceId: "viewer-poll", serverVersion: "0.2.76" }),
            });
            resolveOpened();
          });
        }
      }
      send(raw: string): void {
        const f = JSON.parse(raw) as { type?: string; id?: string; method?: string; stream?: string };
        if (f.type === "rpc" && f.id && f.method) {
          rpcLog.push(f.method);
          queueMicrotask(() => {
            if (this.readyState !== 1) return;
            const result =
              f.method === "portal.list"
                ? { items: [] }
                : f.method === "herdr.doc.get"
                  ? { value: null, version: 1 }
                  : {};
            this.onmessage?.({ data: JSON.stringify({ type: "rpc_result", id: f.id, result }) });
          });
        } else if (f.type === "stream_subscribe" && f.id && f.stream === "portal") {
          // Emit 1 transient stream error, then recover cleanly to live!
          queueMicrotask(() => {
            if (this.readyState !== 1) return;
            this.onmessage?.({
              data: JSON.stringify({
                type: "stream_open",
                id: f.id,
                error: { code: "offline", message: "transient stream drop" },
              }),
            });
            setTimeout(() => {
              if (this.readyState !== 1) return;
              this.onmessage?.({
                data: JSON.stringify({ type: "stream_open", id: f.id, result: { items: [] } }),
              });
            }, 10);
          });
        }
      }
      close(): void {
        this.readyState = 3;
      }
    }

    try {
      (globalThis as unknown as { WebSocket: unknown }).WebSocket = MockPollingRelayWs;
      globalThis.fetch = (async () =>
        new Response("{}", { status: 404, headers: { "content-type": "application/json" } })) as typeof fetch;
      settingsStore.set({ server: "http://127.0.0.1:7310", notifications: false });
      resetPortalClientStateForTest();

      startRelayLink("http://127.0.0.1:7310", "tok-perf-05");
      await opened;

      // Capture portal fallback polling intervals (3s-30s) so we can advance 5 ticks deterministically in <20ms.
      (globalThis as unknown as { setInterval: unknown }).setInterval = (fn: () => void, ms: number, ...args: unknown[]) => {
        if (ms >= 3_000 && ms <= 30_000) {
          const handle = { fn, ms, cleared: false };
          trackedIntervals.push(handle);
          return handle;
        }
        return origSetInterval(fn, ms, ...(args as []));
      };
      (globalThis as unknown as { clearInterval: unknown }).clearInterval = (handle: unknown) => {
        if (handle && typeof handle === "object" && "cleared" in handle) {
          (handle as { cleared: boolean }).cleared = true;
          return;
        }
        origClearInterval(handle as ReturnType<typeof setInterval>);
      };

      // Part A: `portal.list` recovery poll after stream returns to live
      const releasePortal = subscribeAgentPortalUpdates("host-1", "host-1/herdr:t1");
      await sleep(30); // allow error -> live recovery
      const portalPollsBefore = rpcLog.filter((m) => m === "portal.list").length;
      for (let tick = 0; tick < 5; tick++) {
        for (const h of trackedIntervals) {
          if (!h.cleared) h.fn();
        }
        await sleep(5);
      }
      const portalPostRecoveryPolls = rpcLog.filter((m) => m === "portal.list").length - portalPollsBefore;
      releasePortal();
      resetPortalClientStateForTest();

      // Restore native timers before Part B
      globalThis.setInterval = origSetInterval;
      globalThis.clearInterval = origClearInterval;

      // Part B: `herdr.doc.get` calls across 10 unchanged-host-set `liveStore.devices` updates
      liveStore.set({
        ...liveStore.get(),
        link: "online",
        devices: {
          "host-1": {
            id: "host-1",
            name: "Host 1",
            kind: "host",
            platform: "darwin",
            online: true,
            lastSeenAt: 1_000,
          },
        },
      });
      miniReact.reset();
      const renderDocSync = () => {
        miniReact.beginRender();
        useHerdrDocSync();
        miniReact.commitEffects();
      };

      const docBeforeMount = rpcLog.filter((m) => m === "herdr.doc.get").length;
      renderDocSync();
      await sleep(15);
      const docAfterMount = rpcLog.filter((m) => m === "herdr.doc.get").length;
      const initialDocCalls = docAfterMount - docBeforeMount;

      for (let i = 1; i <= 10; i++) {
        liveStore.set((prev) => ({
          ...prev,
          devices: {
            ...prev.devices,
            "host-1": { ...prev.devices["host-1"]!, lastSeenAt: 1_000 + i * 1_000 },
            "viewer-2": {
              id: "viewer-2",
              name: "Phone",
              kind: "viewer",
              online: i % 2 === 0,
              lastSeenAt: 1_000 + i * 1_000,
            },
          },
        }));
        renderDocSync();
        await sleep(5);
      }
      const docExtraCalls = rpcLog.filter((m) => m === "herdr.doc.get").length - docAfterMount;

      emitPerfReport(t, {
        id: "PERF-05",
        title: "Client polling storm guards (portal.list post-recovery & herdr.doc.get unchanged hosts)",
        metrics: [
          {
            metric: "portal.list post-recovery polls (25s)",
            measured: portalPostRecoveryPolls,
            unit: "rpcs",
            budget: "<= 1 rpcs",
            pass: portalPostRecoveryPolls <= 1,
          },
          {
            metric: "herdr.doc.get extra calls (10 updates)",
            measured: docExtraCalls,
            unit: "rpcs",
            budget: "<= 1 rpcs",
            pass: docExtraCalls <= 1,
          },
        ],
        extra: { initialDocCalls },
      });

      assert.ok(
        portalPostRecoveryPolls <= 1,
        `PERF-05A: portal.list fired ${portalPostRecoveryPolls} fallback polls over 25s AFTER portal stream recovered to live (budget <= 1; streamFailed never cleared)`,
      );
      assert.ok(
        initialDocCalls >= 1,
        `PERF-05B: initial online-host mount must fetch herdr.doc.get at least once (got ${initialDocCalls})`,
      );
      assert.ok(
        docExtraCalls <= 1,
        `PERF-05B: herdr.doc.get fired ${docExtraCalls} redundant calls across 10 unchanged-host-set device updates (budget <= 1; useHerdrDocSync depends on raw devices reference)`,
      );
    } finally {
      miniReact.reset();
      resetPortalClientStateForTest();
      globalThis.setInterval = origSetInterval;
      globalThis.clearInterval = origClearInterval;
      stopRelayLink();
      liveStore.set(prevLive);
      settingsStore.set(prevSettings);
      globalThis.WebSocket = origWs;
      globalThis.fetch = origFetch;
    }
  });
});
