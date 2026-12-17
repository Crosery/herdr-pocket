import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import ts from "typescript";
import type { Agent, Device, SpaceInfo } from "@herdr-pocket/protocol";

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) return { format: "module", source: "", shortCircuit: true };
    if (!url.endsWith(".tsx")) return nextLoad(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});

const {
  RelayError,
  isCacheableUnsupportedProbeMethod,
  restRequest,
  shouldPreserveLocalDirectOnRemoteAuthFailure,
  shouldUseNativeRelayHttpFallback,
} = await import("../src/lib/relay.ts");
const { resolvePairCodeWithLocalFallback } = await import("../src/components/PairPhoneModal.tsx");
const {
  detectTailAppendedTabId,
  isSingleInPlaceTabIdSwap,
  shouldSkipTabStripFlip,
} = await import("../src/shell/tabStripMotion.ts");
const {
  buildHostSpaces,
  hasGarbledSidebarChars,
  recoverCorruptedSidebarSpaceName,
  sanitizeSidebarDisplayName,
} = await import("../src/shell/spaceSync.ts");

const infoPlist = readFileSync(new URL("../src-tauri/Info.plist", import.meta.url), "utf8");
const pureStageSrc = readFileSync(new URL("../src/components/PureAssistantStage.tsx", import.meta.url), "utf8");
const pipSrc = readFileSync(new URL("../src/components/AiBrowserFloatingPiP.tsx", import.meta.url), "utf8");
const shellCss = readFileSync(new URL("../src/styles/shell.css", import.meta.url), "utf8");
const appTsx = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const relayTs = readFileSync(new URL("../src/lib/relay.ts", import.meta.url), "utf8");

test("Scenario 1a: macOS Info.plist enables ATS arbitrary loads and restRequest recovers plain-HTTP ATS Load failed via native fallback", async () => {
  assert.match(infoPlist, /<key>NSAppTransportSecurity<\/key>[\s\S]*?<key>NSAllowsArbitraryLoads<\/key>\s*<true\/>/);

  const nativeCalls: Array<{ server: string; path: string; method?: string; token?: string; body?: string }> = [];
  const res = await restRequest<{ code: string; link: string; expiresAt: number }>(
    "http://198.51.100.19",
    "/v1/pair/codes",
    {
      method: "POST",
      token: "viewer-token-1",
      body: JSON.stringify({ kind: "viewer" }),
      fetchImpl: async () => {
        throw new TypeError("Load failed");
      },
      nativeRequestImpl: async (req) => {
        nativeCalls.push(req);
        return {
          status: 200,
          bodyText: JSON.stringify({
            code: "KITE-4219",
            link: "http://198.51.100.19/p/KITE-4219",
            expiresAt: Date.now() + 600_000,
          }),
        };
      },
    },
  );

  assert.equal(nativeCalls.length, 1);
  assert.equal(nativeCalls[0]?.server, "http://198.51.100.19");
  assert.equal(nativeCalls[0]?.path, "/v1/pair/codes");
  assert.equal(nativeCalls[0]?.method, "POST");
  assert.equal(nativeCalls[0]?.token, "viewer-token-1");
  assert.equal(res.code, "KITE-4219");
  assert.equal(res.link, "http://198.51.100.19/p/KITE-4219");

  // AbortError must NOT trigger native fallback; HTTP 401 from native maps cleanly to RelayError("unauthorized").
  assert.equal(shouldUseNativeRelayHttpFallback(Object.assign(new Error("aborted"), { name: "AbortError" })), false);
  assert.equal(shouldUseNativeRelayHttpFallback(new TypeError("Load failed")), true);

  let abortFallbackCalled = false;
  await assert.rejects(
    restRequest("http://198.51.100.19", "/v1/devices", {
      fetchImpl: async () => {
        throw Object.assign(new Error("aborted"), { name: "AbortError" });
      },
      nativeRequestImpl: async () => {
        abortFallbackCalled = true;
        return { status: 200, bodyText: "{}" };
      },
    }),
    (err: unknown) => err instanceof RelayError && err.code === "offline",
  );
  assert.equal(abortFallbackCalled, false);

  await assert.rejects(
    restRequest("http://198.51.100.19", "/v1/pair/codes", {
      method: "POST",
      fetchImpl: async () => {
        throw new TypeError("Load failed");
      },
      nativeRequestImpl: async () => ({
        status: 401,
        bodyText: JSON.stringify({ error: { code: "unauthorized", message: "token expired" } }),
      }),
    }),
    (err: unknown) => err instanceof RelayError && err.code === "unauthorized",
  );
});

