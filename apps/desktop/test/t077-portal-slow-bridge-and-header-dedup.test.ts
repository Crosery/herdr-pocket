import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  PORTAL_LIVE_STREAM_RPC_GRACE_MS,
  PORTAL_RESUBSCRIBE_COOLDOWN_MS,
  shouldAllowPortalResubscribe,
  shouldRunPortalRpcFallbackPoll,
} from "../src/lib/portalStageResilience.ts";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(THIS_DIR, "..");
const PROTO_URL = pathToFileURL(path.resolve(DESKTOP_ROOT, "../../packages/protocol/src/index.ts")).href;
const req = createRequire(path.resolve(DESKTOP_ROOT, "package.json"));
const ts = req("typescript") as typeof import("typescript");

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") return nextResolve(PROTO_URL, context);
    if ((specifier.startsWith("./") || specifier.startsWith("../")) && !/\.[a-z0-9]+$/i.test(specifier) && context.parentURL?.startsWith("file://")) {
      const base = new URL(specifier, context.parentURL);
      for (const ext of [".ts", ".tsx"]) {
        const candidate = new URL(base.href + ext);
        if (existsSync(fileURLToPath(candidate))) return nextResolve(candidate.href, context);
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith("file://") && url.endsWith(".tsx")) {
      const src = readFileSync(fileURLToPath(url), "utf8");
      const out = ts.transpileModule(src, {
        fileName: fileURLToPath(url),
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
      });
      return { format: "module", shortCircuit: true, source: out.outputText };
    }
    if (url.endsWith(".css")) return { format: "module", shortCircuit: true, source: "export default '';" };
    return nextLoad(url, context);
  },
});

const { PortalCuOwnershipBar } = await import("../src/components/PortalCuOwnershipBar.tsx");

test("T-077 Desktop SlowBridge 1: live stream suppresses parallel rpc portal.frame during slow first-frame grace, preserves static screen silence, and throttles resubscribe storms", () => {
  const t0 = 10_000;
  // 1) Open live stream waiting for slow-bridge Frame #1: MUST NOT fire competing rpc portal.frame at 350ms, 1500ms, or 4000ms
  assert.equal(
    shouldRunPortalRpcFallbackPoll({ streamLive: true, hasFrame: false, lastStreamActivityAt: 0, subscribedAt: t0, now: t0 + 350 }),
    false,
  );
  assert.equal(
    shouldRunPortalRpcFallbackPoll({ streamLive: true, hasFrame: false, lastStreamActivityAt: 0, subscribedAt: t0, now: t0 + 1_500 }),
    false,
  );
  assert.equal(
    shouldRunPortalRpcFallbackPoll({ streamLive: true, hasFrame: false, lastStreamActivityAt: 0, subscribedAt: t0, now: t0 + PORTAL_LIVE_STREAM_RPC_GRACE_MS - 1 }),
    false,
  );
  // Once grace expires with zero stream activity, allow recovery RPC fallback
  assert.equal(
    shouldRunPortalRpcFallbackPoll({ streamLive: true, hasFrame: false, lastStreamActivityAt: 0, subscribedAt: t0, now: t0 + PORTAL_LIVE_STREAM_RPC_GRACE_MS }),
    true,
  );
  // If live stream failed/errored, allow immediate RPC fallback
  assert.equal(
    shouldRunPortalRpcFallbackPoll({ streamLive: false, hasFrame: false, lastStreamActivityAt: 0, subscribedAt: t0, now: t0 + 350 }),
    true,
  );
  // 2) Healthy static screen with live heartbeat/pulse: MUST stay quiet without redundant polling
  assert.equal(
    shouldRunPortalRpcFallbackPoll({ streamLive: true, hasFrame: true, lastStreamActivityAt: t0 + 12_000, subscribedAt: t0, now: t0 + 13_500 }),
    false,
  );
  // 3) Resubscribe storm cooldown: identical rapid resubscribes within 2500ms are suppressed
  assert.equal(
    shouldAllowPortalResubscribe({ lastAttachAt: t0, prevVideoDisabled: true, nextVideoDisabled: true, now: t0 + 1_200 }),
    false,
  );
  assert.equal(
    shouldAllowPortalResubscribe({ lastAttachAt: t0, prevVideoDisabled: true, nextVideoDisabled: true, now: t0 + PORTAL_RESUBSCRIBE_COOLDOWN_MS }),
    true,
  );
  // Explicit codec downgrade (false -> true) bypasses cooldown
  assert.equal(
    shouldAllowPortalResubscribe({ lastAttachAt: t0, prevVideoDisabled: false, nextVideoDisabled: true, now: t0 + 500 }),
    true,
  );
});

