import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type { SubSession } from "@herdr-pocket/protocol";
import { buildSwarmHiveOverview } from "@herdr-pocket/protocol";
import {
  PLAIN_COPY_NATIVE_OFFLOAD_CHARS,
  extractPlainCopyText,
  handlePlainCopyEvent,
} from "../src/lib/plainCopyGuard";
import {
  ASSISTANT_AVATAR_OPTIONS,
  COMPANION_CHARACTERS,
  DEFAULT_ASSISTANT_CUSTOM_NAME,
  MAX_ASSISTANT_CUSTOM_NAME_LEN,
  assistantAvatarStore,
  resolveAssistantDisplayName,
  resolveAssistantMotionAsset,
  resolveCompanionCharacter,
  resolveCompanionMoodMotionVideo,
  setAssistantCustomName,
} from "../src/lib/assistantAvatarStore";
import { COMPACT_TRACE_STYLE_OPTIONS } from "../src/lib/compactTraceMode";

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

const { SwarmHiveMapStrip } = await import("../src/components/harnesses/SwarmHiveVisuals.tsx");
const {
  PAIR_SUCCESS_AUTO_CLOSE_MS,
  PAIR_SUCCESS_FADE_MS,
  PAIR_SUCCESS_HOLD_MS,
  PAIR_SUCCESS_REDUCED_MOTION_CLOSE_MS,
  schedulePairSuccessAutoDismiss,
} = await import("../src/components/PairPhoneModal.tsx");

const DESKTOP_ROOT = resolve(import.meta.dirname, "..");

function makeFakeElement(tag: string, opts?: {
  closestMatches?: string[];
  isContentEditable?: boolean;
  type?: string;
  value?: string;
  selectionStart?: number;
  selectionEnd?: number;
}) {
  const matches = new Set(opts?.closestMatches ?? []);
  return {
    tagName: tag.toUpperCase(),
    type: opts?.type ?? "text",
    value: opts?.value ?? "",
    selectionStart: opts?.selectionStart ?? 0,
    selectionEnd: opts?.selectionEnd ?? 0,
    isContentEditable: Boolean(opts?.isContentEditable),
    closest: (sel: string) => {
      for (const m of matches) {
        if (sel.includes(m)) return {};
      }
      return null;
    },
  } as unknown as Element;
}

