/**
 * Failing-first L2 hermetic lifecycle tests for `apps/desktop` (Desktop + H5/Harmony mobile shell).
 *
 * Covers:
 * - B-MTCL-09: `resolveSessionTrackTransition` (`chatFold.ts`) clears stale session on crash/exit,
 *              and `AgentsView.tsx` calls `resetSessionViewState()` + clears cached folded refs + renders crash recovery
 * - B-MTCL-13: `MobileTermPad.tsx` hold-delay / no double-fire; `TerminalSurface.tsx` accepts mobile pad taps
 *              when `!focusedRef`, surfaces `terminal.input` timeout/`not_found`, detects `terminal_data` `seq` gaps,
 *              and `createRelayFallbackController` allows recovery after `sawRaw === true`; `terminalIme.ts` handles
 *              Android/Harmony `insertCompositionText` (non-composing) and `e.data === null`
 * - B-MTCL-14 (Desktop/H5): `apps/desktop/src/lib/relay.ts` re-subscribes host streams on `device.online`
 *                           and skips `history: 0` after offline/error/gap
 * - B-MTCL-15 (Desktop/H5): `terminalWebglPool.ts` caps mobile WebGL pool <= 2 while preserving desktop `MAX_WEBGL_POOL = 14`
 * - B-MTCL-16 (Desktop/H5): `MobileAgentDetail.tsx` does NOT reset `seg` on `isShell` flicker and defaults `padOpen` to `false`
 *
 * Runs cleanly via both:
 *   node --import ./apps/desktop/test/_loader.mjs --test apps/desktop/test/terminal-chat-lifecycle.test.ts
 *   node --test apps/desktop/test/terminal-chat-lifecycle.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import * as nodeModule from "node:module";
import { dirname, resolve } from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { SessionOwner } from "../src/lib/chatFold.ts";

const DESKTOP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = resolve(DESKTOP_ROOT, "..", "..");
const PROTO_URL = pathToFileURL(resolve(REPO_ROOT, "packages/protocol/src/index.ts")).href;

if (typeof nodeModule.registerHooks === "function") {
  nodeModule.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "@herdr-pocket/protocol") {
        return { url: PROTO_URL, shortCircuit: true };
      }
      if (specifier.startsWith("@tauri-apps/")) {
        return { url: "herdr-mtcl-stub:tauri", shortCircuit: true };
      }
      if (
        (specifier.startsWith("./") || specifier.startsWith("../")) &&
        !/\.[a-z0-9]+$/i.test(specifier) &&
        context.parentURL?.startsWith("file://")
      ) {
        const base = new URL(specifier, context.parentURL);
        const fsBase = fileURLToPath(base);
        for (const ext of [".ts", ".tsx"]) {
          if (existsSync(fsBase + ext)) {
            return { url: pathToFileURL(fsBase + ext).href, shortCircuit: true };
          }
        }
      }
      try {
        return nextResolve(specifier, context);
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException)?.code === "ERR_MODULE_NOT_FOUND" && specifier === "react") {
          return { url: "herdr-mtcl-stub:react", shortCircuit: true };
        }
        throw err;
      }
    },
    load(url, context, nextLoad) {
      if (url === "herdr-mtcl-stub:react") {
        return {
          format: "module",
          shortCircuit: true,
          source: [
            "export function useSyncExternalStore(_sub, getSnap) { return getSnap(); }",
            "export function useState(init) { return [typeof init === 'function' ? init() : init, () => {}]; }",
            "export function useEffect() {}",
            "export function useRef(init) { return { current: init }; }",
            "export function useCallback(fn) { return fn; }",
            "export function useMemo(fn) { return fn(); }",
            "export default { useSyncExternalStore, useState, useEffect, useRef, useCallback, useMemo };",
          ].join("\n"),
        };
      }
      if (url === "herdr-mtcl-stub:tauri") {
        return {
          format: "module",
          shortCircuit: true,
          source: [
            "export async function invoke() { return null; }",
            "export function convertFileSrc(p) { return String(p ?? ''); }",
            "export async function listen() { return () => {}; }",
            "export async function emit() {}",
            "export default {};",
          ].join("\n"),
        };
      }
      return nextLoad(url, context);
    },
  });
}

const { agentProgram } = await import("@herdr-pocket/protocol");
const { resolveSessionTrackTransition } = await import("../src/lib/chatFold.ts");
const { createRelayFallbackController } = await import("../src/lib/terminalActivation.ts");
const { attachTerminalImeBridge } = await import("../src/lib/terminalIme.ts");
const {
  MAX_WEBGL_POOL,
  acquireWebglSlot,
  getActiveWebglPoolCount,
  resetWebglPoolForTest,
} = await import("../src/lib/terminalWebglPool.ts");
const { startRelayLink, stopRelayLink, subscribeStream } = await import("../src/lib/relay.ts");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function readDesktopSrc(relPath: string): string {
  return readFileSync(resolve(DESKTOP_ROOT, relPath), "utf8");
}

function createManualTimers() {
  let nextId = 1;
  const tasks = new Map<number, { fn: () => void; at: number }>();
  let now = 0;
  return {
    setTimeoutFn: ((fn: () => void, ms: number) => {
      const id = nextId++;
      tasks.set(id, { fn, at: now + ms });
      return id as unknown as ReturnType<typeof setTimeout>;
    }) as unknown as typeof setTimeout,
    clearTimeoutFn: ((id: ReturnType<typeof setTimeout>) => {
      tasks.delete(id as unknown as number);
    }) as unknown as typeof clearTimeout,
    advance(ms: number) {
      const target = now + ms;
      while (true) {
        let earliestId: number | null = null;
        let earliestAt = Infinity;
        for (const [id, task] of tasks) {
          if (task.at <= target && task.at < earliestAt) {
            earliestAt = task.at;
            earliestId = id;
          }
        }
        if (earliestId === null) break;
        const task = tasks.get(earliestId)!;
        tasks.delete(earliestId);
        now = task.at;
        task.fn();
      }
      now = target;
    },
  };
}

class MockTextarea extends EventTarget {
  value = "";
  spellcheck = true;
  parentElement: EventTarget | null = null;
  style: Record<string, string> = {};
  attrs = new Map<string, string>();
  setAttribute(k: string, v: string) {
    this.attrs.set(k, v);
  }
}

afterEach(() => {
  resetWebglPoolForTest();
});

// ---------------------------------------------------------------------------
// B-MTCL-09: chatFold.ts resolveSessionTrackTransition + AgentsView.tsx crash reset
// ---------------------------------------------------------------------------

test("B-MTCL-09a: resolveSessionTrackTransition clears stale session on explicit null or crashed PID loss while preserving transient undefined", () => {
  const agentKey = "mac1/hc:t1";
  const sessionA = "claude:s1";

  // Protected-test invariant (chatSessionSwitch.test.ts): transient undefined with same/unknown program preserves sessionA.
  const transientKeep = resolveSessionTrackTransition(
    { agentKey, sessionKey: sessionA },
    { agentKey, sessionKey: sessionA },
    agentKey,
    undefined,
  );
  assert.equal(transientKeep.switched, false);
  assert.equal(transientKeep.nextOwner.sessionKey, sessionA);

  // Case 1: Explicit `null` (cleared/exited session) MUST switch & clear owner sessionKey!
  const explicitNull = resolveSessionTrackTransition(
    { agentKey, sessionKey: sessionA, program: "pid:4242" },
    { agentKey, sessionKey: sessionA, program: "pid:4242" },
    agentKey,
    null,
    "pid:4242",
  );
  assert.equal(
    explicitNull.switched,
    true,
    "explicit incoming=null must clear stale session and return switched: true",
  );
  assert.equal(explicitNull.nextOwner.sessionKey, null);

  // Case 2: Running agent PID crashed/vanished (prev program="pid:4242", now incoming=undefined and program=null).
  const trackPid: SessionOwner = { agentKey, sessionKey: sessionA, program: "pid:4242" };
  const ownerPid: SessionOwner = { agentKey, sessionKey: sessionA, program: "pid:4242" };
  const pidCrashed = resolveSessionTrackTransition(trackPid, ownerPid, agentKey, undefined, null);
  assert.equal(
    pidCrashed.switched,
    true,
    "losing both agent programPid and sessionKey (crash/exit) must clear stale ChatUI instead of keeping old session",
  );
  assert.equal(pidCrashed.nextOwner.sessionKey, null);

  // Case 3: Crashed-to-shell agent resolves agentProgram() -> "shell", clearing old session.
  const prog = agentProgram({ isShell: false, exitedToShell: true } as Parameters<typeof agentProgram>[0]);
  assert.equal(prog, "shell", "exitedToShell agent must resolve to agentProgram === 'shell'");
  const toShell = resolveSessionTrackTransition(trackPid, ownerPid, agentKey, undefined, prog);
  assert.equal(toShell.switched, true);
  assert.equal(toShell.nextOwner.sessionKey, null);
});

test("B-MTCL-09b: AgentsView resets session state (incl. cachedFoldedRef/cachedSegmentsRef) on crash/not_found and renders recovery state", () => {
  const src = readDesktopSrc("src/views/AgentsView.tsx");

  // 1. resetSessionViewState must also clear cachedFoldedRef and cachedSegmentsRef so hidden-tab views never flash old rows.
  const resetStart = src.indexOf("const resetSessionViewState = useCallback");
  assert.ok(resetStart >= 0, "expected resetSessionViewState in AgentsView.tsx");
  const resetBody = src.slice(resetStart, resetStart + 1400);
  assert.equal(
    resetBody.includes("cachedFoldedRef.current = []") && resetBody.includes("cachedSegmentsRef.current = []"),
    true,
    "resetSessionViewState() must clear cachedFoldedRef and cachedSegmentsRef to prevent stale ChatUI flashes",
  );

  // 2. Session stream error `not_found` must clear stale session view state (not just set streamLiveRef = false).
  const subStart = src.indexOf('const unsubSession = subscribeStream(');
  assert.ok(subStart >= 0, "expected subscribeStream('session') in AgentsView.tsx");
  const subBlock = src.slice(subStart, subStart + 1800);
  const handlesNotFoundReset =
    /not_found[\s\S]{0,400}(?:resetSessionViewState|setEvents\(\[\]\)|setSessionEnded|sessionEnded)/.test(subBlock);
  assert.equal(
    handlesNotFoundReset,
    true,
    "AgentsView.tsx session stream error handler must clear stale ChatUI and enter crash/ended recovery on not_found",
  );

  // 3. AgentsView must render a clear crash/ended recovery state instead of freezing stale ChatUI.
  const hasRecoveryBanner = /会话已退出|会话已结束|终端会话已退出|已崩溃|恢复会话|sessionEnded/.test(src);
  assert.equal(
    hasRecoveryBanner,
    true,
    "AgentsView.tsx must render an explicit crashed/ended session recovery state",
  );
});

// ---------------------------------------------------------------------------
// B-MTCL-13: MobileTermPad, TerminalSurface, terminalActivation, terminalIme
// ---------------------------------------------------------------------------

test("B-MTCL-13a: createRelayFallbackController recovers via readScreen() when raw stream errors AFTER sawRaw === true", async () => {
  const timers = createManualTimers();
  let sawRaw = false;
  let reads = 0;
  const screens: string[] = [];

  const ctrl = createRelayFallbackController({
    isAlive: () => true,
    hasSawRaw: () => sawRaw,
    readScreen: async () => {
      reads += 1;
      return { text: `recovered-${reads}` };
    },
    onFallbackScreen: (res) => screens.push(res.text),
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });

  ctrl.start();
  ctrl.onStreamState({ kind: "live", result: { raw: true } });
  sawRaw = true;
  ctrl.onRawBytes();

  // Now simulate external crash / host disconnect on an already-active raw stream.
  ctrl.onStreamState({ kind: "error", code: "offline" } as Parameters<typeof ctrl.onStreamState>[0]);
  await Promise.resolve();
  await Promise.resolve();

  assert.ok(
    reads >= 1 && screens.includes("recovered-1"),
    `relayFallback no-oped after raw stream error because sawRaw===true (reads=${reads})`,
  );
  ctrl.dispose();
});

test("B-MTCL-13b: attachTerminalImeBridge commits Android/Harmony non-composing insertCompositionText and e.data === null diffs", async () => {
  const host = new EventTarget();
  const ta = new MockTextarea();
  ta.parentElement = host;
  const sent: string[] = [];
  const bridge = attachTerminalImeBridge(ta as unknown as HTMLTextAreaElement, (d) => sent.push(d));

  // Case 1: Android/Harmony commits text via inputType="insertCompositionText" with isComposing=false (no active composition).
  ta.value = "你好";
  const compCommit = new Event("input", { bubbles: true });
  Object.assign(compCommit, { inputType: "insertCompositionText", data: "你好", isComposing: false });
  ta.dispatchEvent(compCommit);
  await sleep(25);
  assert.deepEqual(
    sent,
    ["你好"],
    "Android/Harmony non-composing insertCompositionText must be rescued instead of dropped",
  );

  // Case 2: Android/Harmony fires input with data=null while appending committed characters to textarea.value.
  sent.length = 0;
  ta.value = "你好世界";
  const nullData = new Event("input", { bubbles: true });
  Object.assign(nullData, { inputType: "insertText", data: null, isComposing: false });
  ta.dispatchEvent(nullData);
  await sleep(25);
  assert.deepEqual(
    sent,
    ["世界"],
    "Android/Harmony input event with e.data === null must rescue the newly appended textarea.value diff",
  );

  bridge.dispose();
});

test("B-MTCL-13c: MobileTermPad prevents 0ms repeat/double-fire and TerminalSurface fixes !focusedRef drops, input error surfacing & seq gap detection", () => {
  const padSrc = readDesktopSrc("src/mobile/MobileTermPad.tsx");
  const termSrc = readDesktopSrc("src/components/TerminalSurface.tsx");

  // 1. MobileTermPad must NOT fire an immediate 0ms repeat interval AND then double-fire onClick on touch/pointer release.
  const hasImmediateRepeatWithoutDelay =
    /onPointerDown=\{[\s\S]{0,220}if\s*\(repeat\)\s*\{\s*repeatRef\.current\s*=\s*setInterval\(\(\)\s*=>\s*hit\(k\),\s*75\)/.test(
      padSrc,
    );
  assert.equal(
    hasImmediateRepeatWithoutDelay,
    false,
    "MobileTermPad starts setInterval(..., 75) immediately with 0ms hold delay and double-fires in onClick",
  );

  // 2. TerminalSurface voice-term-input handler must NOT drop MobileTermPad taps merely because !focusedRef.current.
  const voiceIdx = termSrc.indexOf("const onVoiceInput = (ev: Event) =>");
  assert.ok(voiceIdx >= 0, "expected onVoiceInput in TerminalSurface.tsx");
  const voiceBlock = termSrc.slice(voiceIdx, voiceIdx + 600);
  const dropsWhenUnfocused = /if\s*\(!text\s*\|\|\s*!activeRef\.current\s*\|\|\s*!focusedRef\.current\)\s*return;/.test(
    voiceBlock,
  );
  assert.equal(
    dropsWhenUnfocused,
    false,
    "TerminalSurface onVoiceInput drops MobileTermPad taps whenever !focusedRef.current",
  );

  // 3. TerminalSurface terminal.input .catch() must surface timeout/not_found failures instead of silent swallow.
  const inputCatchIdx = termSrc.indexOf('errCode === "unsupported" || uncertain === false');
  assert.ok(inputCatchIdx >= 0, "expected terminal.input catch block in TerminalSurface.tsx");
  const inputCatchBlock = termSrc.slice(Math.max(0, inputCatchIdx - 220), inputCatchIdx + 520);
  const surfacesError = /not_found|timeout|toast|onInputError|inputError|setInputError|logger\.warn/.test(
    inputCatchBlock,
  );
  assert.equal(
    surfacesError,
    true,
    "TerminalSurface terminal.input .catch() silently swallows timeout (uncertain!==false) and not_found errors",
  );

  // 4. TerminalSurface terminal_data handler must detect seq gaps (when Relay drops stream_event under backpressure).
  const dataIdx = termSrc.indexOf('if (ev.kind === "terminal_data" && typeof ev.data === "string")');
  assert.ok(dataIdx >= 0, "expected terminal_data handler in TerminalSurface.tsx");
  const dataBlock = termSrc.slice(dataIdx, dataIdx + 1200);
  const checksSeqGap = /\bev\.seq\b/.test(dataBlock);
  assert.equal(
    checksSeqGap,
    true,
    "TerminalSurface terminal_data handler never checks ev.seq for sequence gaps, risking ANSI desync",
  );
});

// ---------------------------------------------------------------------------
// B-MTCL-14 (Desktop/H5): SocketClient re-subscribes on device.online & skips history: 0 after gap/offline
// ---------------------------------------------------------------------------

test("B-MTCL-14 (Desktop/H5): SocketClient re-subscribes host streams on device.online and preserves history > 0 after offline/gap", async () => {
  type FakeWsInstance = {
    url: string;
    readyState: number;
    sent: string[];
    onopen: (() => void) | null;
    onmessage: ((ev: { data: string }) => void) | null;
    onerror: (() => void) | null;
    onclose: ((ev: { code: number; reason: string }) => void) | null;
    send: (data: string) => void;
    close: () => void;
  };

  const instances: FakeWsInstance[] = [];
  class FakeWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    url: string;
    readyState = 0;
    sent: string[] = [];
    onopen: (() => void) | null = null;
    onmessage: ((ev: { data: string }) => void) | null = null;
    onerror: (() => void) | null = null;
    onclose: ((ev: { code: number; reason: string }) => void) | null = null;
    constructor(url: string) {
      this.url = url;
      instances.push(this);
    }
    send(data: string) {
      this.sent.push(data);
    }
    close() {
      this.readyState = 3;
    }
  }

  const g = globalThis as Record<string, unknown>;
  const origWs = g.WebSocket;
  const origFetch = g.fetch;
  g.WebSocket = FakeWebSocket;
  g.fetch = async () => new Response(JSON.stringify({ items: [], state: {} }), { status: 200 });

  try {
    startRelayLink("https://pocket.example.com", "placeholder-token-desktop");
    assert.ok(instances.length >= 1, "expected desktop SocketClient to open WebSocket");
    const ws = instances[0]!;
    ws.readyState = FakeWebSocket.OPEN;
    ws.onopen?.();
    ws.onmessage?.({
      data: JSON.stringify({
        type: "welcome",
        device: { id: "desk-1", name: "Desktop", kind: "desktop", platform: "web", online: true },
        serverVersion: "0.2.80",
      }),
    });
    ws.onmessage?.({
      data: JSON.stringify({
        type: "snapshot",
        devices: [
          { id: "host-1", name: "Host", kind: "host", platform: "darwin", online: true },
        ],
        agents: [],
      }),
    });

    const states: Array<{ kind: string; code?: string }> = [];
    const unsub = subscribeStream(
      "host-1",
      "terminal",
      { agent: "host-1/hc:t1", raw: true, cols: 80, rows: 24, history: 600 },
      () => {},
      (st) => states.push(st as { kind: string; code?: string }),
    );

    const parsedSent = () =>
      ws.sent.map((raw) => JSON.parse(raw) as { type: string; id?: string; to?: string; params?: { history?: number } });
    const firstSub = parsedSent().find((f) => f.type === "stream_subscribe" && f.to === "host-1");
    assert.ok(firstSub?.id, "expected initial stream_subscribe frame");

    // Stream opens and delivers 1 terminal_data frame so sub.delivered === 1.
    ws.onmessage?.({
      data: JSON.stringify({ type: "stream_open", id: firstSub.id, result: { kind: "terminal", raw: true } }),
    });
    ws.onmessage?.({
      data: JSON.stringify({
        type: "stream_event",
        id: firstSub.id,
        event: { kind: "terminal_data", seq: 1, data: Buffer.from("hi").toString("base64"), cols: 80, rows: 24, at: 1 },
      }),
    });

    const subsBeforeBounce = parsedSent().filter((f) => f.type === "stream_subscribe" && f.to === "host-1").length;

    // Host goes offline (Relay emits stream_open error: offline + device offline) and then comes back online.
    ws.onmessage?.({
      data: JSON.stringify({
        type: "stream_open",
        id: firstSub.id,
        error: { code: "offline", message: "这台电脑断开了" },
      }),
    });
    ws.onmessage?.({
      data: JSON.stringify({
        type: "device",
        device: { id: "host-1", name: "Host", kind: "host", platform: "darwin", online: false },
      }),
    });
    ws.onmessage?.({
      data: JSON.stringify({
        type: "device",
        device: { id: "host-1", name: "Host", kind: "host", platform: "darwin", online: true },
      }),
    });

    const hostSubsAfter = parsedSent().filter((f) => f.type === "stream_subscribe" && f.to === "host-1");
    assert.ok(
      hostSubsAfter.length > subsBeforeBounce,
      "SocketClient must automatically re-subscribe active streams for a host when device.online flips back to true",
    );
    const resub = hostSubsAfter[hostSubsAfter.length - 1]!;
    assert.ok(
      (resub.params?.history ?? 0) > 0,
      `re-subscribe after host offline/gap must NOT pass history: 0 (got history=${String(resub.params?.history)})`,
    );

    unsub();
  } finally {
    stopRelayLink();
    g.WebSocket = origWs;
    g.fetch = origFetch;
  }
});

// ---------------------------------------------------------------------------
// B-MTCL-15 (Desktop/H5): terminalWebglPool caps mobile GPU pool <= 2
// ---------------------------------------------------------------------------

test("B-MTCL-15 (Desktop/H5): terminalWebglPool caps mobile/H5 WebGL pool <= 2 while keeping desktop MAX_WEBGL_POOL = 14", () => {
  assert.equal(MAX_WEBGL_POOL, 14, "desktop MAX_WEBGL_POOL must remain 14 for terminalWebglPool.test.ts");

  const g = globalThis as Record<string, unknown>;
  const origWindow = g.window;
  const origNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");

  try {
    g.window = {
      innerWidth: 390,
      innerHeight: 844,
      matchMedia: (query: string) => ({
        matches: /coarse|max-width/i.test(query),
        media: query,
      }),
    };
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {
        userAgent: "Mozilla/5.0 (Linux; Android 14; Mobile) AppleWebKit/537.36 Chrome/126.0.0.0 Mobile Safari/537.36",
        maxTouchPoints: 5,
      },
    });

    const k1 = Symbol("m1");
    const k2 = Symbol("m2");
    const k3 = Symbol("m3");
    assert.equal(acquireWebglSlot(k1, () => {}), true);
    assert.equal(acquireWebglSlot(k2, () => {}), true);
    const thirdAcquired = acquireWebglSlot(k3, () => {});
    const count = getActiveWebglPoolCount();
    assert.ok(
      !thirdAcquired && count <= 2,
      `mobile WebGL pool must cap active contexts <= 2 to avoid GPU OOM/context loss (thirdAcquired=${thirdAcquired}, count=${count})`,
    );
  } finally {
    resetWebglPoolForTest();
    if (origWindow === undefined) delete g.window;
    else g.window = origWindow;
    if (origNavigator) Object.defineProperty(globalThis, "navigator", origNavigator);
  }
});

// ---------------------------------------------------------------------------
// B-MTCL-16 (Desktop/H5): MobileAgentDetail padOpen defaults to false & seg does not reset on isShell flicker
// ---------------------------------------------------------------------------

test("B-MTCL-16 (Desktop/H5): MobileAgentDetail defaults padOpen to false and does not reset seg on agent.isShell flicker", () => {
  const src = readDesktopSrc("src/mobile/MobileAgentDetail.tsx");

  assert.equal(
    /const\s+\[padOpen,\s*setPadOpen\]\s*=\s*useState\(\s*false\s*\)/.test(src),
    true,
    "MobileAgentDetail must default padOpen to false so the virtual keypad does not cover ~45% of the terminal on open",
  );

  const segResetEffect = /useEffect\(\s*\(\)\s*=>\s*\{[\s\S]{0,240}setSeg\([\s\S]{0,200}\},\s*\[([^\]]+)\]\s*\);/.exec(src);
  assert.ok(segResetEffect?.[1], "expected seg reset useEffect in MobileAgentDetail.tsx");
  assert.equal(
    /\bagent\.isShell\b/.test(segResetEffect[1]),
    false,
    `MobileAgentDetail seg reset useEffect deps [${segResetEffect[1].trim()}] must NOT include agent.isShell (yanks user across tabs on flicker)`,
  );
});