test("T-077 Desktop HeaderDedup 2: PortalCuOwnershipBar removes duplicate mode/targetApp pills when hideRedundantIdentity=true and moves external attribution out of main action row into info icon popover", () => {
  const cu = {
    sessionId: "cu-qa",
    platform: "macos" as const,
    mode: "background" as const,
    ownership: "agentWorking" as const,
    targetApp: "预览画布",
    upstreamVersion: "0.9.5",
    upstreamRepoUrl: "https://github.com/Daily-AC/opencu",
  };

  // In PortalViewerModal (where Row 1 tab chip already shows "预览画布 · macOS 后台"):
  const modalBarHtml = renderToStaticMarkup(
    React.createElement(PortalCuOwnershipBar, {
      cu,
      testIdPrefix: "portal-modal",
      busy: false,
      isLocalPhysicalWindow: false,
      controlMode: "view",
      hideRedundantIdentity: true,
      attributionLabel: "Daily-AC/opencu · MIT",
      onToggleLocalPassthrough: () => {},
      onAction: () => {},
    }),
  );
  // Main status + primary actions present
  assert.match(modalBarHtml, /AI 操作中/);
  assert.match(modalBarHtml, /接管/);
  assert.match(modalBarHtml, /停止/);
  // Duplicate app name and duplicate mode pill MUST NOT appear in Row 3
  assert.doesNotMatch(modalBarHtml, /预览画布/);
  assert.doesNotMatch(modalBarHtml, /macOS 后台/);
  // External attribution MUST NOT occupy visible text on the main action row; tucked into info button popover trigger
  assert.doesNotMatch(modalBarHtml, />Daily-AC\/opencu · MIT</);
  assert.match(modalBarHtml, /data-testid="portal-modal-cu-info-btn"/);
  assert.match(modalBarHtml, /aria-label="关于开源驱动来源"/);
  assert.match(modalBarHtml, /Daily-AC\/opencu · MIT/);

  // Standalone mode (hideRedundantIdentity=false default) keeps mode & targetApp visible
  const standaloneHtml = renderToStaticMarkup(
    React.createElement(PortalCuOwnershipBar, {
      cu,
      testIdPrefix: "portal-tab",
      busy: false,
      isLocalPhysicalWindow: false,
      controlMode: "view",
      onToggleLocalPassthrough: () => {},
      onAction: () => {},
    }),
  );
  assert.match(standaloneHtml, /macOS 后台/);
  assert.match(standaloneHtml, /预览画布/);
});