test("BUG-DESKTOP-COPY-FREEZE-01: plainCopyGuard intercepts DOM/input copies as text/plain, offloads large macOS copies, skips terminal/rich/password, and logs perf.copy", () => {
  // 1) Normal ChatUI/Markdown DOM selection writes text/plain only (blocks WKWebView WebArchive/RTF freeze)
  const setCalls: Array<[string, string]> = [];
  const asyncCalls: string[] = [];
  const telemetries: Array<{ ms: number; chars: number; source: string; offloaded: boolean }> = [];
  let prevented = false;
  const res1 = handlePlainCopyEvent(
    {
      defaultPrevented: false,
      target: makeFakeElement("div"),
      clipboardData: {
        setData: (type: string, data: string) => setCalls.push([type, data]),
      } as unknown as DataTransfer,
      preventDefault: () => {
        prevented = true;
      },
    },
    {
      getSelection: () => ({ isCollapsed: false, rangeCount: 1, toString: () => "Hello Chat 复制内容" }),
      writeAsync: async (t) => {
        asyncCalls.push(t);
        return true;
      },
      shouldOffloadNative: () => true,
      onTelemetry: (d) => telemetries.push(d),
    },
  );
  assert.equal(res1.handled, true);
  assert.equal(res1.offloaded, false);
  assert.equal(prevented, true);
  assert.deepEqual(setCalls, [["text/plain", "Hello Chat 复制内容"]]);
  assert.equal(asyncCalls.length, 0);
  assert.equal(telemetries.length, 1);
  assert.equal(telemetries[0]!.source, "selection");

  // 2) Large selection (>= PLAIN_COPY_NATIVE_OFFLOAD_CHARS) on macOS Tauri offloads off main thread
  const huge = "line of transcript\n".repeat(400);
  assert.ok(huge.length >= PLAIN_COPY_NATIVE_OFFLOAD_CHARS);
  let hugePrevented = false;
  const syncHuge: Array<[string, string]> = [];
  const res2 = handlePlainCopyEvent(
    {
      defaultPrevented: false,
      target: makeFakeElement("div"),
      clipboardData: {
        setData: (type: string, data: string) => syncHuge.push([type, data]),
      } as unknown as DataTransfer,
      preventDefault: () => {
        hugePrevented = true;
      },
    },
    {
      getSelection: () => ({ isCollapsed: false, rangeCount: 1, toString: () => huge }),
      writeAsync: async (t) => {
        asyncCalls.push(t);
        return true;
      },
      shouldOffloadNative: () => true,
      onTelemetry: (d) => telemetries.push(d),
    },
  );
  assert.equal(res2.handled, true);
  assert.equal(res2.offloaded, true);
  assert.equal(hugePrevented, true);
  assert.equal(syncHuge.length, 0, "large macOS native copy must not block synchronous clipboardData.setData");
  assert.equal(asyncCalls.length, 1);
  assert.equal(asyncCalls[0], huge);

  // 3) Textarea selection extracts directly from .value without DOM traversal
  const ta = makeFakeElement("textarea", { value: "0123456789", selectionStart: 2, selectionEnd: 7 });
  assert.deepEqual(extractPlainCopyText(ta, ta, null), { kind: "copy", text: "23456", source: "input" });

  // 4) Password, terminal (.xterm), and contentEditable/rich regions are skipped cleanly
  const pw = makeFakeElement("input", { type: "password", value: "secret", selectionStart: 0, selectionEnd: 6 });
  assert.deepEqual(extractPlainCopyText(pw, pw, null), { kind: "skip", reason: "password" });
  const term = makeFakeElement("div", { closestMatches: [".xterm"] });
  assert.deepEqual(extractPlainCopyText(term, term, null), { kind: "skip", reason: "terminal" });
  const rich = makeFakeElement("div", { isContentEditable: true });
  assert.deepEqual(extractPlainCopyText(rich, rich, null), { kind: "skip", reason: "rich" });

  // 5) Already-prevented events are respected (TerminalSurface / WorkbenchView logical select-all win)
  const skipped = handlePlainCopyEvent({
    defaultPrevented: true,
    target: makeFakeElement("div"),
    clipboardData: null,
    preventDefault: () => {
      throw new Error("must not call preventDefault when already prevented");
    },
  });
  assert.equal(skipped.handled, false);
  assert.equal(skipped.reason, "default_prevented");

  // 6) Verify wiring + valid TS imports across DesktopShell, WorkbenchView, TerminalSurface, plainCopyGuard, and Rust plain_clipboard
  const shellSrc = readFileSync(resolve(DESKTOP_ROOT, "src/shell/DesktopShell.tsx"), "utf8");
  const workbenchSrc = readFileSync(resolve(DESKTOP_ROOT, "src/views/WorkbenchView.tsx"), "utf8");
  const termSrc = readFileSync(resolve(DESKTOP_ROOT, "src/components/TerminalSurface.tsx"), "utf8");
  const guardSrc = readFileSync(resolve(DESKTOP_ROOT, "src/lib/plainCopyGuard.ts"), "utf8");
  const rustClipSrc = readFileSync(resolve(DESKTOP_ROOT, "src-tauri/src/plain_clipboard.rs"), "utf8");
  assert.match(shellSrc, /installPlainCopyGuard\(\)/);
  assert.match(workbenchSrc, /onCut=\{/);
  assert.match(workbenchSrc, /useNativeMacOffload/);
  assert.match(workbenchSrc, /import \{[^}]*\bisTauri\b[^}]*\} from "\.\.\/lib\/bridge"/);
  assert.match(termSrc, /import \{[^}]*\bisTauri\b[^}]*\} from "\.\.\/lib\/bridge"/);
  assert.match(guardSrc, /import \{ logger \} from "\.\/log"/);
  assert.doesNotMatch(guardSrc, /from "\.\/logger"/);
  assert.doesNotMatch(
    termSrc,
    /e\.clipboardData\?\.setData\("text\/plain",\s*sel\);\s*void copyToClipboard\(sel\);/,
    "TerminalSurface must not race synchronous setData and async copyToClipboard on the same copy event",
  );
  assert.match(rustClipSrc, /LATEST_GEN/);
  assert.match(rustClipSrc, /CLIPBOARD_LOCK_WAIT_MS/);
});