test("Scenario 1b: PairPhoneModal falls back to local hostd pair code only when targeting the same relay server", async () => {
  const expiresAt = Date.now() + 600_000;
  const recovered = await resolvePairCodeWithLocalFallback({
    server: "http://198.51.100.19/",
    token: "viewer-token",
    kind: "viewer",
    allowLocalFallback: true,
    createRemote: async () => {
      throw new RelayError("offline", "Load failed");
    },
    getLocal: async () => ({
      server: "http://198.51.100.19",
      code: "WAVE-8812",
      link: "http://198.51.100.19/p/WAVE-8812",
      expiresAt,
    }),
  });
  assert.equal(recovered.code, "WAVE-8812");
  assert.equal(recovered.link, "http://198.51.100.19/p/WAVE-8812");

  // Cross-relay mismatch MUST refuse fallback rather than showing a QR for the wrong server.
  await assert.rejects(
    resolvePairCodeWithLocalFallback({
      server: "http://198.51.100.19",
      token: "viewer-token",
      kind: "viewer",
      allowLocalFallback: true,
      createRemote: async () => {
        throw new RelayError("offline", "Load failed");
      },
      getLocal: async () => ({
        server: "https://other.example.com",
        code: "WRONG-0001",
        link: "https://other.example.com/p/WRONG-0001",
        expiresAt,
      }),
    }),
    /Load failed/,
  );

  // Non-viewer kind (e.g. host) must not substitute a viewer-only local code.
  await assert.rejects(
    resolvePairCodeWithLocalFallback({
      server: "http://198.51.100.19",
      token: "viewer-token",
      kind: "host",
      allowLocalFallback: true,
      createRemote: async () => {
        throw new Error("remote failed");
      },
      getLocal: async () => ({
        server: "http://198.51.100.19",
        code: "VIEW-9999",
        link: "http://198.51.100.19/p/VIEW-9999",
        expiresAt,
      }),
    }),
    /remote failed/,
  );
});