test("T-077 Desktop CaptureStall 3: dual-control distinguishes 8400ms hung capture (visible stall banner, honest status pill, blind-click blocked, zero storm, auto-recovery) from true static idle", async () => {
  const { PORTAL_CAPTURE_STALLED_COPY, PortalFreezeWatch } = await import("../src/lib/portalFreezeWatch.ts");
  const { evaluatePortalUserInputGate, formatPortalCompactStatusPill } = await import("../src/lib/portalStageResilience.ts");

  // Control A: 8400ms hung capture with continuous 400ms non-idle heartbeats & captureStalled pulses
  let rebuildsA = 0;
  let lastBannerA: { title: string; captureStalled?: boolean } | null = null;
  const fwStall = new PortalFreezeWatch({
    portalId: "ptl-stall-desk",
    nowMs: 5_000,
    callbacks: {
      onBannerChange: (b) => { lastBannerA = b; },
      onRebuildSurface: () => { rebuildsA += 1; },
    },
  });
  fwStall.recordRenderedFrame(5_000); // Frame #1 painted

  for (let elapsed = 400; elapsed <= 8_400; elapsed += 400) {
    const t = 5_000 + elapsed;
    const stalled = elapsed >= 1_600;
    fwStall.recordHeartbeat(t, stalled ? { idle: false, captureStalled: true, captureStalledMs: elapsed } : { idle: true });
    if (elapsed % 1_000 === 0 || elapsed === 1_600) {
      fwStall.recordPulse({
        kind: "portal_pulse",
        portalId: "ptl-stall-desk",
        encoderFrames: 1,
        inputSeq: 0,
        mode: "hd60",
        captureHealthy: !stalled,
        captureStalled: stalled,
        ...(stalled ? { captureStalledMs: elapsed } : {}),
        at: t,
      }, t);
    }
    fwStall.evaluate(t);
  }

  // Must surface clear truthful natural-Chinese stall banner despite continuous heartbeats/pulses!
  assert.ok(lastBannerA, "8400ms hung capture MUST show visible stall banner instead of staying silent");
  assert.equal((lastBannerA as { title: string }).title, PORTAL_CAPTURE_STALLED_COPY.title);
  assert.equal(PORTAL_CAPTURE_STALLED_COPY.title, "画面没更新，正在恢复…");
  assert.doesNotMatch(PORTAL_CAPTURE_STALLED_COPY.title + PORTAL_CAPTURE_STALLED_COPY.detail, /远端采集|远端/);
  assert.equal((lastBannerA as { captureStalled?: boolean }).captureStalled, true);
  // Zero rebuild storm while host reports capture already in flight
  assert.equal(rebuildsA, 0, "Host-reported capture stall after first paint must NOT trigger destructive rebuild storm");
  // Topbar status pill must NOT masquerade as "就绪" or use engineering jargon "远端采集"
  const stalledPill = formatPortalCompactStatusPill({
    transportLabel: "本机直连",
    fps: 0,
    rttMs: 8,
    hasFrame: true,
    heartbeat: { idle: false, captureStalled: true },
  });
  assert.equal(stalledPill, "本机直连 · 画面未更新 · 8ms");
  assert.doesNotMatch(stalledPill, /就绪|远端采集|采集停滞/);
  // Stale-frame blind clicks strictly blocked while capture is stalled
  assert.deepEqual(
    evaluatePortalUserInputGate({ hasPaintedCurrentSurface: true, rebuildingSurface: false, hasStreamError: false, captureStalled: true }),
    { allow: false, reason: "capture_stalled" },
  );

  // Recovery: capture returns & new frame paints -> banner clears & interaction resumes immediately
  fwStall.recordRenderedFrame(14_700);
  assert.equal(fwStall.banner, null, "Banner must clear immediately when fresh frame paints");
  assert.equal(
    formatPortalCompactStatusPill({ transportLabel: "本机直连", fps: 12, rttMs: 8, hasFrame: true, heartbeat: { idle: true } }),
    "本机直连 · 12fps · 8ms",
  );
  assert.deepEqual(
    evaluatePortalUserInputGate({ hasPaintedCurrentSurface: true, rebuildingSurface: false, hasStreamError: false, captureStalled: false }),
    { allow: true },
  );

  // Control B: genuine static screen over 15s (confirmed idle:true + captureHealthy:true) -> 0 banners, 0 rebuilds, pill shows 就绪, interaction allowed
  let rebuildsB = 0;
  let bannersB = 0;
  const fwStatic = new PortalFreezeWatch({
    portalId: "ptl-static-desk",
    nowMs: 20_000,
    callbacks: {
      onBannerChange: (b) => { if (b) bannersB += 1; },
      onRebuildSurface: () => { rebuildsB += 1; },
    },
  });
  fwStatic.recordRenderedFrame(20_000);
  for (let sec = 1; sec <= 15; sec += 1) {
    const t = 20_000 + sec * 1_000;
    fwStatic.recordHeartbeat(t, { idle: true });
    fwStatic.recordPulse({
      kind: "portal_pulse",
      portalId: "ptl-static-desk",
      encoderFrames: 1,
      inputSeq: 0,
      mode: "sharp_hold",
      captureHealthy: true,
      captureStalled: false,
      at: t,
    }, t);
    const res = fwStatic.evaluate(t);
    assert.equal(res.cause, null, `Genuine static screen at ${sec}s must never false-trigger freeze`);
  }
  assert.equal(bannersB, 0);
  assert.equal(rebuildsB, 0);
  assert.equal(
    formatPortalCompactStatusPill({ transportLabel: "本机直连", fps: 0, rttMs: 4, hasFrame: true, heartbeat: { idle: true } }),
    "本机直连 · 就绪 · 4ms",
  );
});