test("BUG-DESKTOP-SWARM-YELLOW-AND-STATUS-01: Swarm popover header is neutral monochrome, idle rail stays muted, and finished subagents show 已完成 instead of 待命", () => {
  const swarmCss = readFileSync(resolve(DESKTOP_ROOT, "src/styles/subagent-composer.css"), "utf8");
  const headRule = swarmCss.match(/\.sub-pop\.is-swarm-hive\s+\.inst-pop-head\s*\{[^}]*\}/)?.[0] ?? "";
  assert.ok(headRule.length > 0, "expected .sub-pop.is-swarm-hive .inst-pop-head rule");
  assert.doesNotMatch(headRule, /--warn-soft/, "Swarm popover top bar must NEVER turn yellow (--warn-soft)");
  assert.match(headRule, /background:\s*var\(--surface-2\)/);

  // Idle swarm rail button must stay neutral muted; accent tint only when .is-live or .is-open
  const idleRailRule = swarmCss.match(/\.inst-rail-btn\.is-swarm-hive\s*\{[^}]*\}/)?.[0] ?? "";
  assert.match(idleRailRule, /color:\s*var\(--muted\)/);
  assert.match(swarmCss, /\.inst-rail-btn\.is-swarm-hive\.is-live[\s\S]*?color:\s*var\(--accent-text\)/);

  // Finished idle Antigravity subagents render "已完成" in header summary (not misleading "19 待命")
  const subs: SubSession[] = Array.from({ length: 4 }, (_, i) => ({
    key: `antigravity:sub-${i}`,
    parent: "antigravity:root",
    harness: "antigravity",
    title: `Worker ${i + 1}`,
    status: "idle",
    updatedAt: Date.now() - 60_000,
    children: 0,
  }));
  const overview = buildSwarmHiveOverview("antigravity", subs, subs.length);
  const html = renderToStaticMarkup(
    createElement(SwarmHiveMapStrip, {
      overview,
      items: subs,
      onSelectWorker: () => {},
    }),
  );
  assert.match(html, /4 已完成/);
  assert.doesNotMatch(html, /4 待命/);
});

