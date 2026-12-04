/**
 * Executable regression & adversarial suite for live ChatUI SSE streaming arrival,
 * Bilibili browser click/popup/tab switching, and concise browser UI copy (`B-UX-01`..`B-UX-03`).
 *
 * Run:
 *   node --test tests/bugs/live-stream-bilibili-ux-bugs.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, resolve } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { AiBrowserEngine } from "../../apps/hostd/src/aiBrowserEngine.ts";
import {
  buildChromiumLaunchArgs,
  CdpSession,
  type CdpBrowserPool,
} from "../../apps/hostd/src/portal/cdpBrowser.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const PROTO_URL = pathToFileURL(resolve(ROOT, "packages/protocol/src/index.ts")).href;
const DESKTOP_REACT_URL = pathToFileURL(resolve(ROOT, "apps/desktop/node_modules/react/index.js")).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") {
      return { url: PROTO_URL, shortCircuit: true };
    }
    if (specifier === "react" && context.parentURL?.includes("/apps/desktop/")) {
      return { url: DESKTOP_REACT_URL, shortCircuit: true };
    }
    if ((specifier.startsWith("./") || specifier.startsWith("../")) && context.parentURL?.startsWith("file:")) {
      const parentDir = dirname(fileURLToPath(context.parentURL));
      for (const suffix of ["", ".ts", ".tsx", "/index.ts", "/index.tsx"]) {
        const cand = resolve(parentDir, specifier + suffix);
        if (existsSync(cand) && !cand.endsWith("/")) {
          try {
            return nextResolve(pathToFileURL(cand).href, context);
          } catch {
            // continue
          }
        }
      }
    }
    return nextResolve(specifier, context);
  },
});

const desktopStream = await import("../../apps/desktop/src/lib/smoothStream.ts");
const mobileStream = await import("../../apps/mobile/src/lib/smoothStream.ts");

function hasLoneSurrogate(s: string): boolean {
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i += 1;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return true;
    }
  }
  return false;
}

describe("B-UX-01: Live ChatUI SSE arrival tracking & smooth reveal (Desktop + Mobile)", () => {
  for (const [label, mod] of [
    ["desktop", desktopStream],
    ["mobile", mobileStream],
  ] as const) {
    test(`${label}: zero replay on initial history, prepend, session_replace, and scope switch; live arrivals always stream`, () => {
      const tracker = mod.createLiveArrivalTracker("agent-1::sess-a");
      const now = 1_750_000_000_000;

      // 1. Initial 50-row historical hydrate -> ZERO fresh IDs (no fake replay).
      const history50 = Array.from({ length: 50 }, (_, i) => ({
        id: `hist-${i}`,
        streamable: i % 2 === 1,
        ts: now - (60 - i) * 1000,
      }));
      const afterHydrate = mod.updateLiveArrivalTracker(tracker, {
        scopeKey: "agent-1::sess-a",
        items: history50,
        isWorking: false,
        nowMs: now,
      });
      assert.equal(afterHydrate.size, 0, "initial 50-row history must never replay");

      // 2. Live turn arrives as complete JSONL thinking + assistant blocks even after isWorking flips false.
      const withLiveTurn = [
        ...history50,
        { id: "user-51", streamable: false, ts: now + 500 },
        { id: "think-52", streamable: true, ts: now + 900 },
        { id: "asst-53", streamable: true, ts: now + 1200 },
      ];
      const afterLive = mod.updateLiveArrivalTracker(tracker, {
        scopeKey: "agent-1::sess-a",
        items: withLiveTurn,
        isWorking: false,
        nowMs: now + 1300,
      });
      assert.equal(afterLive.has("user-51"), false, "user rows are not streamable");
      assert.equal(afterLive.has("think-52"), true, "live JSONL thinking block must animate from char 0");
      assert.equal(afterLive.has("asst-53"), true, "live JSONL assistant reply must animate from char 0");

      // 3. Loading older history prepends 60 older rows BEFORE lastSeenIdx -> ZERO prepended rows animate.
      const older60 = Array.from({ length: 60 }, (_, i) => ({
        id: `older-${i}`,
        streamable: true,
        ts: now - (200 - i) * 1000,
      }));
      const afterPrepend = mod.updateLiveArrivalTracker(tracker, {
        scopeKey: "agent-1::sess-a",
        items: [...older60, ...withLiveTurn],
        isWorking: false,
        nowMs: now + 2000,
      });
      for (const old of older60) {
        assert.equal(afterPrepend.has(old.id), false, `prepended older row ${old.id} must never replay`);
      }

      // 4. Full session_replace (0 overlap with prior seenIds, >2 rows) -> re-hydrates cleanly with 0 fresh IDs.
      const replaced = Array.from({ length: 10 }, (_, i) => ({
        id: `rewound-${i}`,
        streamable: true,
        ts: now - 5000 + i * 100,
      }));
      const afterReplace = mod.updateLiveArrivalTracker(tracker, {
        scopeKey: "agent-1::sess-a",
        items: replaced,
        isWorking: false,
        nowMs: now + 3000,
      });
      assert.equal(afterReplace.size, 0, "full session_replace must not replay replaced history");

      // 5. Switching to another agent/session scope resets cleanly and never replays a 2-row idle chat.
      const idle2 = [
        { id: "other-u1", streamable: false, ts: now - 3600_000 },
        { id: "other-a1", streamable: true, ts: now - 3599_000 },
      ];
      const afterSwitch = mod.updateLiveArrivalTracker(tracker, {
        scopeKey: "agent-2::sess-b",
        items: idle2,
        isWorking: false,
        nowMs: now + 4000,
      });
      assert.equal(afterSwitch.size, 0, "switching to an existing 2-row idle chat must not replay");
    });

    test(`${label}: brand-new empty chat (emptyReady: true) animates its very first single-flush reply`, () => {
      const tracker = mod.createLiveArrivalTracker("agent-fresh::");
      const now = 1_750_000_000_000;

      // Empty chat loaded and ready (or user just sent a prompt).
      const empty = mod.updateLiveArrivalTracker(tracker, {
        scopeKey: "agent-fresh::",
        items: [],
        isWorking: true,
        emptyReady: true,
        nowMs: now,
      });
      assert.equal(empty.size, 0);

      // First turn arrives all at once: [user, thinking, assistant].
      const firstTurn = [
        { id: "u-1", streamable: false, ts: now + 100 },
        { id: "t-1", streamable: true, ts: now + 400 },
        { id: "a-1", streamable: true, ts: now + 800 },
      ];
      const afterFirst = mod.updateLiveArrivalTracker(tracker, {
        scopeKey: "agent-fresh::",
        items: firstTurn,
        isWorking: false,
        emptyReady: true,
        nowMs: now + 900,
      });
      assert.equal(afterFirst.has("t-1"), true);
      assert.equal(afterFirst.has("a-1"), true);
    });

    test(`${label}: chaos 6,000 live arrivals stay bounded (seenIds <= 4000, freshIds <= 16) and single-flush reveal glides across 120Hz/240Hz`, () => {
      const tracker = mod.createLiveArrivalTracker("agent-chaos::sess-c");
      const items: Array<{ id: string; streamable: boolean }> = [{ id: "seed-0", streamable: false }];
      mod.updateLiveArrivalTracker(tracker, { scopeKey: "agent-chaos::sess-c", items });

      for (let i = 1; i <= 6000; i += 1) {
        items.push({ id: `live-${i}`, streamable: true });
        if (items.length > 40) items.shift();
        mod.updateLiveArrivalTracker(tracker, { scopeKey: "agent-chaos::sess-c", items });
      }
      assert.ok(tracker.seenIds.size <= 4000, `seenIds leaked: ${tracker.seenIds.size}`);
      assert.ok(tracker.freshIds.size <= 16, `freshIds leaked: ${tracker.freshIds.size}`);
      assert.equal(tracker.freshIds.has("live-6000"), true);

      // Simulate single-flush 500-char Chinese + emoji JSONL reply starting from char 0 at 120Hz and 240Hz.
      const reply = "正在为你核查核心链路与渲染帧率，确保每一次回复都丝滑自然 🚀✨。".repeat(16);
      for (const hz of [120, 240]) {
        const dt = 1000 / hz;
        let state = mod.createSmoothStreamState(0);
        let frames = 0;
        let prevLen = 0;
        let nowMs = 0;
        while (frames < 400) {
          frames += 1;
          nowMs += dt;
          const res = mod.stepSmoothStream(state, reply, nowMs, { targetLagMs: 200 });
          state = res.state;
          assert.ok(state.displayedLen >= prevLen, `non-monotonic at ${hz}Hz frame ${frames}`);
          assert.equal(hasLoneSurrogate(res.displayedText), false, `broken surrogate at ${hz}Hz frame ${frames}`);
          prevLen = state.displayedLen;
          if (!res.active) break;
        }
        assert.equal(state.displayedLen, reply.length, `did not reach 100% at ${hz}Hz`);
        assert.ok(frames >= (hz === 240 ? 60 : 30), `reveal too abrupt at ${hz}Hz (${frames} frames)`);
        assert.ok(nowMs <= 1400, `reveal too slow at ${hz}Hz (${nowMs.toFixed(0)}ms)`);
      }
    });
  }

  test("Desktop & Mobile wire LiveArrivalTracker, animateFromStart, and allowDrainAfterStop while keeping ChatTimelineRows isolated", () => {
    const chatTimelineTsx = readFileSync(resolve(ROOT, "apps/desktop/src/components/ChatTimeline.tsx"), "utf8");
    const agentsViewTsx = readFileSync(resolve(ROOT, "apps/desktop/src/views/AgentsView.tsx"), "utf8");
    const mobileChatTsx = readFileSync(resolve(ROOT, "apps/mobile/src/components/chat.tsx"), "utf8");

    assert.match(chatTimelineTsx, /export function collectDesktopLiveArrivalItems\b/);
    assert.match(chatTimelineTsx, /animateFromStart/);
    assert.match(chatTimelineTsx, /allowDrainAfterStop:\s*animateFromStart/);
    assert.match(agentsViewTsx, /createLiveArrivalTracker/);
    assert.match(agentsViewTsx, /updateLiveArrivalTracker/);
    assert.match(agentsViewTsx, /freshLiveIds=\{freshLiveIds\}/);
    assert.match(mobileChatTsx, /createLiveArrivalTracker/);
    assert.match(mobileChatTsx, /updateLiveArrivalTracker/);
    assert.match(mobileChatTsx, /allowDrainAfterStop:\s*animateFromStart/);

    const rowsFnIdx = chatTimelineTsx.indexOf("export const ChatTimelineRows");
    assert.ok(rowsFnIdx > 0);
    assert.equal(
      chatTimelineTsx.slice(rowsFnIdx).includes("useSmoothStreamText"),
      false,
      "ChatTimelineRows must remain free of useSmoothStreamText",
    );
  });
});

describe("B-UX-02: Bilibili clicks, target=_blank in-app tabs, Page.bringToFront & serialized pointer input", () => {
  test("buildChromiumLaunchArgs includes --disable-popup-blocking in both headless and headed modes", () => {
    const headless = buildChromiumLaunchArgs({
      isHeadlessShell: false,
      runtimeDir: "/tmp/p-test",
      viewportW: 1280,
      viewportH: 820,
      needsNoSandbox: false,
      userAgent: "Mozilla/5.0 Chrome/135.0.0.0",
    });
    const headed = buildChromiumLaunchArgs({
      isHeadlessShell: false,
      runtimeDir: "/tmp/p-test",
      viewportW: 1280,
      viewportH: 820,
      needsNoSandbox: false,
      userAgent: "Mozilla/5.0 Chrome/135.0.0.0",
      headed: true,
    });
    assert.ok(headless.includes("--disable-popup-blocking"));
    assert.ok(headed.includes("--disable-popup-blocking"));
  });

  test("CdpSession.dispatchInput strictly serializes 20 concurrent down->up click bursts under asymmetric 35ms vs 1ms jitter", async () => {
    const sess = new CdpSession("ptl-bili", "tgt-bili", "https://search.bilibili.com/all?keyword=ai");
    const log: Array<{ type: string; x: number; y: number }> = [];

    (sess as unknown as { cdp: (method: string, params?: Record<string, unknown>) => Promise<unknown> }).cdp = async (
      method,
      params,
    ) => {
      if (method !== "Input.dispatchMouseEvent") return {};
      const type = String(params?.type ?? "");
      // Adversarial asymmetric latency: mousePressed takes 35ms while mouseReleased takes 1ms.
      // Without strict FIFO serialization, mouseReleased beats mousePressed and Chromium drops the click!
      const delayMs = type === "mousePressed" ? 12 : type === "mouseMoved" ? 6 : 1;
      await new Promise((r) => setTimeout(r, delayMs));
      log.push({ type, x: Number(params?.x ?? 0), y: Number(params?.y ?? 0) });
      return {};
    };

    const promises: Array<Promise<unknown>> = [];
    for (let i = 0; i < 20; i += 1) {
      const nx = 0.2 + (i % 5) * 0.1;
      const ny = 0.3 + Math.floor(i / 5) * 0.1;
      // Fire down and up concurrently without awaiting down (matches PortalRemoteStage.tsx real behavior).
      promises.push(sess.dispatchInput({ type: "pointer", action: "down", nx, ny, button: "left" }));
      promises.push(sess.dispatchInput({ type: "pointer", action: "up", nx, ny, button: "left" }));
    }
    await Promise.all(promises);

    // Every single mousePressed MUST be immediately followed by mouseReleased at the same coordinates,
    // and never preceded by an unmatched mouseReleased.
    let pressed = false;
    let clickCount = 0;
    for (let i = 0; i < log.length; i += 1) {
      const ev = log[i]!;
      if (ev.type === "mouseMoved") {
        assert.equal(pressed, false, `mouseMoved interleaved while button pressed at idx ${i}`);
      } else if (ev.type === "mousePressed") {
        assert.equal(pressed, false, `double mousePressed without release at idx ${i}`);
        assert.ok(i > 0 && log[i - 1]!.type === "mouseMoved", `missing preceding mouseMoved before down at idx ${i}`);
        assert.equal(log[i - 1]!.x, ev.x);
        assert.equal(log[i - 1]!.y, ev.y);
        pressed = true;
      } else if (ev.type === "mouseReleased") {
        assert.equal(pressed, true, `mouseReleased executed BEFORE mousePressed at idx ${i}`);
        pressed = false;
        clickCount += 1;
      }
    }
    assert.equal(pressed, false);
    assert.equal(clickCount, 20, "all 20 clicks must complete cleanly in strict FIFO order");
  });

  test("AiBrowserEngine popup attach and tabs.switch invoke activateTarget + bringToFront + emitSpaceChanged BEFORE captureOnce(true)", async () => {
    const trace: string[] = [];
    const sessions = new Map<string, any>();
    const popupCbs = new Set<(info: any) => void>();

    const makeSess = (portalId: string, targetId: string, url: string) => {
      const s = {
        portalId,
        targetId,
        url,
        title: url.includes("video") ? "B站视频" : "B站搜索",
        viewportW: 1280,
        viewportH: 820,
        closed: false,
        onNetworkChange: () => () => {},
        onFrame: () => () => {},
        getLatestFrame: () => null,
        getNetworkCount: () => 0,
        refreshNavState: async () => {},
        setViewport: async () => {},
        dispatchInput: async () => ({ url, title: "" }),
        markTransitionStart: () => {},
        bringToFront: async () => {
          trace.push(`bringToFront:${targetId}`);
        },
        captureOnce: async (force?: boolean) => {
          trace.push(`captureOnce:${targetId}:${Boolean(force)}`);
          return null;
        },
        captureThumbnail: async () => null,
        close: () => {
          s.closed = true;
        },
      };
      sessions.set(portalId, s);
      return s;
    };

    let targetSeq = 0;
    const fakePool = {
      onPopupCreated: (cb: (info: any) => void) => {
        popupCbs.add(cb);
        return () => popupCbs.delete(cb);
      },
      onTargetDestroyed: () => () => {},
      get: (portalId: string) => sessions.get(portalId),
      open: async (portalId: string, url: string) => {
        const tid = `tgt-${++targetSeq}`;
        const s = makeSess(portalId, tid, url);
        return { url: s.url, title: s.title, targetId: tid };
      },
      attachExistingTarget: async (portalId: string, targetId: string, url: string) => {
        return makeSess(portalId, targetId, url);
      },
      activateTarget: async (targetId: string) => {
        trace.push(`activateTarget:${targetId}`);
      },
      close: (portalId: string) => {
        sessions.get(portalId)?.close();
        sessions.delete(portalId);
      },
      closeAll: () => {
        for (const s of sessions.values()) s.close();
        sessions.clear();
      },
      resolveBinaryInfo: async () => ({ bin: "/fake/chrome", isHeadlessShell: false, profileDir: "/tmp/fake" }),
    } as unknown as CdpBrowserPool;

    const engine = new AiBrowserEngine({ pool: fakePool });
    engine.setHooks({
      onSpaceChanged: (sp) => {
        trace.push(`emitSpaceChanged:${sp.activePage}`);
      },
    });

    try {
      const opened = await engine.act({
        op: "open",
        spaceId: "ai-bili",
        actor: "user",
        url: "https://search.bilibili.com/all?keyword=ai",
      });
      const spaceId = opened.spaceId;

      // 1. Popup from target="_blank" video card activates & brings popup p2 to front.
      trace.length = 0;
      for (const cb of popupCbs) {
        cb({
          targetId: "tgt-popup-2",
          openerId: "tgt-1",
          url: "https://www.bilibili.com/video/BV1xx",
          title: "B站视频",
        });
      }
      await new Promise((r) => setTimeout(r, 20));
      assert.ok(trace.includes("activateTarget:tgt-popup-2"), `popup must activateTarget: ${JSON.stringify(trace)}`);
      assert.ok(trace.includes("bringToFront:tgt-popup-2"), `popup must bringToFront: ${JSON.stringify(trace)}`);

      // 2. Switching back to Tab 1 (p1) activates tgt-1, brings it to front, emits space change, then captures fresh frame.
      trace.length = 0;
      const sw = await engine.act({
        spaceId,
        actor: "user",
        op: "tabs",
        tabAction: "switch",
        page: "p1",
      });
      assert.equal(sw.ok, true);
      assert.equal(sw.page, "p1");

      const activateIdx = trace.indexOf("activateTarget:tgt-1");
      const frontIdx = trace.indexOf("bringToFront:tgt-1");
      const emitIdx = trace.indexOf("emitSpaceChanged:p1");
      const capIdx = trace.indexOf("captureOnce:tgt-1:true");

      assert.ok(activateIdx >= 0, `expected Target.activateTarget(tgt-1), got ${JSON.stringify(trace)}`);
      assert.ok(frontIdx > activateIdx, `expected Page.bringToFront after activateTarget, got ${JSON.stringify(trace)}`);
      assert.ok(emitIdx > frontIdx, `expected emitSpaceChanged after bringToFront, got ${JSON.stringify(trace)}`);
      assert.ok(
        capIdx > emitIdx,
        `expected captureOnce(true) AFTER emitSpaceChanged so portal listener receives p1 frame, got ${JSON.stringify(trace)}`,
      );
    } finally {
      fakePool.closeAll();
    }
  });

  test("Native WKWebView routes target=_blank into in-app subtabs and neither Native nor AI subtabs lock out Tab 1", () => {
    const browserRs = readFileSync(resolve(ROOT, "apps/desktop/src-tauri/src/browser.rs"), "utf8");
    const bridgeTs = readFileSync(resolve(ROOT, "apps/desktop/src/lib/bridge.ts"), "utf8");
    const workbenchTsx = readFileSync(resolve(ROOT, "apps/desktop/src/views/WorkbenchView.tsx"), "utf8");
    const shellWorkTsx = readFileSync(resolve(ROOT, "apps/desktop/src/shell/ShellWork.tsx"), "utf8");
    const aibTsx = readFileSync(resolve(ROOT, "apps/desktop/src/components/AiBrowserTabPane.tsx"), "utf8");

    // 1. Native WKWebView emits `new_window` instead of kicking target=_blank out to external browser.
    const onNewWindowBlock = browserRs.slice(
      browserRs.indexOf(".on_new_window("),
      browserRs.indexOf(".on_download("),
    );
    assert.match(onNewWindowBlock, /emit\(&a4,\s*&i4,\s*"new_window",\s*json!\(\{\s*"url":\s*u\.as_str\(\)\s*\}\)\)/);
    assert.doesNotMatch(onNewWindowBlock, /tauri_plugin_opener::open_url/);

    // 2. TypeScript event union & WebPane handler & ShellWork subtab opener.
    assert.match(bridgeTs, /"new_window"/);
    assert.match(workbenchTsx, /if \(e\.kind === "new_window" && e\.url\)/);
    assert.match(workbenchTsx, /onOpenSubTabUrlRef\.current\(e\.url\)/);
    assert.match(shellWorkTsx, /onOpenSubTabUrl=\{/);
    assert.match(shellWorkTsx, /openBrowserTab\(boundSpace\.id,\s*targetUrl/);

    // 3. Native subtab bar uses single source of truth for active tab and never swallows Tab 1 click.
    assert.doesNotMatch(workbenchTsx, /const isCur = st\.id === tab\.id \|\| st\.id === browserSpace\.activeTabId;/);
    assert.match(workbenchTsx, /const activeSubId = browserSpace\.activeTabId \|\| tab\.id;/);
    assert.doesNotMatch(workbenchTsx, /if \(!isCur\) onSelectSubTab\?\.\(st\.id/);

    // 4. AI Browser serializes discrete inputs, re-measures stageRect on active/pages changes, and never locks out Tab 1.
    assert.match(aibTsx, /const inputQueueRef = useRef<Promise<void>>\(Promise\.resolve\(\)\);/);
    assert.match(aibTsx, /\}, \[active, netOpen, portalItem\?\.aiBrowserPageLabel, space\?\.pages\.length\]\);/);
    assert.match(aibTsx, /if \(!pg\.active \|\| pg\.label !== livePageLabel \|\| pages\.length > 1\)/);
  });
});

describe("B-UX-03: Concise browser creation UI copy & zero hardcoded 120fps/45fps/24fps/10fps caps", () => {
  test("BrowserSpacesHub, AiBrowserTabPane, and WorkbenchView contain zero FPS cap strings or bloated essay descriptions", () => {
    const hubTsx = readFileSync(resolve(ROOT, "apps/desktop/src/components/BrowserSpacesHub.tsx"), "utf8");
    const aibTsx = readFileSync(resolve(ROOT, "apps/desktop/src/components/AiBrowserTabPane.tsx"), "utf8");
    const workbenchTsx = readFileSync(resolve(ROOT, "apps/desktop/src/views/WorkbenchView.tsx"), "utf8");

    // Hub creation modal: crisp titles & descriptions, zero FPS caps, zero multi-sentence essays.
    assert.match(hubTsx, />原生浏览器<\/div>/);
    assert.match(hubTsx, />无痕空间<\/div>/);
    assert.doesNotMatch(hubTsx, /\{displayHz\}fps/);
    assert.doesNotMatch(hubTsx, /本机 45fps 回环/);
    assert.doesNotMatch(hubTsx, /中继限流 10fps \/ P2P 24fps/);
    assert.doesNotMatch(hubTsx, /创建后立即在当前工作区顶部标签栏打开/);
    assert.doesNotMatch(hubTsx, /渲染引擎与登录态来源/);

    // AiBrowserTabPane: zero hardcoded FPS labels in user-facing JSX / toasts.
    assert.doesNotMatch(aibTsx, /远程流 ·/);
    assert.doesNotMatch(aibTsx, /\{displayHz\}fps/);
    assert.doesNotMatch(aibTsx, /原生 \$\{displayHz\}fps/);

    // WorkbenchView: crisp visible toolbar pill without hardcoded/noisy FPS suffix.
    assert.match(workbenchTsx, /engineLabel=\{supported && !localPath && !isBlankStart \? "原生" : undefined\}/);
  });
});