test("T-077 Desktop PipPolish 4: PiP deduplicates targetApp from subrow and renders non-occluding docked stall strip", async () => {
  const { resolvePipSecondaryMetaText } = await import("../src/lib/portalStageResilience.ts");
  const { PORTAL_CAPTURE_STALLED_COPY } = await import("../src/lib/portalFreezeWatch.ts");
  const { PortalFreezeNotice } = await import("../src/components/PortalFreezeNotice.tsx");

  // 1) Duplicate targetApp or modeLabel MUST NOT repeat on PiP Row 2
  assert.equal(
    resolvePipSecondaryMetaText({ displayTitle: "预览画布", modeLabel: "macOS 后台", targetApp: "预览画布" }),
    null,
  );
  assert.equal(
    resolvePipSecondaryMetaText({ displayTitle: "预览画布", modeLabel: "macOS 后台", targetApp: "预览画布", statusText: "macOS 后台" }),
    null,
  );
  // Distinct helpful progress text still surfaces cleanly
  assert.equal(
    resolvePipSecondaryMetaText({ displayTitle: "预览画布", modeLabel: "macOS 后台", targetApp: "预览画布", statusText: "正在滚动页面" }),
    "正在滚动页面",
  );

  // 2) Docked PortalFreezeNotice (compact bottom & standard top) uses natural copy with zero "远端采集"
  const banner = {
    cause: "quiet" as const,
    title: PORTAL_CAPTURE_STALLED_COPY.title,
    detail: PORTAL_CAPTURE_STALLED_COPY.detail,
    stalledMs: 4_200,
    surfaceEpoch: 0,
    captureStalled: true,
  };
  const compactHtml = renderToStaticMarkup(
    React.createElement(PortalFreezeNotice, { banner, stageWidth: 320, stageHeight: 200, placement: "bottom", onReconnect: () => {} }),
  );
  assert.match(compactHtml, /data-layout="compact"/);
  assert.match(compactHtml, /data-placement="bottom"/);
  assert.match(compactHtml, /is-docked-bottom/);
  assert.match(compactHtml, /画面没更新，正在恢复…/);
  assert.match(compactHtml, /重连画面/);
  assert.doesNotMatch(compactHtml, /远端采集/);

  const standardHtml = renderToStaticMarkup(
    React.createElement(PortalFreezeNotice, { banner, stageWidth: 960, stageHeight: 540, placement: "top", onReconnect: () => {} }),
  );
  assert.match(standardHtml, /data-layout="standard"/);
  assert.match(standardHtml, /data-placement="top"/);
  assert.match(standardHtml, /is-docked-top/);
  assert.match(standardHtml, /画面没更新，正在恢复…/);
  assert.doesNotMatch(standardHtml, /远端采集/);
});