test("FEAT-COMPANION-VEO-VIDEO-01: Real Veo videos power ALL 8 curated companions + AssistantThinkingOrb without ugly chooser SVG or third-party brand names", () => {
  // No third-party AI brand name "豆包" in companion roster or chooser comments
  assert.equal(
    COMPANION_CHARACTERS.some((c) => c.name === "豆包"),
    false,
    "companion roster must not use third-party brand name 豆包",
  );
  assert.equal(resolveCompanionCharacter("xiaoyang-ink-pocket-wave").name, "云朵");

  // Protected test invariant preserved: xiaoyang default option keeps resolveAssistantMotionAsset null
  assert.equal(resolveAssistantMotionAsset("xiaoyang", "happy"), null);

  // Slot 1 (xiaoyang): close-up monochrome ink sheep clips only (never jumps to pocket greeting.mp4 or full-body scenes)
  const expectedMoodVideos: ReadonlyArray<[Parameters<typeof resolveCompanionMoodMotionVideo>[1], string]> = [
    ["idle", "motion/xiaoyang-ink/idle.mp4"],
    ["greeting", "motion/xiaoyang-ink/happy.mp4"],
    ["happy", "motion/xiaoyang-ink/happy.mp4"],
    ["listening", "motion/xiaoyang-ink/listening.mp4"],
    ["thinking", "motion/xiaoyang-ink/thinking.mp4"],
    ["searching", "motion/xiaoyang-ink/thinking.mp4"],
    ["coding", "motion/xiaoyang-ink/thinking.mp4"],
    ["schedule", "motion/xiaoyang-ink/listening.mp4"],
    ["alert", "motion/xiaoyang-ink/thinking.mp4"],
    ["sleepy", "motion/xiaoyang-ink/idle.mp4"],
  ];
  for (const [mood, expected] of expectedMoodVideos) {
    assert.equal(resolveCompanionMoodMotionVideo("xiaoyang", mood), expected, `mood ${mood} should map to ${expected}`);
    assert.equal(resolveCompanionMoodMotionVideo("xiaoyang", mood, { staticOnly: true }), null);
    const absPath = resolve(DESKTOP_ROOT, "public/assets", expected);
    assert.ok(readFileSync(absPath).byteLength > 10_000, `${expected} must exist as a real non-empty Veo MP4`);
  }

  // Batch 2: All 5 remaining animal/color companions + 云朵 wired to real non-empty Veo MP4 clips
  const batch2Companions = ["xiaoyang-color", "kuro-cat", "shiba-dev", "fox-architect", "panda-ops"] as const;
  for (const id of batch2Companions) {
    for (const [mood, clipName] of [
      ["idle", "idle.mp4"],
      ["thinking", "thinking.mp4"],
      ["happy", "happy.mp4"],
    ] as const) {
      const expected = `motion/${id}/${clipName}`;
      assert.equal(
        resolveCompanionMoodMotionVideo(id, mood),
        expected,
        `${id}/${mood} should resolve to ${expected}`,
      );
      assert.equal(
        resolveCompanionMoodMotionVideo(id, mood, { staticOnly: true }),
        null,
        `${id}/${mood} must pause cleanly to static poster when staticOnly=true`,
      );
      const absPath = resolve(DESKTOP_ROOT, "public/assets", expected);
      assert.ok(readFileSync(absPath).byteLength > 50_000, `${expected} must exist as a real non-empty Veo MP4`);
    }
  }

  // Every single one of the 8 curated companions resolves a live motion clip when active and null when staticOnly
  for (const ch of COMPANION_CHARACTERS) {
    const idleClip = resolveCompanionMoodMotionVideo(ch.id, "idle");
    const thinkingClip = resolveCompanionMoodMotionVideo(ch.id, "thinking");
    const happyClip = resolveCompanionMoodMotionVideo(ch.id, "happy");
    assert.ok(idleClip && idleClip.endsWith(".mp4"), `${ch.id} (${ch.name}) must resolve an idle MP4`);
    assert.ok(thinkingClip && thinkingClip.endsWith(".mp4"), `${ch.id} (${ch.name}) must resolve a thinking MP4`);
    assert.ok(happyClip && happyClip.endsWith(".mp4"), `${ch.id} (${ch.name}) must resolve a happy MP4`);
    assert.equal(resolveCompanionMoodMotionVideo(ch.id, "idle", { staticOnly: true }), null);
  }

  // AssistantAvatarChooser chooser grid uses crisp manga artwork (never stick-figure SVG) & no 豆包
  const chooserSrc = readFileSync(resolve(DESKTOP_ROOT, "src/components/AssistantAvatarChooser.tsx"), "utf8");
  assert.doesNotMatch(chooserSrc, /豆包/);
  assert.doesNotMatch(chooserSrc, /ch\.kind === "living-svg" \? \(\s*<XiaoyangLivingSvg/);
  assert.match(chooserSrc, /resolveCompanionMoodMotionVideo/);

  // AssistantThinkingOrb renders real companion video/portrait ring by default (fallback SVG only on mediaFailed)
  const orbSrc = readFileSync(resolve(DESKTOP_ROOT, "src/components/AssistantThinkingOrb.tsx"), "utf8");
  assert.match(orbSrc, /asst-think-media-ring/);
  assert.match(orbSrc, /asst-think-media-video/);
  assert.match(orbSrc, /resolveCompanionMoodMotionVideo/);
});

test("BUG-DESKTOP-QUOTA-HOST-OVERLAP-01: dual quota window numbers are non-shrinkable and host tag collapses first on tight widths", () => {
  const shellCss = readFileSync(resolve(DESKTOP_ROOT, "src/styles/shell.css"), "utf8");
  const quotaSrc = readFileSync(resolve(DESKTOP_ROOT, "src/components/StatusQuotaStrip.tsx"), "utf8");
  const winRule = shellCss.match(/\.v3-quota-chip-windows\s*\{[^}]*\}/)?.[0] ?? "";
  assert.match(winRule, /flex:\s*0\s+0\s+auto/, "quota window numbers must not shrink under host badge");
  assert.match(quotaSrc, /QUOTA_CHIP_HOST_BADGE_MIN_WIDTH_PX/);
  assert.match(quotaSrc, /hideHostBadgeForTightWidth/);
});

