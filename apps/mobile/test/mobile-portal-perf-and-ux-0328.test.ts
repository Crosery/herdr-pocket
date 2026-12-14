/**
 * Deterministic regression & adversarial stress tests for Mobile Remote Desktop
 * streaming performance, double-buffered rendering, native verified ChaCha20-Poly1305 AEAD,
 * SocketLink.rehome preset preservation, and Apple-grade UX overhaul (0328).
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test, { describe } from "node:test";
import { chacha20poly1305 } from "@noble/ciphers/chacha.js";

const nodeModule = "node:module";
const nodeTest = "node:test";
const nodeCrypto = "node:crypto";
const nodeUrl = "node:url";
const timersModule = "node:timers/promises";
const { createRequire, registerHooks } = await import(nodeModule);
const { createCipheriv, createDecipheriv } = (await import(nodeCrypto)) as {
  createCipheriv: (
    alg: string,
    key: Uint8Array,
    iv: Uint8Array,
    opts: { authTagLength: number },
  ) => { update: (d: Uint8Array) => Uint8Array; final: () => Uint8Array; getAuthTag: () => Uint8Array };
  createDecipheriv: (
    alg: string,
    key: Uint8Array,
    iv: Uint8Array,
    opts: { authTagLength: number },
  ) => { setAuthTag: (t: Uint8Array) => void; update: (d: Uint8Array) => Uint8Array; final: () => Uint8Array };
};
const { fileURLToPath } = (await import(nodeUrl)) as { fileURLToPath: (u: URL | string) => string };
const { setImmediate: flush } = await import(timersModule);
const { mock } = (await import(nodeTest)) as {
  mock: { timers: { enable: (o: { apis: string[]; now: number }) => void; tick: (ms: number) => void; reset: () => void } };
};

function toBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin);
}

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const c of chunks) total += c.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

const MOBILE_PKG_URL = new URL("../package.json", import.meta.url);
const PROTOCOL_URL = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;
const mobileRequire = createRequire(MOBILE_PKG_URL);
const ts = mobileRequire("typescript") as {
  ModuleKind: { ESNext: number };
  ScriptTarget: { ES2022: number };
  JsxEmit: { ReactJSX: number };
  transpileModule: (
    src: string,
    opts: { fileName: string; compilerOptions: { module: number; target: number; jsx: number } },
  ) => { outputText: string };
};

// ---------------------------------------------------------------------------
// Harness for Real `direct.ts`, `relay.ts`, and `MobilePortalModal.tsx`
// ---------------------------------------------------------------------------

type Packet = {
  type: string;
  method?: string;
  id?: string;
  to?: string;
  stream?: string;
  params?: Record<string, unknown>;
};

const appStateMock = {
  currentState: "active",
  addEventListener(_: string, _cb: (s: string) => void) {
    return { remove() {} };
  },
};

const rtcListeners = new Set<(event: { id: string; kind: string; data: string }) => void>();
interface FakeRtcPeer {
  id: string;
  writes: Packet[];
  closed: boolean;
  receive: (frame: unknown) => void;
  close: () => void;
}
const rtcPeers: FakeRtcPeer[] = [];
const rtcById = new Map<string, FakeRtcPeer>();

function emitRtc(id: string, kind: string, data = "") {
  for (const fn of rtcListeners) fn({ id, kind, data });
}

const nativeRtcFixture = {
  addListener(name: string, fn: (event: { id: string; kind: string; data: string }) => void) {
    assert.equal(name, "onRtc");
    rtcListeners.add(fn);
    return { remove: () => rtcListeners.delete(fn) };
  },
  rtcOpen(id: string) {
    const peer: FakeRtcPeer = {
      id,
      writes: [],
      closed: false,
      receive: (frame) => emitRtc(id, "text", JSON.stringify(frame)),
      close: () => {
        if (peer.closed) return;
        peer.closed = true;
        emitRtc(id, "closed");
      },
    };
    rtcPeers.push(peer);
    rtcById.set(id, peer);
    emitRtc(id, "complete");
    emitRtc(id, "local", "v=0\r\n");
  },
  rtcAnswer(id: string, sdp: string) {
    rtcById.get(id)?.receive({ type: "welcome", device: sdp });
  },
  rtcSend(id: string, text: string) {
    const peer = rtcById.get(id);
    if (!peer) return;
    const packet = JSON.parse(text) as Packet;
    peer.writes.push(packet);
    emitRtc(id, "sent", String(new TextEncoder().encode(text).byteLength));
    if (packet.type === "rpc") {
      peer.receive({ type: "rpc_result", id: packet.id, result: { ok: true } });
    } else if (packet.type === "ping") {
      peer.receive({ type: "pong", t: (packet as { t?: number }).t });
    }
  },
  rtcClose(id: string) {
    const peer = rtcById.get(id);
    if (peer) peer.closed = true;
    rtcById.delete(id);
  },
};

const VIRTUAL_PREFIX = "virtual:portal-perf-0328/";
const VIRTUAL_MODULES = new Map<string, string>([
  [
    "react-native",
    `
export const AppState = globalThis.__hpPortalPerfAppState;
export const Animated = {
  Value: class { constructor(v) { this._v = v; } setValue(v) { this._v = v; } },
  View: () => null,
  timing: () => ({ start: (cb) => cb?.() }),
  parallel: () => ({ start: (cb) => cb?.() }),
  sequence: () => ({ start: (cb) => cb?.() }),
  delay: () => ({ start: (cb) => cb?.() }),
};
export const Easing = { out: (f) => f, quad: (t) => t, cubic: (t) => t };
export const Image = () => null;
export const Linking = { openURL: async () => true };
export const Modal = () => null;
export const PanResponder = { create: () => ({ panHandlers: {} }) };
export const Pressable = () => null;
export const ScrollView = () => null;
export const StyleSheet = { create: (s) => s, hairlineWidth: 1 };
export const TextInput = () => null;
export const View = () => null;
export const Dimensions = { get: () => ({ width: 390, height: 844, scale: 3, fontScale: 1 }) };
export const Platform = { OS: "android", select: (o) => o?.android ?? o?.default };
`,
  ],
  ["react-native-paper", `export const Text = () => null;`],
  ["react-native-safe-area-context", `export const useSafeAreaInsets = () => ({ top: 0, bottom: 0, left: 0, right: 0 });`],
  ["expo-clipboard", `export const getStringAsync = async () => ""; export const setStringAsync = async () => true;`],
  ["expo-haptics", `export const impactAsync = async () => {}; export const ImpactFeedbackStyle = { Light: 0 };`],
  ["@expo/vector-icons", `export const MaterialCommunityIcons = () => null;`],
  ["react-native-svg", `export default () => null; export const Path = () => null;`],
  ["../../modules/pocket-native", `export const PocketNative = globalThis.__hpPortalPerfNative;`],
  ["../theme/theme", `export const usePalette = () => ({});`],
  [
    "../theme/tokens",
    `export const fonts = { body: "sans", bodyBold: "sans", cute: "sans", mono: "mono" };
export const radius = { sm: 8, md: 12, card: 16, pill: 999 };
export const space = { xs: 4, sm: 8, md: 12, lg: 16, xxl: 24 };`,
  ],
  ["./pocket", `export const PocketButton = () => null; export const PocketSpinner = () => null;`],
  ["./ui", `export const Card = () => null; export const PageBackground = () => null;`],
  ["../lib/session", `export const friendlyError = (e) => String(e);`],
  [
    "./store",
    `let live;
const reset = () => { live = { devices: {}, agents: {}, direct: {}, rttMs: null, reset }; };
reset();
export const useLive = Object.assign((sel) => sel(live), {
  getState: () => live,
  setState: (p) => { live = { ...live, ...(typeof p === "function" ? p(live) : p) }; },
});
export const useSettings = Object.assign((sel) => sel({ portalDisplayMode: "expanded" }), {
  getState: () => ({ portalDisplayMode: "expanded" }),
  setState: () => {},
});
export const mergeMobileTutorialStatus = () => null;`,
  ],
  ["./mock", `export const isMockServer = () => false; export const mockLink = () => ({}); export const mockApi = {};`],
  ["./assistant", `export const loadAssistant = () => {}; export const onAssistantFrame = () => {};`],
  ["./assistantConfig", `export const onLinkBack = () => {};`],
  ["./assistantWorkspace", `export const invalidateAssistantWorkspace = () => {};`],
  ["./applog", `export const applog = () => {};`],
  ["./update", `export const currentVersion = () => "0.3.28"; export const notifyReleaseAvailable = () => {};`],
]);

Object.assign(globalThis, {
  __hpPortalPerfAppState: appStateMock,
  __hpPortalPerfNative: nativeRtcFixture,
});

const hooks = registerHooks({
  resolve(specifier: string, context: { parentURL?: string }, nextResolve: (s: string, c: object) => { url: string }) {
    if (specifier === "@herdr-pocket/protocol") return nextResolve(PROTOCOL_URL, context);
    if (specifier.startsWith(VIRTUAL_PREFIX)) return { url: specifier, shortCircuit: true };
    if (VIRTUAL_MODULES.has(specifier)) {
      return { url: `${VIRTUAL_PREFIX}${specifier}`, shortCircuit: true };
    }
    if (specifier === "../lib/store" && context.parentURL?.includes("/mobile/src/")) {
      return { url: `${VIRTUAL_PREFIX}./store`, shortCircuit: true };
    }
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !/\.[a-z0-9]+$/i.test(specifier) &&
      context.parentURL &&
      !context.parentURL.startsWith(VIRTUAL_PREFIX)
    ) {
      const base = new URL(specifier, context.parentURL);
      for (const suffix of [".ts", ".tsx", "/index.ts", "/index.tsx"]) {
        const candidate = new URL(base.href + suffix);
        if (existsSync(fileURLToPath(candidate))) {
          return nextResolve(candidate.href, context);
        }
      }
    }
    return nextResolve(specifier, context);
  },
  load(url: string, context: object, nextLoad: (u: string, c: object) => unknown) {
    if (url.startsWith(VIRTUAL_PREFIX)) {
      const key = url.slice(VIRTUAL_PREFIX.length);
      return { format: "module", shortCircuit: true, source: VIRTUAL_MODULES.get(key) ?? "export default {};" };
    }
    if (url.startsWith("file://") && url.endsWith(".tsx") && !url.includes("/node_modules/")) {
      const filePath = fileURLToPath(url);
      const sourceText = readFileSync(filePath, "utf8");
      const out = ts.transpileModule(sourceText, {
        fileName: filePath,
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
        },
      });
      return { format: "module", shortCircuit: true, source: out.outputText };
    }
    return nextLoad(url, context);
  },
});

const protocol = await import("@herdr-pocket/protocol");
const directMod = await import("../src/lib/direct.ts");
const relayMod = await import("../src/lib/relay.ts");
const portalMod = await import("../src/components/MobilePortalModal.tsx");
const storeMod = (await import(`${VIRTUAL_PREFIX}./store`)) as {
  useLive: { getState: () => { devices: Record<string, unknown>; agents: Record<string, unknown[]> } };
};
// Keep hooks registered for lazy dynamic `import("../../modules/pocket-native")` inside `mobileRtc.ts`.
void hooks;

function makeNodeNativeCryptoBridge(): {
  bridge: import("../src/lib/direct.ts").NativeDirectCryptoBridge;
  counts: { seal: number; open: number; base64: number };
} {
  const counts = { seal: 0, open: 0, base64: 0 };
  const bridge: import("../src/lib/direct.ts").NativeDirectCryptoBridge = {
    supportsNativeChaCha20Poly1305: true,
    chacha20Poly1305Seal(key, nonce, plain) {
      counts.seal += 1;
      const c = createCipheriv("chacha20-poly1305", key, nonce, { authTagLength: 16 });
      const enc = c.update(plain);
      const fin = c.final();
      const tag = c.getAuthTag();
      return concatBytes(enc, fin, tag);
    },
    chacha20Poly1305Open(key, nonce, sealed) {
      counts.open += 1;
      if (sealed.byteLength < 16) return null;
      const body = sealed.subarray(0, sealed.byteLength - 16);
      const tag = sealed.subarray(sealed.byteLength - 16);
      try {
        const d = createDecipheriv("chacha20-poly1305", key, nonce, { authTagLength: 16 });
        d.setAuthTag(tag);
        const p1 = d.update(body);
        const p2 = d.final();
        return concatBytes(p1, p2);
      } catch {
        return null;
      }
    },
    bytesToBase64(bytes) {
      counts.base64 += 1;
      return toBase64(bytes);
    },
  };
  return { bridge, counts };
}

// ---------------------------------------------------------------------------
// 1. Double-Buffered PortalFrameStage State Machine Tests
// ---------------------------------------------------------------------------

describe("Double-buffered PortalFrameStage state machine", () => {
  test("never blanks visible front buffer during decode, coalesces burst arrivals, and gates ACKs strictly on onLoad", () => {
    let s = portalMod.createInitialPortalDoubleBufferState();

    // Frame 1 arrives -> loads into slot 0, NO ACK yet
    let t = portalMod.enqueuePortalBufferFrame(s, { portalId: "p1", seq: 1, uri: "data:image/jpeg;base64,F1", width: 1440, height: 900 });
    s = t.state;
    assert.equal(t.ackSeq, null, "must not ACK before onLoad");
    assert.equal(s.frontReady, false);
    assert.equal(s.loadingSlot, 0);
    const gen1 = s.loadingGen;

    // Frame 1 finishes decoding -> slot 0 becomes visible front, ACK 1 emitted
    t = portalMod.completePortalBufferLoad(s, 0, gen1);
    s = t.state;
    assert.equal(t.ackSeq, 1);
    assert.equal(t.swapped, true);
    assert.equal(s.frontReady, true);
    assert.equal(s.frontIndex, 0);
    assert.equal(s.loadingSlot, null);
    assert.equal(s.slots[0].frame?.uri, "data:image/jpeg;base64,F1");

    // Frame 2 arrives -> loads into back slot 1; front slot 0 stays strictly untouched & no ACK yet
    const frontSlotRefBefore = s.slots[0];
    t = portalMod.enqueuePortalBufferFrame(s, { portalId: "p1", seq: 2, uri: "data:image/jpeg;base64,F2" });
    s = t.state;
    assert.equal(t.ackSeq, null);
    assert.equal(s.frontIndex, 0, "front slot must stay visible during back decode");
    assert.equal(s.slots[0], frontSlotRefBefore, "front slot object must remain strictly untouched");
    assert.equal(s.loadingSlot, 1);
    const gen2 = s.loadingGen;

    // Burst flood: frames 3, 4, 5, 6 arrive while slot 1 is still decoding frame 2
    for (const seq of [3, 4, 5, 6]) {
      t = portalMod.enqueuePortalBufferFrame(s, { portalId: "p1", seq, uri: `data:image/jpeg;base64,F${seq}` });
      s = t.state;
      assert.equal(t.ackSeq, null, "burst arrival during decode must never emit premature ACK");
      assert.equal(s.loadingSlot, 1, "in-flight back buffer decode must NEVER be cancelled");
      assert.equal(s.loadingGen, gen2);
      assert.equal(s.slots[1].frame?.seq, 2, "in-flight slot 1 URI must stay pinned to frame 2");
      assert.equal(s.slots[0], frontSlotRefBefore, "visible front slot must stay pinned to frame 1");
    }
    assert.equal(s.pending?.seq, 6, "pending buffer must coalesce burst frames to latest only");

    // Stale callback for old generation OR mismatched slotSeq is strictly ignored (0 stale ACK invariant)
    const staleRes = portalMod.completePortalBufferLoad(s, 0, gen1, 1);
    assert.equal(staleRes.ackSeq, null);
    assert.equal(staleRes.state, s);
    const wrongSeqRes = portalMod.completePortalBufferLoad(s, 1, gen2, 6);
    assert.equal(wrongSeqRes.ackSeq, null, "callback bound to wrong slotSeq must NEVER ACK a different frame");

    // Frame 2 completes onLoad -> front flips to slot 1, ACK 2 emitted, and coalesced frame 6 starts decoding on slot 0
    t = portalMod.completePortalBufferLoad(s, 1, gen2, 2);
    s = t.state;
    assert.equal(t.ackSeq, 2);
    assert.equal(t.swapped, true);
    assert.equal(s.frontIndex, 1);
    assert.equal(s.slots[1].frame?.seq, 2);
    assert.equal(s.loadingSlot, 0, "coalesced frame 6 must start immediately on freed back buffer");
    assert.equal(s.slots[0].frame?.seq, 6);
    assert.equal(s.pending, null);

    // Frame 6 completes onLoad -> front flips to slot 0, ACK 6 emitted
    t = portalMod.completePortalBufferLoad(s, 0, s.loadingGen);
    s = t.state;
    assert.equal(t.ackSeq, 6);
    assert.equal(s.frontIndex, 0);
    assert.equal(s.loadingSlot, null);
  });

  test("onError keeps last good visible frame (zero blank flash), unblocks ACK, and advances to pending frame", () => {
    let s = portalMod.createInitialPortalDoubleBufferState();
    s = portalMod.enqueuePortalBufferFrame(s, { portalId: "p1", seq: 1, uri: "data:image/jpeg;base64,GOOD1" }).state;
    s = portalMod.completePortalBufferLoad(s, 0, s.loadingGen).state;

    // Frame 2 (corrupt) starts decoding in slot 1, while frame 3 arrives as pending
    s = portalMod.enqueuePortalBufferFrame(s, { portalId: "p1", seq: 2, uri: "data:image/jpeg;base64,BAD2" }).state;
    const badGen = s.loadingGen;
    s = portalMod.enqueuePortalBufferFrame(s, { portalId: "p1", seq: 3, uri: "data:image/jpeg;base64,GOOD3" }).state;

    const failed = portalMod.failPortalBufferLoad(s, 1, badGen);
    s = failed.state;
    assert.equal(failed.swapped, false, "failed back buffer must NEVER swap over visible front");
    assert.equal(failed.ackSeq, 2, "failed decode must unblock hostd ACK window");
    assert.equal(s.frontIndex, 0);
    assert.equal(s.slots[0].frame?.uri, "data:image/jpeg;base64,GOOD1", "front frame stays intact");
    assert.equal(s.loadingSlot, 1, "pending frame 3 must immediately begin decoding");
    assert.equal(s.slots[1].frame?.seq, 3);

    const ok3 = portalMod.completePortalBufferLoad(s, 1, s.loadingGen);
    assert.equal(ok3.ackSeq, 3);
    assert.equal(ok3.state.frontIndex, 1);
    assert.equal(ok3.state.slots[1].frame?.uri, "data:image/jpeg;base64,GOOD3");
  });

  test("handles A -> B -> A blinking cursor frames and portalId switches without stalling onLoad", () => {
    let s = portalMod.createInitialPortalDoubleBufferState();
    s = portalMod.enqueuePortalBufferFrame(s, { portalId: "p1", seq: 1, uri: "data:image/jpeg;base64,A" }).state;
    s = portalMod.completePortalBufferLoad(s, 0, s.loadingGen).state;
    s = portalMod.enqueuePortalBufferFrame(s, { portalId: "p1", seq: 2, uri: "data:image/jpeg;base64,B" }).state;
    s = portalMod.completePortalBufferLoad(s, 1, s.loadingGen).state;
    assert.equal(s.frontIndex, 1);

    // Frame 3 repeats URI A (already decoded in slot 0!) -> swaps immediately without hanging for Fresco onLoad
    const repeatA = portalMod.enqueuePortalBufferFrame(s, { portalId: "p1", seq: 3, uri: "data:image/jpeg;base64,A" });
    s = repeatA.state;
    assert.equal(repeatA.swapped, true);
    assert.equal(repeatA.ackSeq, 3);
    assert.equal(s.frontIndex, 0);
    assert.equal(s.loadingSlot, null);

    // Duplicate identical URI on front -> instant ACK, zero decode churn
    const dupA = portalMod.enqueuePortalBufferFrame(s, { portalId: "p1", seq: 4, uri: "data:image/jpeg;base64,A" });
    s = dupA.state;
    assert.equal(dupA.ackSeq, 4);
    assert.equal(s.loadingSlot, null);

    // Switching portalId cleanly resets and loads new portal frame on slot 0
    const switched = portalMod.enqueuePortalBufferFrame(s, { portalId: "p2", seq: 1, uri: "data:image/jpeg;base64,P2_1" });
    s = switched.state;
    assert.equal(s.portalId, "p2");
    assert.equal(s.frontReady, false);
    assert.equal(s.loadingSlot, 0);
    assert.equal(s.slots[0].frame?.uri, "data:image/jpeg;base64,P2_1");
  });

  test("adversarial 2,000-frame storm with bursts, decode errors, and portal switches maintains zero-blank & monotonic ACK invariants", () => {
    let s = portalMod.createInitialPortalDoubleBufferState();
    let seq = 0;
    let portalIdx = 0;
    let lastAckForPortal = -1;

    for (let step = 0; step < 2000; step += 1) {
      if (step > 0 && step % 500 === 0) {
        portalIdx += 1;
        seq = 0;
        lastAckForPortal = -1;
      }
      const portalId = `portal-${portalIdx}`;
      const burstSize = (step % 5) + 1;
      for (let b = 0; b < burstSize; b += 1) {
        seq += 1;
        const uri = step % 17 === 0 ? "data:image/jpeg;base64,BLINK_A" : `data:image/jpeg;base64,F_${portalIdx}_${seq}`;
        const enq = portalMod.enqueuePortalBufferFrame(s, { portalId, seq, uri });
        s = enq.state;
        if (enq.ackSeq !== null) {
          assert.ok(enq.ackSeq > lastAckForPortal, "ACK must advance monotonically");
          lastAckForPortal = enq.ackSeq;
        }
      }
      if (s.loadingSlot !== null) {
        const res =
          step % 19 === 0
            ? portalMod.failPortalBufferLoad(s, s.loadingSlot, s.loadingGen)
            : portalMod.completePortalBufferLoad(s, s.loadingSlot, s.loadingGen);
        s = res.state;
        if (res.ackSeq !== null) {
          assert.ok(res.ackSeq > lastAckForPortal);
          lastAckForPortal = res.ackSeq;
        }
      }
      if (s.frontReady) {
        const front = s.slots[s.frontIndex];
        assert.ok(front.loaded && front.frame !== null, "visible front slot must NEVER blank once ready");
      }
    }
    assert.ok(lastAckForPortal > 0);
  });

  test("T4KS-PORTAL-01: resetPortalDoubleBufferState monotonically advances nextGen so stale window A callbacks never ACK window B at seq=1", () => {
    let s = portalMod.createInitialPortalDoubleBufferState();
    const enqA = portalMod.enqueuePortalBufferFrame(s, { portalId: "win-A", seq: 1, uri: "data:image/jpeg;base64,WIN_A_1" });
    s = enqA.state;
    const genA = s.loadingGen;
    assert.equal(genA, 1);

    // Switch window A -> B triggers reset(); nextGen MUST NEVER revert to 1
    s = portalMod.resetPortalDoubleBufferState(s);
    assert.ok(s.nextGen > genA, `reset nextGen (${s.nextGen}) must be strictly greater than prior gen (${genA})`);

    // Window B also starts at seq=1 on slot 0
    const enqB = portalMod.enqueuePortalBufferFrame(s, { portalId: "win-B", seq: 1, uri: "data:image/jpeg;base64,WIN_B_1" });
    s = enqB.state;
    const genB = s.loadingGen;
    assert.ok(genB > genA, "window B generation must never collide with window A generation");
    assert.equal(s.loadingSlot, 0);

    // Late window A onLoad / onError / onLoadEnd carrying (slot=0, genA=1, seq=1) MUST be ignored
    const staleLoad = portalMod.completePortalBufferLoad(s, 0, genA, 1);
    assert.equal(staleLoad.ackSeq, null, "stale window A onLoad must NOT ACK window B");
    assert.equal(staleLoad.swapped, false);
    assert.equal(staleLoad.state.loadingGen, genB);

    const staleErr = portalMod.failPortalBufferLoad(s, 0, genA, 1);
    assert.equal(staleErr.ackSeq, null, "stale window A onError/onLoadEnd must NOT fail/ACK window B");
    assert.equal(staleErr.state.loadingGen, genB);

    // Genuine window B onLoad succeeds and ACKs B seq=1
    const okB = portalMod.completePortalBufferLoad(s, 0, genB, 1);
    assert.equal(okB.ackSeq, 1);
    assert.equal(okB.swapped, true);
    assert.equal(okB.state.slots[0].frame?.portalId, "win-B");
  });

  test("T4KS-PORTAL-02: 50,000 coalesced frames during stalled decode keep bytesBySeq map strictly bounded (<= 3 entries)", () => {
    let s = portalMod.createInitialPortalDoubleBufferState();
    const bytesMap = new Map<number, number>();

    // Frame 1 starts decoding and stalls
    bytesMap.set(1, 2048);
    let tr = portalMod.enqueuePortalBufferFrame(s, { portalId: "win-stall", seq: 1, uri: "data:image/jpeg;base64,F1" });
    s = tr.state;
    portalMod.prunePortalFrameBytesMap(bytesMap, s, tr.ackSeq);
    assert.equal(bytesMap.size, 1);

    // 50,000 frames arrive while slot 0 is stalled decoding
    for (let seq = 2; seq <= 50_001; seq += 1) {
      bytesMap.set(seq, 4096 + (seq % 128));
      tr = portalMod.enqueuePortalBufferFrame(s, { portalId: "win-stall", seq, uri: `data:image/jpeg;base64,F${seq}` });
      s = tr.state;
      portalMod.prunePortalFrameBytesMap(bytesMap, s, tr.ackSeq);
      assert.ok(bytesMap.size <= 3, `bytesMap grew unbounded at seq=${seq}: size=${bytesMap.size}`);
    }

    assert.equal(bytesMap.size, 2, "only in-flight frame 1 and latest coalesced frame 50001 may remain");
    assert.equal(bytesMap.get(1), 2048);
    assert.equal(bytesMap.get(50_001), 4096 + (50_001 % 128));

    // Recovering stalled decode promotes 1 and immediately starts 50,001 with its byte entry intact
    const done1 = portalMod.completePortalBufferLoad(s, 0, s.loadingGen, 1);
    assert.equal(done1.ackSeq, 1);
    bytesMap.delete(1);
    portalMod.prunePortalFrameBytesMap(bytesMap, done1.state);
    assert.equal(done1.state.slots[1].frame?.seq, 50_001);
    assert.equal(bytesMap.get(50_001), 4096 + (50_001 % 128));
  });

  test("T4KS-PORTAL-03: Refresh A -> Switch B RPC fence rejects stale responses & MobilePortalModal wires all 3 guards", () => {
    // Current match passes
    assert.equal(
      portalMod.isPortalFrameResponseCurrent({
        requestEpoch: 4,
        currentEpoch: 4,
        requestDeviceId: "host-1",
        currentDeviceId: "host-1",
        requestPortalId: "win-A",
        currentPortalId: "win-A",
        responsePortalId: "win-A",
        visible: true,
      }),
      true,
    );
    // Late Refresh A (seq=23) resolving after switch to Window B (seq=12) MUST be dropped
    assert.equal(
      portalMod.isPortalFrameResponseCurrent({
        requestEpoch: 4,
        currentEpoch: 5,
        requestDeviceId: "host-1",
        currentDeviceId: "host-1",
        requestPortalId: "win-A",
        currentPortalId: "win-B",
        responsePortalId: "win-A",
        visible: true,
      }),
      false,
    );
    // ABA switch (A -> B -> A) increments epoch so old A RPC is still rejected
    assert.equal(
      portalMod.isPortalFrameResponseCurrent({
        requestEpoch: 4,
        currentEpoch: 6,
        requestDeviceId: "host-1",
        currentDeviceId: "host-1",
        requestPortalId: "win-A",
        currentPortalId: "win-A",
        responsePortalId: "win-A",
        visible: true,
      }),
      false,
    );
    // Closed modal rejects late RPC
    assert.equal(
      portalMod.isPortalFrameResponseCurrent({
        requestEpoch: 4,
        currentEpoch: 4,
        requestDeviceId: "host-1",
        currentDeviceId: "host-1",
        requestPortalId: "win-A",
        currentPortalId: "win-A",
        responsePortalId: "win-A",
        visible: false,
      }),
      false,
    );
    // Mismatched response portalId rejected even on same epoch
    assert.equal(
      portalMod.isPortalFrameResponseCurrent({
        requestEpoch: 4,
        currentEpoch: 4,
        requestDeviceId: "host-1",
        currentDeviceId: "host-1",
        requestPortalId: "win-B",
        currentPortalId: "win-B",
        responsePortalId: "win-A",
        visible: true,
      }),
      false,
    );

    const modalSrc = readFileSync(new URL("../src/components/MobilePortalModal.tsx", import.meta.url), "utf8");
    assert.match(modalSrc, /resetPortalDoubleBufferState\(bufRef\.current\)/);
    assert.match(modalSrc, /prunePortalFrameBytesMap\(bytesBySeqRef\.current/);
    assert.match(modalSrc, /isPortalFrameResponseCurrent\(/);
    assert.match(modalSrc, /ackDeviceId\s*!==\s*activeTargetRef\.current\.deviceId/);
    assert.match(modalSrc, /\[active\?\.id,\s*deviceId,\s*resetViewport\]/);
  });

  test("T4KS-PORTAL-04: switching deviceId with identical portalId (screen:0) advances generation and blocks cross-device ACK", () => {
    let s = portalMod.createInitialPortalDoubleBufferState();
    const enqA = portalMod.enqueuePortalBufferFrame(s, {
      portalId: "screen:0",
      deviceId: "mac-a",
      seq: 1,
      uri: "data:image/jpeg;base64,MAC_A_1",
    });
    s = enqA.state;
    const genA = s.loadingGen;
    assert.equal(s.deviceId, "mac-a");

    // Dynamic switch to mac-b with IDENTICAL portalId "screen:0" and seq=1 MUST reset and bump nextGen
    const enqB = portalMod.enqueuePortalBufferFrame(s, {
      portalId: "screen:0",
      deviceId: "mac-b",
      seq: 1,
      uri: "data:image/jpeg;base64,MAC_B_1",
    });
    s = enqB.state;
    assert.equal(s.deviceId, "mac-b");
    assert.ok(s.loadingGen > genA, "mac-b generation must strictly exceed mac-a generation");

    // Stale mac-a onLoad/onError callback at genA must NOT ACK mac-b
    assert.equal(portalMod.completePortalBufferLoad(s, 0, genA, 1).ackSeq, null);
    assert.equal(portalMod.failPortalBufferLoad(s, 0, genA, 1).ackSeq, null);

    // Genuine mac-b completion succeeds
    const doneB = portalMod.completePortalBufferLoad(s, 0, s.loadingGen, 1);
    assert.equal(doneB.ackSeq, 1);
    assert.equal(doneB.state.deviceId, "mac-b");
  });
});

// ---------------------------------------------------------------------------
// 2. SocketLink.rehome Stale Preset Regression (LAN <-> Relay <-> WebRTC <-> Relay)
// ---------------------------------------------------------------------------

describe("SocketLink.rehome & reconnect preset preservation", () => {
  test("preserves updated preset across LAN -> Relay -> WebRTC -> Relay transitions and WS reconnect without reverting to 1280/30/Q68", async () => {
    mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_000 });
    const hostId = "host-rehome";
    const lanKey = Uint8Array.from({ length: 32 }, (_, i) => (i * 5 + 11) & 0xff);
    const { bridge } = makeNodeNativeCryptoBridge();
    const hostAead = directMod.createDirectAead(bridge);
    let hostLanCipher = new protocol.DirectCipher(hostAead, lanKey, protocol.DIRECT_FROM_HOST);

    const prevWs = globalThis.WebSocket;
    let relaySocket!: FakeRelayWs;
    const relaySockets: FakeRelayWs[] = [];
    const lanSockets: FakeLanWs[] = [];
    let lanAvailable = true;

    class FakeLanWs {
      static OPEN = 1;
      readyState = 1;
      binaryType = "arraybuffer";
      writes: Packet[] = [];
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      onclose: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor() {
        lanSockets.push(this);
        queueMicrotask(() => {
          if (this.readyState !== 1) return;
          this.onmessage?.({ data: hostLanCipher.seal(JSON.stringify({ type: "welcome", device: hostId })) });
        });
      }
      send(buf: ArrayBuffer) {
        const plain = hostLanCipher.open(new Uint8Array(buf));
        if (!plain) return;
        const pkt = JSON.parse(plain) as Packet;
        this.writes.push(pkt);
        if (pkt.type === "rpc") {
          const reply = hostLanCipher.seal(JSON.stringify({ type: "rpc_result", id: pkt.id, result: { ok: true } }));
          this.onmessage?.({ data: reply });
        } else if (pkt.type === "ping") {
          const pong = hostLanCipher.seal(JSON.stringify({ type: "pong", t: (pkt as { t?: number }).t }));
          this.onmessage?.({ data: pong });
        }
      }
      drop() {
        this.readyState = 3;
        this.onclose?.();
      }
      close() {
        this.readyState = 3;
      }
    }

    class FakeRelayWs {
      static OPEN = 1;
      readyState = 1;
      writes: Packet[] = [];
      onmessage?: (ev: { data: string }) => void;
      onopen?: () => void;
      onclose?: (ev: { code: number }) => void;
      onerror?: () => void;
      constructor(url: string) {
        if (!url.endsWith("/v1/ws")) {
          if (!lanAvailable) throw new Error("LAN unreachable");
          return new FakeLanWs() as unknown as FakeRelayWs;
        }
        relaySocket = this;
        relaySockets.push(this);
      }
      receive(frame: unknown) {
        this.onmessage?.({ data: JSON.stringify(frame) });
      }
      send(text: string) {
        const p = JSON.parse(text) as Packet;
        this.writes.push(p);
        if (p.method === "direct.offer") {
          if (lanAvailable) {
            hostLanCipher = new protocol.DirectCipher(hostAead, lanKey, protocol.DIRECT_FROM_HOST);
            this.receive({
              type: "rpc_result",
              id: p.id,
              result: {
                ticket: "lan-ticket",
                key: toBase64(lanKey),
                addrs: ["192.168.1.55"],
                port: 7421,
                expiresAt: Date.now() + 60_000,
              },
            });
          } else {
            this.receive({
              type: "rpc_result",
              id: p.id,
              error: { code: "unsupported", message: "lan off" },
            });
          }
        } else if (p.method === "webrtc.offer") {
          this.receive({
            type: "rpc_result",
            id: p.id,
            result: { type: "answer", sdp: hostId, peerId: "rtc-peer" },
          });
        } else if (p.type === "rpc") {
          this.receive({ type: "rpc_result", id: p.id, result: { ok: true } });
        }
      }
      close() {
        this.readyState = 3;
      }
    }

    Object.assign(globalThis, { WebSocket: FakeRelayWs });
    rtcPeers.length = 0;
    rtcById.clear();

    try {
      relayMod.startLink("https://pocket.example.com", "token-1");
      relaySocket.onopen?.();
      relaySocket.receive({
        type: "snapshot",
        agents: [],
        devices: [{ id: hostId, kind: "host", online: true }],
      });
      await flush();
      await flush();

      // Now on LAN direct link
      assert.equal(relayMod.getDirectTransportInfo(hostId).kind, "lan-p2p");
      assert.equal(relayMod.getDirectTransportInfo(hostId).label, "局域网直连");

      // Subscribe initially at 1280/30/Q68 (reproducing t4kr's exact initial cfg bug)
      let currentPreset = { fps: 30, maxWidth: 1280, quality: 68 };
      const unsub = relayMod.subscribe(
        hostId,
        "portal",
        () => ({
          portalId: "ptl-main",
          fps: currentPreset.fps,
          maxWidth: currentPreset.maxWidth,
          quality: currentPreset.quality,
          showCursor: true,
          binaryFrames: true,
        }),
        () => {},
      );

      // Also subscribe a static-object stream to verify belt-and-suspenders `portal.input config` merge!
      const unsubStatic = relayMod.subscribe(
        hostId,
        "portal",
        { portalId: "ptl-static", fps: 30, maxWidth: 1280, quality: 68, showCursor: true, binaryFrames: true },
        () => {},
      );

      const lanSub0 = lanSockets[0]!.writes.find((p) => p.stream === "portal" && p.params?.portalId === "ptl-main");
      assert.equal(lanSub0?.params?.maxWidth, 1280);

      // User upgrades preset to hd60 (1600/60/Q66) on dynamic stream & ultra24 (1920/24/Q86) on static stream
      currentPreset = { fps: 60, maxWidth: 1600, quality: 66 };
      unsub.updateParams?.({
        portalId: "ptl-main",
        fps: 60,
        maxWidth: 1600,
        quality: 66,
        showCursor: true,
        binaryFrames: true,
      });
      await relayMod.call(hostId, "portal.input", {
        portalId: "ptl-static",
        input: { type: "config", fps: 24, maxWidth: 1920, quality: 86, showCursor: true },
      });

      // Transition 1: LAN drops -> rehome to Relay!
      lanAvailable = false;
      lanSockets[0]!.drop();
      await flush();

      assert.equal(relayMod.getDirectTransportInfo(hostId).kind, "relay");
      const relayDynamicSub = relaySocket.writes.findLast(
        (p) => p.type === "stream_subscribe" && p.params?.portalId === "ptl-main",
      );
      const relayStaticSub = relaySocket.writes.findLast(
        (p) => p.type === "stream_subscribe" && p.params?.portalId === "ptl-static",
      );
      assert.equal(relayDynamicSub?.params?.maxWidth, 1600, "LAN -> Relay rehome must keep 1600 maxWidth");
      assert.equal(relayDynamicSub?.params?.fps, 60, "LAN -> Relay rehome must keep 60 fps");
      assert.equal(relayDynamicSub?.params?.quality, 66, "LAN -> Relay rehome must keep Q66");
      assert.equal(relayStaticSub?.params?.maxWidth, 1920, "static subscription must merge portal.input config on rehome");
      assert.equal(relayStaticSub?.params?.fps, 24);
      assert.equal(relayStaticSub?.params?.quality, 86);

      // Transition 2: Retry backoff elapses -> Relay promotes to WebRTC -> rehome to WebRTC!
      mock.timers.tick(5_000);
      await flush();
      await flush();
      assert.equal(relayMod.getDirectTransportInfo(hostId).kind, "webrtc-p2p");
      assert.equal(relayMod.getDirectTransportInfo(hostId).label, "WebRTC 直连");
      assert.ok(rtcPeers.length >= 1);
      const rtcDynamicSub = rtcPeers[0]!.writes.findLast(
        (p) => p.type === "stream_subscribe" && p.params?.portalId === "ptl-main",
      );
      const rtcStaticSub = rtcPeers[0]!.writes.findLast(
        (p) => p.type === "stream_subscribe" && p.params?.portalId === "ptl-static",
      );
      assert.equal(rtcDynamicSub?.params?.maxWidth, 1600, "Relay -> WebRTC rehome must keep 1600 maxWidth");
      assert.equal(rtcDynamicSub?.params?.fps, 60);
      assert.equal(rtcDynamicSub?.params?.quality, 66);
      assert.equal(rtcDynamicSub?.params?.binaryFrames, true);
      assert.equal(rtcStaticSub?.params?.maxWidth, 1920);
      assert.equal(rtcStaticSub?.params?.quality, 86);

      // Transition 3: WebRTC drops -> rehome back to Relay!
      rtcPeers[0]!.close();
      await flush();
      assert.equal(relayMod.getDirectTransportInfo(hostId).kind, "relay");
      const relayAfterRtcSub = relaySocket.writes.findLast(
        (p) => p.type === "stream_subscribe" && p.params?.portalId === "ptl-main",
      );
      assert.equal(relayAfterRtcSub?.params?.maxWidth, 1600, "WebRTC -> Relay rehome must keep 1600 maxWidth");
      assert.equal(relayAfterRtcSub?.params?.fps, 60);
      assert.equal(relayAfterRtcSub?.params?.quality, 66);

      // Transition 4: Relay WS reconnects (`onopen`) -> resubscribes with latest preset!
      relaySocket.onopen?.();
      const relayReconnectSub = relaySocket.writes.findLast(
        (p) => p.type === "stream_subscribe" && p.params?.portalId === "ptl-main",
      );
      assert.equal(relayReconnectSub?.params?.maxWidth, 1600);
      assert.equal(relayReconnectSub?.params?.quality, 66);

      unsub();
      unsubStatic();
    } finally {
      relayMod.stopLink();
      Object.assign(globalThis, { WebSocket: prevWs });
      mock.timers.reset();
    }
  });
});

// ---------------------------------------------------------------------------
// 2b. Identical snapshots keep store references (t4kr: relay.ts snapshot reruns)
// ---------------------------------------------------------------------------

describe("SocketLink snapshot structural sharing", () => {
  test("identical full snapshots keep devices/agents references; a real change replaces only what changed", () => {
    const prevWs = globalThis.WebSocket;
    let sock!: { onopen?: () => void; receive: (f: unknown) => void };
    class Ws {
      static OPEN = 1;
      readyState = 1;
      onmessage?: (ev: { data: string }) => void;
      onopen?: () => void;
      onclose?: (ev: { code: number }) => void;
      constructor() {
        sock = this;
      }
      receive(f: unknown) {
        this.onmessage?.({ data: JSON.stringify(f) });
      }
      send() {}
      close() {
        this.readyState = 3;
      }
    }
    Object.assign(globalThis, { WebSocket: Ws });
    const snap = (title: string) => ({
      type: "snapshot",
      devices: [
        { id: "viewer-1", name: "Pad", kind: "viewer", online: false, createdAt: 1, lastSeenAt: 2, sources: [] },
        { id: "host-a", name: "Mac", kind: "viewer", online: true, createdAt: 1, lastSeenAt: 2, sources: ["hc"] },
      ],
      agents: [
        { key: "host-a/hc/t1", deviceId: "host-a", source: "hc", localId: "t1", harness: "codex", title, where: "w", cwd: "/c", status: "idle", statusSince: 1, turn: 1, isShell: false, updatedAt: 1 },
        { key: "host-a/hc/t2", deviceId: "host-a", source: "hc", localId: "t2", harness: "codex", title: "b", where: "w", cwd: "/c", status: "idle", statusSince: 1, turn: 1, isShell: false, updatedAt: 1 },
      ],
    });
    try {
      relayMod.startLink("https://pocket.example.com", "token-snap");
      sock.onopen?.();
      sock.receive(snap("a"));
      const s1 = storeMod.useLive.getState();
      for (let i = 0; i < 40; i += 1) sock.receive(snap("a"));
      const s2 = storeMod.useLive.getState();
      assert.equal(s2.devices, s1.devices, "identical snapshots must keep the devices reference");
      assert.equal(s2.agents, s1.agents, "identical snapshots must keep the agents reference");

      sock.receive(snap("renamed"));
      const s3 = storeMod.useLive.getState();
      assert.equal(s3.devices, s1.devices, "an agent-only change keeps the devices reference");
      assert.notEqual(s3.agents, s1.agents);
      const before = s1.agents["host-a"] as Array<{ key: string }>;
      const after = s3.agents["host-a"] as Array<{ key: string; title: string }>;
      assert.notEqual(after[0], before[0]);
      assert.equal(after[1], before[1], "unchanged agents keep their identity");
      assert.equal(after[0]!.title, "renamed");

      // Pure helpers: removal and addition are changes.
      const devs = s3.devices as Record<string, never>;
      assert.notEqual(relayMod.reconcileDeviceMap(devs, []), devs);
      const empty = {};
      assert.equal(relayMod.reconcileAgentsRecord(empty, []), empty);
    } finally {
      relayMod.stopLink();
      Object.assign(globalThis, { WebSocket: prevWs });
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Verified ChaCha20-Poly1305 AEAD & Native Fast Base64 Tests
// ---------------------------------------------------------------------------

describe("Verified native & fallback ChaCha20-Poly1305 AEAD and Base64", () => {
  test("native AEAD fast path interoperates with @noble/ciphers and fails closed (null) on any tampered byte/tag", () => {
    const { bridge, counts } = makeNodeNativeCryptoBridge();
    const nativeAead = directMod.createDirectAead(bridge);
    const jsAead = directMod.createDirectAead(null);

    const key = Uint8Array.from({ length: 32 }, (_, i) => (i * 13 + 7) & 0xff);
    const wrongKey = Uint8Array.from(key);
    wrongKey[0] = (wrongKey[0]! ^ 0x01) & 0xff;
    const nonce = protocol.directNonce(protocol.DIRECT_FROM_HOST, 42);
    const wrongNonce = protocol.directNonce(protocol.DIRECT_FROM_HOST, 43);

    const payloads = [
      new Uint8Array(0),
      new TextEncoder().encode('{"type":"welcome","device":"mac"}'),
      Uint8Array.from({ length: 54 * 1024 }, (_, i) => (i * 29 + 3) & 0xff),
    ];

    for (const plain of payloads) {
      // Cross-direction interoperability: native seal -> JS open, JS seal -> native open
      const sealedNative = nativeAead.seal(key, nonce, plain);
      assert.equal(sealedNative.byteLength, plain.byteLength + 16);
      assert.deepEqual(jsAead.open(key, nonce, sealedNative), plain);

      const sealedJs = jsAead.seal(key, nonce, plain);
      assert.deepEqual(sealedNative, sealedJs, "native and @noble ciphertexts must be bit-identical RFC 8439");
      assert.deepEqual(nativeAead.open(key, nonce, sealedJs), plain);
    }
    assert.equal(counts.seal, payloads.length);
    assert.equal(counts.open, payloads.length);

    // Tampered tag & tampered ciphertext MUST fail closed (null) without falling back to JS!
    const sample = new TextEncoder().encode("authentic-portal-frame-payload");
    const valid = nativeAead.seal(key, nonce, sample);

    const tamperedBody = Uint8Array.from(valid);
    tamperedBody[0] = (tamperedBody[0]! ^ 0x80) & 0xff;
    assert.equal(nativeAead.open(key, nonce, tamperedBody), null);
    assert.equal(jsAead.open(key, nonce, tamperedBody), null);

    const tamperedTag = Uint8Array.from(valid);
    tamperedTag[tamperedTag.length - 1] = (tamperedTag[tamperedTag.length - 1]! ^ 0x01) & 0xff;
    assert.equal(nativeAead.open(key, nonce, tamperedTag), null);
    assert.equal(jsAead.open(key, nonce, tamperedTag), null);

    assert.equal(nativeAead.open(wrongKey, nonce, valid), null);
    assert.equal(nativeAead.open(key, wrongNonce, valid), null);
    assert.equal(nativeAead.open(key, nonce, new Uint8Array(15)), null);
    assert.equal(nativeAead.open(new Uint8Array(16), nonce, valid), null);
    assert.equal(nativeAead.open(key, new Uint8Array(8), valid), null);

    // If a broken native implementation returns null, createDirectAead MUST fail closed and NOT call @noble
    const rejectingBridge: import("../src/lib/direct.ts").NativeDirectCryptoBridge = {
      supportsNativeChaCha20Poly1305: true,
      chacha20Poly1305Open: () => null,
    };
    assert.equal(
      directMod.createDirectAead(rejectingBridge).open(key, nonce, valid),
      null,
      "native null rejection must fail closed without falling back",
    );
  });

  test("encodeBytesToBase64Native and resolveFastMobilePortalFrameUri use native fast path and fall back cleanly", () => {
    const { bridge, counts } = makeNodeNativeCryptoBridge();
    const raw = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
    const expectedB64 = toBase64(raw);

    directMod.setNativeDirectCryptoForTest(bridge);
    try {
      assert.equal(directMod.encodeBytesToBase64Native(raw), expectedB64);
      const uri = portalMod.resolveFastMobilePortalFrameUri({ mime: "image/jpeg", data: "", rawBytes: raw });
      assert.equal(uri, `data:image/jpeg;base64,${expectedB64}`);
      assert.equal(counts.base64, 2);
    } finally {
      directMod.setNativeDirectCryptoForTest(undefined);
    }

    // Without native bridge -> seamless JS fallback
    directMod.setNativeDirectCryptoForTest(null);
    try {
      assert.equal(directMod.encodeBytesToBase64Native(raw), null);
      const uri = portalMod.resolveFastMobilePortalFrameUri({ mime: "image/jpeg", data: "", rawBytes: raw });
      assert.equal(uri, `data:image/jpeg;base64,${expectedB64}`);
    } finally {
      directMod.setNativeDirectCryptoForTest(undefined);
    }
  });

  test("DirectLink LAN WS uses native ChaCha20-Poly1305 for PKF1 frames and closes link immediately on tampered packet", async () => {
    const { bridge, counts } = makeNodeNativeCryptoBridge();
    directMod.setNativeDirectCryptoForTest(bridge);
    const key = Uint8Array.from({ length: 32 }, (_, i) => (i + 3) & 0xff);
    const hostCipher = new protocol.DirectCipher(
      {
        seal: (k, n, p) => chacha20poly1305(k, n).encrypt(p),
        open: (k, n, s) => {
          try {
            return chacha20poly1305(k, n).decrypt(s);
          } catch {
            return null;
          }
        },
      },
      key,
      protocol.DIRECT_FROM_HOST,
    );

    const prevWs = globalThis.WebSocket;
    let sock!: FakeWs;
    let closedCount = 0;
    const streamFrames: unknown[] = [];

    class FakeWs {
      static OPEN = 1;
      readyState = 1;
      binaryType = "arraybuffer";
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      onclose: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor() {
        sock = this;
      }
      send(_buf: ArrayBuffer) {}
      close() {
        this.readyState = 3;
      }
    }

    Object.assign(globalThis, { WebSocket: FakeWs });
    try {
      const opening = directMod.DirectLink.open(
        "host-crypto",
        {
          key: toBase64(key),
          port: 7421,
          addrs: ["192.168.1.20"],
          ticket: "t-sec",
          expiresAt: Date.now() + 60_000,
        },
        {
          onStream: (f) => streamFrames.push(f),
          onClose: () => {
            closedCount += 1;
          },
        },
      );
      sock.onmessage?.({ data: hostCipher.seal(JSON.stringify({ type: "welcome", device: "host-crypto" })) });
      const link = await opening;

      const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xd9]);
      const pkf1 = protocol.encodeBinaryPortalStreamFrame(
        "s1",
        { portalId: "p1", seq: 7, mime: "image/jpeg", width: 1440, height: 900, at: 999 },
        jpeg,
      );
      sock.onmessage?.({ data: hostCipher.sealBytes(pkf1) });
      assert.equal(streamFrames.length, 1);
      assert.ok(counts.open >= 2, "welcome + PKF1 frame must execute on native ChaCha20-Poly1305 bridge");

      // Send tampered frame -> must fail closed and drop the link!
      const nextSealed = Uint8Array.from(hostCipher.sealBytes(pkf1));
      nextSealed[nextSealed.length - 1] = (nextSealed[nextSealed.length - 1]! ^ 0x01) & 0xff;
      sock.onmessage?.({ data: nextSealed });
      assert.equal(link.open, false);
      assert.equal(closedCount, 1);
      assert.equal(streamFrames.length, 1);
    } finally {
      Object.assign(globalThis, { WebSocket: prevWs });
      directMod.setNativeDirectCryptoForTest(undefined);
    }
  });

  test("Android Kotlin, R8 consumer-rules.pro, and iOS Swift native modules wire verified ChaCha20-Poly1305 safely", () => {
    const ktCrypto = readFileSync(
      new URL("../modules/pocket-native/android/src/main/java/dev/crosery/pocket/DirectCrypto.kt", import.meta.url),
      "utf8",
    );
    const ktModule = readFileSync(
      new URL("../modules/pocket-native/android/src/main/java/dev/crosery/pocket/PocketNativeModule.kt", import.meta.url),
      "utf8",
    );
    const r8Rules = readFileSync(
      new URL("../modules/pocket-native/android/consumer-rules.pro", import.meta.url),
      "utf8",
    );
    const swiftCrypto = readFileSync(
      new URL("../modules/pocket-native/ios/DirectCrypto.swift", import.meta.url),
      "utf8",
    );
    const swiftModule = readFileSync(
      new URL("../modules/pocket-native/ios/PocketNativeModule.swift", import.meta.url),
      "utf8",
    );

    assert.match(ktCrypto, /ChaCha20\/Poly1305\/NoPadding/);
    assert.match(ktCrypto, /Build\.VERSION_CODES\.P/);
    assert.match(ktCrypto, /Base64\.NO_WRAP/);
    assert.match(ktModule, /Function\("chacha20Poly1305Open"\)/);
    assert.match(ktModule, /Function\("chacha20Poly1305Seal"\)/);
    assert.match(ktModule, /Function\("bytesToBase64"\)/);
    assert.match(r8Rules, /^-keep class dev\.crosery\.pocket\.PocketNativeModule \{ \*; \}$/m);
    assert.match(r8Rules, /^-keep class dev\.crosery\.pocket\.DirectCrypto\*\* \{ \*; \}$/m);

    assert.match(swiftCrypto, /import CryptoKit/);
    assert.match(swiftCrypto, /ChaChaPoly\.SealedBox/);
    assert.match(swiftCrypto, /box\.ciphertext/);
    assert.match(swiftCrypto, /box\.tag/);
    assert.doesNotMatch(swiftCrypto, /box\.combined/, "iOS seal must output ciphertext||tag without prepended nonce");
    assert.match(swiftModule, /Function\("chacha20Poly1305Open"\)/);
    assert.match(swiftModule, /Function\("chacha20Poly1305Seal"\)/);
    assert.match(swiftModule, /Function\("bytesToBase64"\)/);
  });
});

// ---------------------------------------------------------------------------
// 4. Remote Desktop UX Overhaul, Zero P2P & Zero Green Dots Guardrails
// ---------------------------------------------------------------------------

describe("Remote Desktop UX overhaul, truthful transport labels, zero P2P & zero green dots", () => {
  test("classifyDirectAddr and formatMobileTransportPill use truthful 直连/中继 copy with zero P2P", () => {
    assert.deepEqual(directMod.classifyDirectAddr("127.0.0.1"), { kind: "local", label: "本机直连" });
    assert.deepEqual(directMod.classifyDirectAddr("100.64.12.34"), { kind: "vpn-p2p", label: "Tailscale 直连" });
    assert.deepEqual(directMod.classifyDirectAddr("fd7a:115c:a1e0::1"), { kind: "vpn-p2p", label: "Tailscale 直连" });
    assert.deepEqual(directMod.classifyDirectAddr("192.168.1.42"), { kind: "lan-p2p", label: "局域网直连" });

    assert.equal(portalMod.formatMobileTransportPill({ isDirect: true }, 12.4), "直连 12ms");
    assert.equal(portalMod.formatMobileTransportPill({ isDirect: false }, 48), "中继 48ms");
    assert.equal(portalMod.formatMobileTransportPill({ isDirect: true }, null), "直连");
    assert.equal(portalMod.formatMobileTransportPill({ isDirect: false }, null), "中继");
  });

  test("MOBILE_PRESETS defaults to crisp30 (1440/30/Q78) and drawer swipe-down thresholds behave cleanly", () => {
    assert.equal(portalMod.DEFAULT_MOBILE_PORTAL_PRESET_ID, "crisp30");
    assert.deepEqual(
      portalMod.MOBILE_PRESETS.map((x) => ({ id: x.id, label: x.label, fps: x.fps, maxWidth: x.maxWidth, quality: x.quality })),
      [
        { id: "crisp30", label: "清晰 30帧", fps: 30, maxWidth: 1440, quality: 78 },
        { id: "ultra24", label: "超清 24帧", fps: 24, maxWidth: 1920, quality: 86 },
        { id: "saver15", label: "省流 15帧", fps: 15, maxWidth: 1080, quality: 68 },
      ],
    );

    assert.equal(portalMod.shouldDismissPortalDrawer(0, 0), false);
    assert.equal(portalMod.shouldDismissPortalDrawer(95, 0.2), false);
    assert.equal(portalMod.shouldDismissPortalDrawer(96, 0.0), true);
    assert.equal(portalMod.shouldDismissPortalDrawer(24, 0.65), true);
    assert.equal(portalMod.shouldDismissPortalDrawer(10, 1.2), false);
  });

  test("zero P2P user-facing copy in MobilePortalModal.tsx, direct.ts, relay.ts; zero green dots or emojis in MobilePortalModal.tsx", () => {
    const portalSrc = readFileSync(new URL("../src/components/MobilePortalModal.tsx", import.meta.url), "utf8");
    const directSrc = readFileSync(new URL("../src/lib/direct.ts", import.meta.url), "utf8");
    const relaySrc = readFileSync(new URL("../src/lib/relay.ts", import.meta.url), "utf8");

    // Extract string literals (excluding comments) to verify zero user-facing "P2P" copy
    // while keeping protocol-internal route ids like "lan-p2p" / "vpn-p2p" / "webrtc-p2p" intact.
    for (const [name, src] of [
      ["MobilePortalModal.tsx", portalSrc],
      ["direct.ts", directSrc],
      ["relay.ts", relaySrc],
    ] as const) {
      assert.doesNotMatch(src, /["'`][^"'`\n]*\bP2P\b[^"'`\n]*["'`]/, `${name} must contain ZERO user-facing P2P copy`);
    }

    assert.doesNotMatch(portalSrc, /\bp\.mint\b|\bmintContainer\b|#15803d|#16a34a|#22c55e|#10b981/i, "MobilePortalModal must contain ZERO green status dots/fills");
    assert.equal(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(portalSrc), false, "MobilePortalModal must contain ZERO emojis");

    // Verify isolated memoized double-buffered PortalFrameStage + fadeDuration={0} + hidden short-circuit
    assert.match(portalSrc, /export const PortalFrameStage = memo\(/);
    assert.match(portalSrc, /fadeDuration=\{0\}/);
    assert.match(portalSrc, /if \(!props\.visible\) return null;/);
    // Verify 5-button clean Chinese bottom bar labels
    for (const label of ["触控板", "直点", "键盘", "横屏", "画质", "更多"]) {
      assert.ok(portalSrc.includes(label), `MobilePortalModal must expose clean Chinese action "${label}"`);
    }
  });
});