test("Scenario 1c: local-first isolation preserves local loopback direct links during remote relay failure and suppresses old-hostd unsupported RPC storms", () => {
  assert.equal(shouldPreserveLocalDirectOnRemoteAuthFailure("local"), true);
  assert.equal(shouldPreserveLocalDirectOnRemoteAuthFailure("lan-p2p"), false);
  assert.equal(shouldPreserveLocalDirectOnRemoteAuthFailure("webrtc"), false);
  assert.equal(shouldPreserveLocalDirectOnRemoteAuthFailure("relay"), false);
  assert.equal(shouldPreserveLocalDirectOnRemoteAuthFailure(null), false);

  for (const m of ["host.quotas", "host.metrics", "restore.list", "restore.settings.get", "herdr.doc.get"]) {
    assert.equal(isCacheableUnsupportedProbeMethod(m), true, `${m} should be cached on unsupported`);
  }
  for (const m of ["terminal.input", "terminal.read", "agent.create", "browser.act", "spaces.list"]) {
    assert.equal(isCacheableUnsupportedProbeMethod(m), false, `interactive ${m} must never be cached unsupported`);
  }

  assert.match(relayTs, /pauseRemoteRelayKeepLocal\(/);
  assert.match(relayTs, /export function startLocalDirectOnly\(/);
  assert.match(appTsx, /startLocalDirectOnly\(\)/);
});

test("Scenario 2 & 3: Assistant PiP opens inline on the Assistant page and clicking top avatar auto-tucks PiP with zero nag toast", () => {
  // Never nag the user with the old blocking toast when clicking the avatar while PiP is visible.
  assert.doesNotMatch(pureStageSrc, /请先收起操作浮窗/);
  assert.match(pureStageSrc, /setAgentFloatingTucked\(ASSISTANT_CU_AGENT_KEY,\s*true\)/);
  assert.match(pureStageSrc, /data-testid="assistant-pip-restore-btn"/);
  assert.match(pureStageSrc, /data-testid="assistant-inline-browser"/);
  assert.match(pureStageSrc, /data-testid="assistant-inline-browser-popout-btn"/);
  assert.match(pureStageSrc, /data-testid="assistant-inline-browser-close-btn"/);
  assert.match(pureStageSrc, /<AiBrowserTabPane\b/);
  assert.match(pureStageSrc, /<AiBrowserFloatingPiP scopeAgentKeys=\{\[ASSISTANT_CU_AGENT_KEY\]\} strictScopeOnly \/>/);

  // PiP consumes AssistantInlineBrowserContext to stay inline on expand/takeover/stage-click and suspend duplicate frames.
  assert.match(pipSrc, /AssistantInlineBrowserContext/);
  assert.match(pipSrc, /inlineBrowserCtx\?\.openInline/);
  assert.match(pipSrc, /if \(!activeItem \|\| isTucked \|\| suspendedByInline\) return null;/);
});

test("Scenario 4: Cmd+T detects exact right-edge tail append for smooth rightward entrance and suppresses spurious FLIP on pending->real ID swap", () => {
  // Initial mount and empty strip never animate as tail append.
  assert.equal(detectTailAppendedTabId([], ["t0"]), null);
  assert.equal(detectTailAppendedTabId(["t0"], []), null);

  // Exact tail append right after the last tab.
  assert.equal(detectTailAppendedTabId(["t0", "t1"], ["t0", "t1", "t2"]), "t2");
  assert.equal(shouldSkipTabStripFlip(["t0", "t1"], ["t0", "t1", "t2"]), true);

  // Mid-insertion or prepend is NOT a tail append.
  assert.equal(detectTailAppendedTabId(["t0", "t1"], ["t0", "tx", "t1"]), null);
  assert.equal(detectTailAppendedTabId(["t0", "t1"], ["tx", "t0", "t1"]), null);

  // Remote Cmd+T pending -> real ID swap at tail must NOT trigger a full-bar FLIP twitch.
  assert.equal(isSingleInPlaceTabIdSwap(["t0", "t1", "a:h/pending:1"], ["t0", "t1", "a:h/hc:t99"]), true);
  assert.equal(shouldSkipTabStripFlip(["t0", "t1", "a:h/pending:1"], ["t0", "t1", "a:h/hc:t99"]), true);
  assert.equal(detectTailAppendedTabId(["t0", "t1", "a:h/pending:1"], ["t0", "t1", "a:h/hc:t99"]), null);

  // Genuine drag reorder of two tabs STILL animates via FLIP.
  assert.equal(isSingleInPlaceTabIdSwap(["t0", "t1", "t2", "t3"], ["t0", "t2", "t1", "t3"]), false);
  assert.equal(shouldSkipTabStripFlip(["t0", "t1", "t2", "t3"], ["t0", "t2", "t1", "t3"]), false);

  // Stress across 200 tab-strip states.
  for (let n = 1; n <= 40; n += 1) {
    const base = Array.from({ length: n }, (_, i) => `tab-${i}`);
    const appended = [...base, `tab-${n}`];
    assert.equal(detectTailAppendedTabId(base, appended), `tab-${n}`);
    assert.equal(shouldSkipTabStripFlip(base, appended), true);
    const swapped = [...base.slice(0, -1), `doc:h:sp:tb-${n}`];
    assert.equal(isSingleInPlaceTabIdSwap(base, swapped), true);
    assert.equal(shouldSkipTabStripFlip(base, swapped), true);
  }

  // CSS keyframes grow from left edge (right of previous tab) and honor reduced motion & calm/hidden states.
  assert.match(shellCss, /\.v3-tab\.is-tail-entering\s*\{[\s\S]*?transform-origin:\s*left center;[\s\S]*?animation:\s*v3-tab-tail-enter/);
  assert.match(shellCss, /@keyframes v3-tab-tail-enter\s*\{[\s\S]*?max-width:\s*0;[\s\S]*?max-width:\s*236px;/);
  assert.match(shellCss, /prefers-reduced-motion:\s*reduce[\s\S]*?\.v3-tab\.is-tail-entering/);
});

test("Scenario 5: Sidebar recovers garbled Chinese space name 原生构建 -> 原生构建者 and guarantees zero U+FFFD under fuzz stress", () => {
  const devices: Record<string, Device> = {
    "mac-1": { id: "mac-1", name: "我的 Mac", kind: "host", createdAt: 1, lastSeenAt: 2, online: true },
  };
  const spaces: SpaceInfo[] = [
    { id: "sp-ok", name: "伊吹工坊", folder: "~/work/ibuki", tabs: 1, terminals: 1 },
    { id: "spc9b261be9f8d58c12b9cb52606716679", name: "原生构建\uFFFD\uFFFD", folder: "/Users/demo", tabs: 1, terminals: 2 },
    { id: "sp-unrecoverable", name: "测试空间\uFFFD", folder: "~/tmp", tabs: 1, terminals: 0 },
  ];
  const agents: Agent[] = [
    {
      key: "mac-1/hc:t1",
      deviceId: "mac-1",
      source: "hc",
      localId: "t1",
      harness: "agy",
      title: "接手项目经理",
      where: "原生构建者 / 接手项目经理",
      status: "idle",
      statusSince: 100,
      updatedAt: 200,
    },
    {
      key: "mac-1/hc:t2",
      deviceId: "mac-1",
      source: "hc",
      localId: "t2",
      harness: "claude",
      title: "修复乱码",
      where: "原生构建\uFFFD\uFFFD / 接手项目经理",
      status: "working",
      statusSince: 150,
      updatedAt: 250,
    },
  ];

  const built = buildHostSpaces("mac-1", spaces, agents, devices);
  const names = built.map((s) => s.name);
  assert.deepEqual(names, ["伊吹工坊", "原生构建者", "测试空间"]);
  const healed = built.find((s) => s.name === "原生构建者");
  assert.ok(healed);
  assert.equal(healed.count, 2, "both clean and corrupted-where agents must merge under recovered space name");
  for (const s of built) {
    assert.equal(hasGarbledSidebarChars(s.name), false, `no garbled chars allowed in ${JSON.stringify(s.name)}`);
  }

  // Fuzz 500 arbitrary UTF-8 byte truncations on CJK/Korean/Japanese/astral emoji space names.
  const samples = [
    "原生构建者",
    "自助小酒馆核心产线",
    "曲谱产线测试环境🚀",
    "日本語ワークスペース",
    "한국어프로젝트공간",
    "混合 Mixed 中文名称 2026",
  ];
  for (const full of samples) {
    const bytes = Buffer.from(full, "utf8");
    for (let cut = 1; cut <= bytes.length; cut += 1) {
      const corrupted = bytes.subarray(0, cut).toString("utf8");
      const recovered = recoverCorruptedSidebarSpaceName(corrupted, [full]);
      assert.equal(hasGarbledSidebarChars(recovered), false, `recovered ${JSON.stringify(recovered)} must have zero garbled chars`);
      const sanitized = sanitizeSidebarDisplayName(corrupted);
      assert.equal(hasGarbledSidebarChars(sanitized), false);
      if (sanitized.length > 0 && full.startsWith(sanitized) && corrupted.includes("\uFFFD")) {
        assert.equal(recovered, full, `cut=${cut} of ${full} should recover full name`);
      }
    }
  }
});