test("BUG-DESKTOP-COMPOSER-PILL-OVERLAP-01 (image-49.png): composer model label and effort button never overlap at any width including busy 打断 发送 state", () => {
  const chatToolsCss = readFileSync(resolve(DESKTOP_ROOT, "src/styles/chat-tools.css"), "utf8");
  const shellCss = readFileSync(resolve(DESKTOP_ROOT, "src/styles/shell.css"), "utf8");
  const agentsSrc = readFileSync(resolve(DESKTOP_ROOT, "src/views/AgentsView.tsx"), "utf8");

  // 1) .composer-model-combo clips by default and only opens overflow when shortcut hints are actively held
  const comboRule = chatToolsCss.match(/\.composer-model-combo\s*\{[^}]*\}/)?.[0] ?? "";
  assert.match(comboRule, /overflow:\s*hidden/, ".composer-model-combo must clip overflow by default");
  assert.match(chatToolsCss, /:root\[data-shortcut-hints\]\s+\.composer-model-combo\s*\{[^}]*overflow:\s*visible/);

  // 2) .composer-model-label must NEVER enforce a nonzero min-width (root cause of 4-neon colliding into 超高 ∨)
  const labelRules = [...chatToolsCss.matchAll(/\.composer-model-combo\s+\.composer-model-label\s*\{[^}]*\}/g)].map((m) => m[0]);
  assert.ok(labelRules.length >= 3, "expected base + responsive .composer-model-label rules");
  for (const rule of labelRules) {
    assert.match(rule, /min-width:\s*0\b/, `composer-model-label must always use min-width: 0, found: ${rule}`);
    assert.doesNotMatch(rule, /min-width:\s*[1-9]\d*px/, `composer-model-label must not set nonzero min-width: ${rule}`);
  }
  assert.match(labelRules[0]!, /overflow:\s*hidden/);
  assert.match(labelRules[0]!, /text-overflow:\s*ellipsis/);
  assert.match(labelRules[0]!, /flex:\s*1\s+1\s+auto/);

  // 3) .composer-effort-btn must never shrink and keeps a clean clickable hit target
  const effortRule = chatToolsCss.match(/\.composer-model-combo\s+\.composer-effort-btn\s*\{[^}]*\}/)?.[0] ?? "";
  assert.match(effortRule, /flex-shrink:\s*0/);
  assert.match(effortRule, /white-space:\s*nowrap/);
  assert.match(effortRule, /border-left:\s*1px solid/);

  // 4) shell.css must NOT force overflow: visible on .composer-model-btn.has-hint outside active shortcut-hint hold
  assert.doesNotMatch(
    shellCss,
    /(?:^|\n)\.composer-model-btn\.has-hint,\s*\n\.composer-hud-pill\.has-hint,\s*\n\.composer-stop-btn\.has-hint\s*\{\s*overflow:\s*visible;/,
    "shell.css must scope .composer-model-btn.has-hint overflow: visible to :root[data-shortcut-hints]",
  );
  assert.match(shellCss, /:root\[data-shortcut-hints\]\s+\.composer-model-btn\.has-hint[\s\S]{0,120}overflow:\s*visible/);

  // 5) Busy steer bar sets .composer-foot.has-steer so narrow/3-pane split composers gracefully free horizontal space
  assert.match(agentsSrc, /composer-foot\$\{[\s\S]{0,160}has-steer/);
  assert.match(chatToolsCss, /\.composer-foot\.has-steer\s+\.composer-steer-full\s*\{\s*display:\s*none;/);
  assert.doesNotMatch(chatToolsCss, /:has\(/);

  // 6) Tight 3-pane split composers (1280px/1440px -> cq 200..330px) never hide/crush .composer-effort-btn onto Interrupt
  const appCss = readFileSync(resolve(DESKTOP_ROOT, "src/styles/app.css"), "utf8");
  const cq235 = appCss.match(/@container\s+composer\s*\(max-width:\s*235px\)\s*\{[\s\S]*?\n\}/)?.[0] ?? "";
  assert.ok(cq235.length > 0, "expected @container composer (max-width: 235px) block in app.css");
  assert.match(cq235, /\.composer-model-btn:not\(\.composer-effort-btn\)\s*>\s*\.truncate/);
  assert.match(cq235, /\.composer-model-btn:not\(\.composer-effort-btn\)\s*\{/);
  assert.doesNotMatch(
    cq235,
    /\.composer-model-btn\s*>\s*\.truncate/,
    "app.css <=235px must never hide .composer-effort-btn > .truncate",
  );
  assert.match(chatToolsCss, /@container\s+composer\s*\(max-width:\s*330px\)[\s\S]*?\.composer-foot\.has-steer\s+\.composer-telemetry-group,\s*\n\s*\.composer-foot\.has-steer\s+\.composer-auto-resume-btn\s*\{\s*display:\s*none;/);
  assert.match(chatToolsCss, /@container\s+composer\s*\(max-width:\s*250px\)[\s\S]*?\.composer-model-combo\s+\.composer-effort-btn/);
});

test("BUG-DESKTOP-SIDEBAR-GREEN-BAR-AND-SPINNER-01 (image-5.jpg): zero green vertical bars/status indicators in sidebar & status bar, and zero infinite animations on unfocused sidebar rows", () => {
  const sidebarSrc = readFileSync(resolve(DESKTOP_ROOT, "src/shell/ShellSidebar.tsx"), "utf8");
  const shellCss = readFileSync(resolve(DESKTOP_ROOT, "src/styles/shell.css"), "utf8");
  const chatToolsCss = readFileSync(resolve(DESKTOP_ROOT, "src/styles/chat-tools.css"), "utf8");

  // 1) No inline colored .v3-space-dot bar next to space names on agent cards, split clusters, or space group headers
  assert.doesNotMatch(
    sidebarSrc,
    /<span\s+className="v3-space-dot[^"]*"[^>]*backgroundColor:/,
    "ShellSidebar must not render bright inline colored/green vertical bars next to space names",
  );
  assert.match(sidebarSrc, /v3-agent-meta-sep/, "Sidebar agent rows use quiet neutral monochrome hairline separator");

  // 2) Zero bright green (--mint-text / --mint-soft) in sidebar chips, port icons, ego dots, and healthy status bar quota chips
  const localIconRule = shellCss.match(/\.v3-dev-chip\.is-local\s+svg\s*\{[^}]*\}/)?.[0] ?? "";
  assert.ok(localIconRule.length > 0);
  assert.doesNotMatch(localIconRule, /--mint-text/);

  const portIconRule = chatToolsCss.match(/\.v3-port-chip\s+svg\s*\{[^}]*\}/)?.[0] ?? "";
  assert.ok(portIconRule.length > 0);
  assert.doesNotMatch(portIconRule, /--mint-text/);

  const egoDotRule = shellCss.match(/\.v3-ego-dot\s*\{[^}]*\}/)?.[0] ?? "";
  assert.ok(egoDotRule.length > 0);
  assert.doesNotMatch(egoDotRule, /--mint-text/);

  const quotaOkRule = shellCss.match(/\.v3-quota-chip\.tone-ok,\s*\n\.v3-quota-chip\.is-ok\s*\{[^}]*\}/)?.[0] ?? "";
  assert.ok(quotaOkRule.length > 0);
  assert.doesNotMatch(quotaOkRule, /--mint-(?:text|soft)/, "healthy status bar quota chip must use quiet monochrome tokens");

  const quotaArcOkRule = shellCss.match(/\.v3-quota-ring-arc\.tone-ok\s*\{[^}]*\}/)?.[0] ?? "";
  assert.ok(quotaArcOkRule.length > 0);
  assert.doesNotMatch(quotaArcOkRule, /--mint-text/);

  // 3) Working status indicator uses Electric Cobalt Blue (--v3-working != var(--accent-text)), animates visible working rows, and pauses space rows & background tabs
  assert.doesNotMatch(shellCss, /--v3-working:\s*var\(--accent-text\)/, "working indicator must use explicit cobalt token, not var(--accent-text)");
  assert.match(shellCss, /\.v3-sidebar\s+\.v3-space\s+\.v3-spinner::before[\s\S]*?animation:\s*none;/);
  assert.match(shellCss, /\.v3-tab:not\(\.active\)\s+\.v3-spinner::before[\s\S]*?animation:\s*none;/);
});

