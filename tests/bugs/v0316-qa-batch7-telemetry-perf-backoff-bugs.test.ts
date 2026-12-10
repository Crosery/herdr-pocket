import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(TEST_DIR, "../..");
const DESKTOP_ROOT = resolve(REPO_ROOT, "apps/desktop");
const desktopRequire = createRequire(resolve(DESKTOP_ROOT, "package.json"));
const ts = desktopRequire("typescript") as typeof import("typescript");

const PROTO_URL = new URL("../../packages/protocol/src/index.ts", import.meta.url).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") {
      return nextResolve(PROTO_URL, context);
    }
    try {
      return nextResolve(specifier, context);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === "ERR_MODULE_NOT_FOUND") {
        if ((specifier.startsWith("./") || specifier.startsWith("../")) && !/\.[a-z]+$/i.test(specifier)) {
          for (const ext of [".ts", ".tsx"]) {
            try {
              return nextResolve(`${specifier}${ext}`, context);
            } catch {
              // try next extension
            }
          }
        }
        try {
          const resolved = desktopRequire.resolve(specifier);
          return { url: `file://${resolved}`, shortCircuit: true };
        } catch {
          // fall through
        }
      }
      throw err;
    }
  },
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) {
      return { format: "module", shortCircuit: true, source: "export default '';" };
    }
    if (url.endsWith(".tsx") && !url.includes("/node_modules/") && url.includes("/apps/desktop/src/")) {
      const sourceText = readFileSync(fileURLToPath(url), "utf8");
      const out = ts.transpileModule(sourceText, {
        fileName: fileURLToPath(url),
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

const React = await import("react");
const { renderToStaticMarkup } = await import("react-dom/server");
const { parseHostdLogLine } = await import("../../apps/hostd/src/dualLogs.ts");
const { diagnoseSessionUnboundReason, formatHostdLogLine } = await import("../../apps/hostd/src/host.ts");
const {
  DIRECT_RPC_TIMER_GAP_MS,
  DIRECT_RPC_WAKE_GRACE_MS,
  directRpcTimeoutVerdict,
} = await import("../../apps/desktop/src/lib/direct.ts");
const { logStore } = await import("../../apps/desktop/src/lib/log.ts");
const {
  RichMarkdown,
  clearMarkdownParseCacheForTest,
  getMarkdownParseCacheStatsForTest,
} = await import("../../apps/desktop/src/lib/markdown.tsx");
const {
  RAF_LONG_FRAME_50_MS,
  RAF_LONG_FRAME_100_MS,
  RAF_LONG_FRAME_250_MS,
  buildPerfFpsPayload,
  computeFrameStats,
  detectLongTaskSupport,
  recordClientRpcSample,
  resetPerfTelemetryForTest,
} = await import("../../apps/desktop/src/lib/perfTelemetry.ts");
const {
  REMOTE_DIRECT_BACKOFF_STEPS_MS,
  directRetryBackoffMs,
  remoteDirectRetryBackoffMs,
} = await import("../../apps/desktop/src/lib/relay.ts");
const {
  resetUiTelemetryForTest,
  shouldReportTerminalLayoutJump,
  trackModifierHudShow,
  trackSessionBindRetry,
  trackSessionUnbound,
} = await import("../../apps/desktop/src/lib/uiTelemetry.ts");
const { createModifierHoldController } = await import("../../apps/desktop/src/shell/useModifierHoldHints.ts");

test("B7-01: hostd formatHostdLogLine emits ISO-8601 UTC prefix aligned with dualLogs.parseHostdLogLine", () => {
  const ts = Date.parse("2026-12-10T09:57:08.123Z");
  const line = formatHostdLogLine("connected to https://pocket.example.com", ts);
  assert.equal(line, "2026-12-10T09:57:08.123Z [hostd] connected to https://pocket.example.com");

  const parsed = parseHostdLogLine(line, 0);
  assert.ok(parsed);
  assert.equal(parsed.ts, ts);
  assert.equal(parsed.source, "hostd");
  assert.equal(parsed.kind, "hostd");
  assert.equal(parsed.msg, "connected to https://pocket.example.com");

  // Invalid date degrades safely without throwing.
  const fallback = formatHostdLogLine("boot", Number.NaN);
  assert.match(fallback, /^1970-01-01T00:00:00\.000Z \[hostd\] boot$/);
});

test("B7-02: session binding diagnostics classify unresolved reasons cleanly and emit throttled privacy-safe telemetry", () => {
  assert.equal(
    diagnoseSessionUnboundReason({
      unifloAvailable: false,
      clearedRecently: false,
      hasPid: true,
      fdSupported: true,
      hasFdHit: false,
      sameHarnessCwdLivePeers: 1,
      unifloCandidatesForHarnessCwd: 0,
    }),
    "uniflo_offline",
  );
  assert.equal(
    diagnoseSessionUnboundReason({
      unifloAvailable: true,
      clearedRecently: true,
      hasPid: true,
      fdSupported: true,
      hasFdHit: false,
      sameHarnessCwdLivePeers: 1,
      unifloCandidatesForHarnessCwd: 1,
    }),
    "cleared_waiting_new_turn",
  );
  assert.equal(
    diagnoseSessionUnboundReason({
      unifloAvailable: true,
      clearedRecently: false,
      hasPid: false,
      fdSupported: true,
      hasFdHit: false,
      sameHarnessCwdLivePeers: 2,
      unifloCandidatesForHarnessCwd: 2,
    }),
    "no_pid",
  );
  assert.equal(
    diagnoseSessionUnboundReason({
      unifloAvailable: true,
      clearedRecently: false,
      hasPid: true,
      fdSupported: true,
      hasFdHit: false,
      sameHarnessCwdLivePeers: 3,
      unifloCandidatesForHarnessCwd: 3,
    }),
    "same_cwd_ambiguous",
  );
  assert.equal(
    diagnoseSessionUnboundReason({
      unifloAvailable: true,
      clearedRecently: false,
      hasPid: true,
      fdSupported: true,
      hasFdHit: false,
      sameHarnessCwdLivePeers: 1,
      unifloCandidatesForHarnessCwd: 1,
    }),
    "no_fd_hit",
  );
  assert.equal(
    diagnoseSessionUnboundReason({
      unifloAvailable: true,
      clearedRecently: false,
      hasPid: true,
      fdSupported: false,
      hasFdHit: false,
      sameHarnessCwdLivePeers: 1,
      unifloCandidatesForHarnessCwd: 0,
    }),
    "no_matching_session",
  );

  resetUiTelemetryForTest();
  const base = logStore.get().entries.length;
  trackSessionUnbound({ harness: "antigravity", status: "idle", source: "hc", bindAttempt: 0 });
  // Duplicate within cooldown is throttled.
  trackSessionUnbound({ harness: "antigravity", status: "idle", source: "hc", bindAttempt: 0 });
  trackSessionBindRetry({ harness: "antigravity", status: "idle", source: "hc", attempt: 1 });

  const added = logStore.get().entries.slice(base);
  const unbound = added.filter((e) => e.msg === "session.unbound");
  const retries = added.filter((e) => e.msg === "session.bind.retry");
  assert.equal(unbound.length, 1);
  assert.equal(unbound[0]?.data?.harness, "antigravity");
  assert.equal(retries.length, 1);
  assert.equal(retries[0]?.data?.attempt, 1);
});

test("B7-03: ui.modifier.show records causal trigger (os_poll vs keydown) and paste/IME context without magic gating windows", async () => {
  resetUiTelemetryForTest();
  const base = logStore.get().entries.length;

  let clock = 1_700_000_000_000;
  let pendingTimer: (() => void) | null = null;
  const shows: Array<{ chord: string; meta?: { trigger: string; lastInputEvent: string; sinceLastPasteOrImeMs: number | null } }> = [];

  const ctrl = createModifierHoldController({
    isMac: true,
    holdDelayMs: 350,
    nowFn: () => clock,
    hasOpenDialog: () => false,
    isWindowActive: () => true,
    nativeAvailable: () => true,
    queryOsModifiers: async () => ({ supported: true, meta: true, ctrl: false, alt: false, shift: false }),
    onChordChange: (next, _reason, meta) => {
      if (next) {
        shows.push({ chord: next, meta });
        trackModifierHudShow(next, meta);
      }
    },
    onGhostBlocked: () => {},
    setTimeoutFn: (fn) => {
      pendingTimer = fn;
      return 1 as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeoutFn: () => {
      pendingTimer = null;
    },
    setIntervalFn: () => 2 as unknown as ReturnType<typeof setInterval>,
    clearIntervalFn: () => {},
  });

  // Voice paste consumes the chord cleanly (records clipboard context).
  ctrl.onKeyDown({ key: "Meta", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false });
  ctrl.onClipboard();
  ctrl.onKeyUp({ key: "Meta", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false });

  // Advance clock by 4200ms and perform a legitimate physical Meta hold.
  clock += 4200;
  ctrl.onKeyDown({ key: "Meta", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false });
  assert.ok(pendingTimer, "fresh physical Meta hold must arm timer");
  pendingTimer!();
  await Promise.resolve();
  await Promise.resolve();

  assert.equal(shows.length, 1);
  assert.equal(shows[0]?.chord, "Mod");
  assert.equal(shows[0]?.meta?.trigger, "os_poll");
  assert.equal(shows[0]?.meta?.lastInputEvent, "clipboard");
  assert.equal(shows[0]?.meta?.sinceLastPasteOrImeMs, 4200);

  const loggedShow = logStore.get().entries.slice(base).find((e) => e.msg === "ui.modifier.show");
  assert.ok(loggedShow);
  assert.equal(loggedShow.data?.trigger, "os_poll");
  assert.equal(loggedShow.data?.lastInputEvent, "clipboard");
  assert.equal(loggedShow.data?.sinceLastPasteOrImeMs, 4200);

  ctrl.dispose();

  // DOM-only fallback (non-native web) reports trigger: "keydown" and null sinceLastPasteOrImeMs before any paste/IME.
  let webTimer: (() => void) | null = null;
  let webMeta: { trigger: string; lastInputEvent: string; sinceLastPasteOrImeMs: number | null } | undefined;
  const webCtrl = createModifierHoldController({
    isMac: true,
    holdDelayMs: 350,
    nowFn: () => clock,
    hasOpenDialog: () => false,
    isWindowActive: () => true,
    nativeAvailable: () => false,
    queryOsModifiers: async () => ({ supported: false, meta: false, ctrl: false, alt: false, shift: false }),
    onChordChange: (next, _reason, meta) => {
      if (next) webMeta = meta;
    },
    onGhostBlocked: () => {},
    setTimeoutFn: (fn) => {
      webTimer = fn;
      return 3 as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeoutFn: () => {
      webTimer = null;
    },
    setIntervalFn: () => 4 as unknown as ReturnType<typeof setInterval>,
    clearIntervalFn: () => {},
  });
  webCtrl.onKeyDown({ key: "Meta", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false });
  webTimer!();
  assert.deepEqual(webMeta, {
    trigger: "keydown",
    lastInputEvent: "none",
    sinceLastPasteOrImeMs: null,
  });
  webCtrl.dispose();
});

test("B7-04: perfTelemetry exposes longTaskSupported=false on WKWebView and records accurate RAF >=50/100/250ms buckets", () => {
  assert.equal(detectLongTaskSupport({ supportedEntryTypes: ["mark", "measure", "paint"] }), false);
  assert.equal(detectLongTaskSupport({ supportedEntryTypes: ["longtask", "paint"] }), true);
  assert.equal(detectLongTaskSupport(null), false);

  const deltas = [
    16.6,
    16.7,
    RAF_LONG_FRAME_50_MS - 1,
    RAF_LONG_FRAME_50_MS,
    72,
    RAF_LONG_FRAME_100_MS,
    192,
    RAF_LONG_FRAME_250_MS,
    524,
    Number.NaN,
    -10,
  ];
  const stats = computeFrameStats(deltas);
  assert.equal(stats.frames, 9);
  assert.equal(stats.rafLongFrames50ms, 6);
  assert.equal(stats.rafLongFrames100ms, 4);
  assert.equal(stats.rafLongFrames250ms, 2);
  assert.equal(stats.severeFreezeFrames, 4);

  const wkPayload = buildPerfFpsPayload({
    stats,
    longTaskSupported: false,
    longTasks: 0,
    longTaskMaxMs: 0,
  });
  assert.equal(wkPayload.longTaskSupported, false);
  assert.equal(wkPayload.longTasks, null);
  assert.equal(wkPayload.longTaskMaxMs, null);
  assert.equal(wkPayload.rafLongFrames50ms, 6);
  assert.equal(wkPayload.rafLongFrames100ms, 4);
  assert.equal(wkPayload.rafLongFrames250ms, 2);

  const chromiumPayload = buildPerfFpsPayload({
    stats,
    longTaskSupported: true,
    longTasks: 3,
    longTaskMaxMs: 240,
  });
  assert.equal(chromiumPayload.longTaskSupported, true);
  assert.equal(chromiumPayload.longTasks, 3);
  assert.equal(chromiumPayload.longTaskMaxMs, 240);
});

test("B7-05: reclaiming desktop PTY dimensions from an external client resize suppresses false term.layout.jump warnings", () => {
  // Real-machine case: mobile shrank shared PTY to 62x45; desktop reclaims 131x72 on identical 1100px pane width.
  assert.equal(
    shouldReportTerminalLayoutJump({
      prevCols: 62,
      nextCols: 131,
      prevBoxW: 1100,
      curBoxW: 1100,
      wasExternalResize: true,
    }),
    false,
  );

  // Genuine unexpected layout jump with identical box width and no external override still warns.
  assert.equal(
    shouldReportTerminalLayoutJump({
      prevCols: 131,
      nextCols: 62,
      prevBoxW: 1100,
      curBoxW: 1102,
      wasExternalResize: false,
    }),
    true,
  );

  // Legitimate window/split width change does not warn.
  assert.equal(
    shouldReportTerminalLayoutJump({
      prevCols: 131,
      nextCols: 62,
      prevBoxW: 1100,
      curBoxW: 540,
      wasExternalResize: false,
    }),
    false,
  );

  const termSrc = readFileSync(resolve(REPO_ROOT, "apps/desktop/src/components/TerminalSurface.tsx"), "utf8");
  assert.match(termSrc, /ptySizeFromExternalRef\.current\s*=\s*true;/);
  assert.match(termSrc, /shouldReportTerminalLayoutJump\(/);
});

test("B7-06: App Nap timer-gap verdict grants one wake grace and suppresses false perf.rpc slow warnings", () => {
  const dueAt = 100_000;
  // Normal on-time timeout -> immediate timeout.
  assert.equal(directRpcTimeoutVerdict({ firedAt: dueAt + 20, dueAt, wakeExtended: false }), "timeout");
  // Boundary exact DIRECT_RPC_TIMER_GAP_MS -> timeout.
  assert.equal(
    directRpcTimeoutVerdict({ firedAt: dueAt + DIRECT_RPC_TIMER_GAP_MS, dueAt, wakeExtended: false }),
    "timeout",
  );
  // Real App Nap 24s / 31s timer freeze -> grant single wake grace.
  assert.equal(directRpcTimeoutVerdict({ firedAt: dueAt + 24_000, dueAt, wakeExtended: false }), "extend_wake_grace");
  assert.equal(directRpcTimeoutVerdict({ firedAt: dueAt + 31_414, dueAt, wakeExtended: false }), "extend_wake_grace");
  // Already extended once -> must terminate cleanly as timeout (never infinite loop).
  assert.equal(
    directRpcTimeoutVerdict({
      firedAt: dueAt + 31_414 + DIRECT_RPC_WAKE_GRACE_MS + 10_000,
      dueAt: dueAt + 31_414 + DIRECT_RPC_WAKE_GRACE_MS,
      wakeExtended: true,
    }),
    "timeout",
  );

  // Stress across 200 synthetic wake-gap & normal timeout timings.
  for (let i = 0; i < 200; i += 1) {
    const overrun = i * 250;
    const v = directRpcTimeoutVerdict({ firedAt: dueAt + overrun, dueAt, wakeExtended: false });
    assert.equal(v, overrun > DIRECT_RPC_TIMER_GAP_MS ? "extend_wake_grace" : "timeout");
  }

  resetPerfTelemetryForTest();
  const base = logStore.get().entries.length;
  recordClientRpcSample("session.events", 31_414, true, false, {
    local: true,
    linkKind: "local",
    timerThrottled: true,
  });
  const added = logStore.get().entries.slice(base);
  assert.equal(added.length, 1);
  assert.equal(added[0]?.scope, "perf.rpc");
  assert.equal(added[0]?.level, "info");
  assert.equal(added[0]?.data?.timerThrottled, true);
});

test("B7-07: unreachable remote LAN hosts escalate to 30m backoff while preserving directRetryBackoffMs contract", () => {
  // Existing protected directRetryBackoffMs contract stays 100% intact.
  assert.equal(directRetryBackoffMs(1, true), 200);
  assert.equal(directRetryBackoffMs(2, true), 400);
  assert.equal(directRetryBackoffMs(10, true), 5_000);
  assert.equal(directRetryBackoffMs(1, false), 5_000);
  assert.equal(directRetryBackoffMs(10, false), 60_000);

  // New long-horizon remote ladder escalates monotonically up to 30m.
  let prev = 0;
  for (let fails = 1; fails <= 15; fails += 1) {
    const ms = remoteDirectRetryBackoffMs(fails);
    assert.ok(ms >= prev, `backoff must be monotonic at fails=${fails}`);
    prev = ms;
  }
  assert.equal(remoteDirectRetryBackoffMs(1), 5_000);
  assert.equal(remoteDirectRetryBackoffMs(5), 60_000);
  assert.equal(remoteDirectRetryBackoffMs(6), 120_000);
  assert.equal(remoteDirectRetryBackoffMs(7), 300_000);
  assert.equal(remoteDirectRetryBackoffMs(10), REMOTE_DIRECT_BACKOFF_STEPS_MS.at(-1));
  assert.equal(remoteDirectRetryBackoffMs(20), 30 * 60_000);

  // Over a 60-minute away-from-LAN window, total probes drop from ~60 (old 60s cap) to <= 11.
  let elapsedMs = 0;
  let probes = 0;
  while (elapsedMs < 60 * 60_000) {
    probes += 1;
    elapsedMs += remoteDirectRetryBackoffMs(probes);
  }
  assert.ok(probes <= 11, `expected <= 11 probes over 60m unreachable window, got ${probes}`);

  const relaySrc = readFileSync(resolve(REPO_ROOT, "apps/desktop/src/lib/relay.ts"), "utf8");
  assert.match(relaySrc, /quietProbe:\s*!preferLoopback\s*&&\s*t\.fails\s*>\s*0/);
  assert.match(relaySrc, /remoteDirectRetryBackoffMs\(t\.fails\)/);
});

test("B7-08: RichMarkdown bounded LRU parse cache preserves identical HTML, speeds up tab switches, and caps memory", () => {
  clearMarkdownParseCacheForTest();

  const samples = Array.from({ length: 40 }, (_, i) => [
    `## Message #${i} · 状态与性能回归`,
    "",
    `改动位于 \`apps/desktop/src/lib/markdown.tsx#L${i + 1}\`，包含 **加粗**、斜体和链接[^fn${i}]。`,
    "",
    "| 指标 | 优化前 | 优化后 |",
    "| --- | --- | --- |",
    `| 耗时 ${i} | 425ms | 18ms |`,
    "",
    "```ts",
    `export const sample_${i} = ${i} * 2;`,
    "```",
    "",
    `[^fn${i}]: 脚注详情 #${i}`,
  ].join("\n"));

  const firstPassHtml: string[] = [];
  for (const text of samples) {
    firstPassHtml.push(renderToStaticMarkup(React.createElement(RichMarkdown, { text })));
  }
  const afterMiss = getMarkdownParseCacheStatsForTest();
  assert.equal(afterMiss.misses, 40);
  assert.equal(afterMiss.hits, 0);
  assert.equal(afterMiss.size, 40);

  // Second pass with identical props hits parse cache and yields byte-for-byte identical HTML.
  const secondPassHtml: string[] = [];
  for (const text of samples) {
    secondPassHtml.push(renderToStaticMarkup(React.createElement(RichMarkdown, { text })));
  }
  assert.deepEqual(secondPassHtml, firstPassHtml);
  const afterHit = getMarkdownParseCacheStatsForTest();
  assert.equal(afterHit.misses, 40);
  assert.equal(afterHit.hits, 40);

  // Third pass with an `onOpenFile` callback still hits the pure AST cache AND renders clickable `.md-file-chip` links.
  const clickableHtml = renderToStaticMarkup(
    React.createElement(RichMarkdown, { text: samples[0]!, onOpenFile: () => {} }),
  );
  assert.ok(clickableHtml.includes("md-file-chip"), "cached AST must render file chips when onOpenFile is supplied");
  assert.equal(getMarkdownParseCacheStatsForTest().hits, 41);
  assert.equal(getMarkdownParseCacheStatsForTest().misses, 40);

  // Adversarial overflow: 700 distinct markdown messages must remain strictly bounded at max (512).
  for (let i = 0; i < 700; i += 1) {
    renderToStaticMarkup(React.createElement(RichMarkdown, { text: `Entry **#${i}** \`item_${i}.ts\`` }));
  }
  const afterOverflow = getMarkdownParseCacheStatsForTest();
  assert.equal(afterOverflow.size, afterOverflow.max);
  assert.ok(afterOverflow.max <= 512);

  // TerminalSurface pre-sizes new XTerm via computeExactTerminalGrid while keeping protected B-CVF-05 sync WebGL attach.
  const termSrc = readFileSync(resolve(REPO_ROOT, "apps/desktop/src/components/TerminalSurface.tsx"), "utf8");
  assert.match(termSrc, /computeExactTerminalGrid\(/);
  assert.match(termSrc, /cols:\s*preSizedGrid\.cols,\s*rows:\s*preSizedGrid\.rows/);
  assert.match(
    termSrc,
    /if\s*\(activeRef\.current\)\s*\{\s*attachWebgl\(\);\s*\}\s*else\s*\{\s*mountWebglRaf\s*=\s*requestAnimationFrame/,
  );
});