test("BUG-DESKTOP-QR-PAIR-AUTO-DISMISS-01 (1797258953618-2.jpg): QR Pair modal shows animated check card and smoothly auto-closes (~1.4s), reduced-motion safe with clean timer cancellation", () => {
  type FakeTimer = { id: number; delay: number; fn: () => void; cleared: boolean };
  const makeFakeTimers = () => {
    let seq = 0;
    const timers: FakeTimer[] = [];
    return {
      timers,
      setTimer: (fn: () => void, delay: number) => {
        const entry: FakeTimer = { id: ++seq, delay, fn, cleared: false };
        timers.push(entry);
        return entry.id as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer: (id: ReturnType<typeof setTimeout>) => {
        const hit = timers.find((t) => t.id === (id as unknown as number));
        if (hit) hit.cleared = true;
      },
      fire(index: number) {
        const t = timers[index];
        assert.ok(t && !t.cleared, `expected active timer at index ${index}`);
        t.fn();
      },
    };
  };

  // 1) Normal motion: 1100ms hold -> onStartFade -> 300ms fade -> onClose (total 1400ms)
  assert.equal(PAIR_SUCCESS_AUTO_CLOSE_MS, 1_400);
  {
    const clock = makeFakeTimers();
    const events: string[] = [];
    schedulePairSuccessAutoDismiss({
      reducedMotion: false,
      onStartFade: () => events.push("fade"),
      onClose: () => events.push("close"),
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
    assert.equal(clock.timers.length, 1);
    assert.equal(clock.timers[0]!.delay, PAIR_SUCCESS_HOLD_MS);
    clock.fire(0);
    assert.deepEqual(events, ["fade"]);
    assert.equal(clock.timers.length, 2);
    assert.equal(clock.timers[1]!.delay, PAIR_SUCCESS_FADE_MS);
    clock.fire(1);
    assert.deepEqual(events, ["fade", "close"]);
  }

  // 2) Reduced motion: skips fade transition and closes cleanly after static hold
  {
    const clock = makeFakeTimers();
    const events: string[] = [];
    schedulePairSuccessAutoDismiss({
      reducedMotion: true,
      onStartFade: () => events.push("fade"),
      onClose: () => events.push("close"),
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
    assert.equal(clock.timers.length, 1);
    assert.equal(clock.timers[0]!.delay, PAIR_SUCCESS_REDUCED_MOTION_CLOSE_MS);
    clock.fire(0);
    assert.deepEqual(events, ["close"]);
  }

  // 3) Unmount / manual close before hold ends cancels timer and fires nothing
  {
    const clock = makeFakeTimers();
    const events: string[] = [];
    const cancel = schedulePairSuccessAutoDismiss({
      reducedMotion: false,
      onStartFade: () => events.push("fade"),
      onClose: () => events.push("close"),
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
    cancel();
    assert.equal(clock.timers[0]!.cleared, true);
    clock.timers[0]!.fn(); // even if host callback already queued, cancelled guard blocks it
    assert.deepEqual(events, []);
  }

  // 4) Unmount / manual close during fade cancels fade timer and never calls stale onClose
  {
    const clock = makeFakeTimers();
    const events: string[] = [];
    const cancel = schedulePairSuccessAutoDismiss({
      reducedMotion: false,
      onStartFade: () => events.push("fade"),
      onClose: () => events.push("close"),
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
    clock.fire(0);
    assert.deepEqual(events, ["fade"]);
    cancel();
    assert.equal(clock.timers[1]!.cleared, true);
    clock.timers[1]!.fn();
    assert.deepEqual(events, ["fade"]);
  }

  // 5) PairPhoneModal wires onPaired + closing class + animated check SVG + reduced-motion CSS
  const pairSrc = readFileSync(resolve(DESKTOP_ROOT, "src/components/PairPhoneModal.tsx"), "utf8");
  const appCss = readFileSync(resolve(DESKTOP_ROOT, "src/styles/app.css"), "utf8");
  assert.match(pairSrc, /onPaired=\{handlePaired\}/);
  assert.match(pairSrc, /is-pair-closing/);
  assert.match(pairSrc, /pair-success-card/);
  assert.match(pairSrc, /pair-success-check/);
  assert.match(appCss, /\.pk-dialog\.is-pair-closing\s*\{[^}]*opacity:\s*0/);
  assert.match(appCss, /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*?\.pair-success-check/);
});

test("FEAT-DESKTOP-NAMING-AND-AVATAR-GRID-POLISH-01: default 小羊 + customizable nickname, nameless 8-avatar grid, and plain Chinese trace labels", () => {
  // 1) Default companion name is 小羊, 阿狐 softened to 小狐, zero 阿墨/阿狐 left in catalog
  assert.equal(DEFAULT_ASSISTANT_CUSTOM_NAME, "小羊");
  assert.equal(resolveCompanionCharacter("xiaoyang").name, "小羊");
  assert.equal(resolveCompanionCharacter("fox-architect").name, "小狐");
  for (const ch of COMPANION_CHARACTERS) {
    assert.notEqual(ch.name, "阿墨");
    assert.notEqual(ch.name, "阿狐");
  }
  for (const opt of ASSISTANT_AVATAR_OPTIONS) {
    assert.notEqual(opt.label, "阿墨");
    assert.notEqual(opt.label, "阿狐");
  }

  // 2) Custom nickname persistence, trim, length cap, and clean fallback to 小羊
  const memStorage = new Map<string, string>();
  const prevLocalStorage = globalThis.localStorage;
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (k: string) => memStorage.get(k) ?? null,
      setItem: (k: string, v: string) => {
        memStorage.set(k, String(v));
      },
      removeItem: (k: string) => {
        memStorage.delete(k);
      },
    },
  });
  try {
    setAssistantCustomName("");
    assert.equal(assistantAvatarStore.get().customName, "");
    assert.equal(resolveAssistantDisplayName("", ""), "小羊");
    assert.equal(resolveAssistantDisplayName("", "阿墨"), "小羊");
    assert.equal(resolveAssistantDisplayName("", "墨线小羊"), "小羊");
    assert.equal(resolveAssistantDisplayName("", "小羊助理"), "小羊");

    const saved = setAssistantCustomName("  咩咩管家  ");
    assert.equal(saved, "咩咩管家");
    assert.equal(assistantAvatarStore.get().customName, "咩咩管家");
    assert.equal(memStorage.get("herdr.assistantCustomName"), "咩咩管家");
    assert.equal(resolveAssistantDisplayName(saved, "小羊"), "咩咩管家");

    const longInput = "一二三四五六七八九十一二三四五六七八九十超出部分";
    const capped = setAssistantCustomName(longInput);
    assert.equal(Array.from(capped).length, MAX_ASSISTANT_CUSTOM_NAME_LEN);

    const reset = setAssistantCustomName("   ");
    assert.equal(reset, "");
    assert.equal(assistantAvatarStore.get().customName, "");
    assert.equal(memStorage.has("herdr.assistantCustomName"), false);
    assert.equal(resolveAssistantDisplayName(reset, null), "小羊");
  } finally {
    setAssistantCustomName("");
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: prevLocalStorage,
    });
  }

  // 3) Clean nameless 8-avatar grid + inline custom-nickname input + AssistantView wiring
  const chooserSrc = readFileSync(resolve(DESKTOP_ROOT, "src/components/AssistantAvatarChooser.tsx"), "utf8");
  const assistantViewSrc = readFileSync(resolve(DESKTOP_ROOT, "src/views/AssistantView.tsx"), "utf8");
  assert.doesNotMatch(chooserSrc, /asst-companion-card-name|asst-companion-card-sub/);
  assert.doesNotMatch(chooserSrc, /阿墨|阿狐/);
  assert.match(chooserSrc, /data-testid="assistant-custom-name-input"/);
  assert.match(chooserSrc, /placeholder=\{DEFAULT_ASSISTANT_CUSTOM_NAME\}/);
  assert.match(chooserSrc, /resolveAssistantDisplayName/);
  assert.match(assistantViewSrc, /resolveAssistantDisplayName/);

  // 4) Plain Chinese execution trace mode labels (精简流 / 极简 / 完整), zero cryptic DS 流 / T3 轨
  assert.deepEqual(
    COMPACT_TRACE_STYLE_OPTIONS.map((o) => [o.value, o.label, o.shortLabel]),
    [
      ["deepseek", "精简流", "精简流"],
      ["t3", "极简", "极简"],
      ["detailed", "完整", "完整"],
    ],
  );
  for (const rel of [
    "src/lib/compactTraceMode.ts",
    "src/components/CompactTraceViewport.tsx",
    "src/styles/compact-trace.css",
  ]) {
    const src = readFileSync(resolve(DESKTOP_ROOT, rel), "utf8");
    assert.doesNotMatch(src, /DS 流|T3 轨|DeepSeek 精简流|T3 极简轨/, `${rel} must not contain legacy DS 流 / T3 轨 labels`);
  }
});
