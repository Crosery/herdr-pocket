import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import { beforeEach, describe, test } from "node:test";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { assertProperty, makeGen } from "../../../tests/_pbt.ts";
import {
  buildOnboardingChecklistItems,
  createDefaultOnboardingState,
  getOnboardingProgress,
  incrementOnboardingReplayCount,
  markOnboardingStepCompleted,
  normalizeOnboardingState,
  ONBOARDING_STATE_VERSION,
  ONBOARDING_STEPS,
  onboardingStateStore,
  resetOnboardingState,
  setOnboardingChecklistDismissed,
  syncOnboardingAutoChecks,
} from "../src/lib/onboardingState.ts";
import { clampFloatingRect } from "../src/lib/viewportClamp.ts";
import {
  partitionSettingsViewSections,
  SETTINGS_ADVANCED_SECTION_IDS,
  SETTINGS_BASIC_LABELS,
  SETTINGS_BASIC_SECTION_ORDER,
} from "../src/views/settings/settingsGroups.ts";

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) return { format: "module", source: "export default '';", shortCircuit: true };
    if (!url.endsWith(".tsx")) return nextLoad(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});

const DESKTOP_ROOT = resolve(import.meta.dirname, "..");
const MOBILE_ROOT = resolve(import.meta.dirname, "../../mobile");
const EMOJI_RE = /\p{Extended_Pictographic}/u;

const { GUIDED_TOUR_STOPS } = await import("../src/lib/guidedTour.ts");
const { UnifiedOnboardingFlow } = await import("../src/components/UnifiedOnboardingFlow.tsx");
const { SetupChecklistPill, SetupChecklistRestoreButton } = await import(
  "../src/components/SetupChecklistPill.tsx"
);
const { EmptyStateCard } = await import("../src/components/EmptyStateCard.tsx");
const { ChatTerminalModeSwitch } = await import("../src/components/ChatTerminalModeSwitch.tsx");
const { SettingsView } = await import("../src/views/SettingsView.tsx");
const { ToastProvider } = await import("../src/components/PocketUI.tsx");

function readDesktop(rel: string): string {
  return readFileSync(resolve(DESKTOP_ROOT, rel), "utf8");
}

function parseCssVarInt(css: string, name: string): number {
  const re = new RegExp(`${name}:\\s*(\\d+)\\s*;`);
  const match = css.match(re);
  assert.ok(match, `missing CSS variable ${name}`);
  return Number(match[1]);
}

beforeEach(() => {
  resetOnboardingState();
});

describe("Deliverable 1: Sidebar S6 dormant row scrollport clip fix", () => {
  test("shell.css compacts dormant rows and adds scroll-padding-bottom without breaking sticky/mask invariants", () => {
    const css = readDesktop("src/styles/shell.css");
    assert.match(css, /\.v3-block-agents\s+\.v3-block-body\s*\{[^}]*scroll-padding-top:\s*32px;/);
    assert.match(css, /\.v3-block-agents\s+\.v3-block-body\s*\{[^}]*scroll-padding-bottom:\s*12px;/);
    assert.match(css, /\.v3-block-agents\s+\.v3-block-body\s*\{[^}]*padding-bottom:\s*12px;/);
    assert.match(css, /\.v3-agent\.is-dormant\.has-sub\s*\{[^}]*min-height:\s*36px;/);
    const bodyBlock = css.slice(css.indexOf("\n.v3-block-body {"), css.indexOf("}", css.indexOf("\n.v3-block-body {")));
    assert.equal(bodyBlock.includes("mask-image"), false);
  });
});

describe("Deliverable 2: Centralized Z-Index Layer Scale", () => {
  test("tokens.css defines strictly monotonic z-index tokens and tour layers strictly above popovers/modals", () => {
    const tokens = readDesktop("src/styles/tokens.css");
    const layers = [
      "--z-base",
      "--z-sticky",
      "--z-popover",
      "--z-drawer",
      "--z-modal",
      "--z-tour",
      "--z-call",
      "--z-toast",
    ].map((name) => ({ name, value: parseCssVarInt(tokens, name) }));

    for (let i = 1; i < layers.length; i += 1) {
      assert.ok(
        layers[i]!.value > layers[i - 1]!.value,
        `${layers[i]!.name} (${layers[i]!.value}) must be > ${layers[i - 1]!.name} (${layers[i - 1]!.value})`,
      );
    }

    const tutorialCss = readDesktop("src/styles/tutorial.css");
    const guidedTourCss = readDesktop("src/styles/guided-tour.css");
    const appCss = readDesktop("src/styles/app.css");
    const fileEditorCss = readDesktop("src/styles/file-editor.css");
    const callCss = readDesktop("src/styles/assistant-call.css");

    assert.match(tutorialCss, /\.tour-layer\s*\{[^}]*z-index:\s*var\(--z-tour,/);
    assert.match(tutorialCss, /\.tour-card\s*\{[^}]*z-index:\s*calc\(var\(--z-tour,/);
    assert.match(guidedTourCss, /\.driver-overlay\s*\{[^}]*z-index:\s*var\(--z-tour,/);
    assert.match(guidedTourCss, /\.driver-popover\.pk-guided-tour-popover\s*\{[^}]*z-index:\s*calc\(var\(--z-tour,/);
    assert.match(appCss, /\.pk-select-content\s*\{[^}]*z-index:\s*var\(--z-popover,/);
    assert.match(fileEditorCss, /\.pocket-monaco-popover\s*\{[^}]*z-index:\s*var\(--z-popover,/);
    assert.match(callCss, /\.asst-avatar-picker-backdrop\s*\{[^}]*z-index:\s*var\(--z-modal,/);
  });
});

describe("Deliverable 3: driver.js contextual 3-stop mini-tours", () => {
  test("every surface defines exactly 3 stops with zero emoji", () => {
    const surfaces = ["workbench", "assistant", "split-browser"] as const;
    for (const surface of surfaces) {
      const stops = GUIDED_TOUR_STOPS[surface];
      assert.equal(stops.length, 3, `${surface} should have 3 focused stops`);
      for (const stop of stops) {
        assert.ok(stop.title.trim().length > 0);
        assert.ok(stop.description.trim().length > 0);
        assert.equal(EMOJI_RE.test(stop.title + stop.description), false);
      }
    }
  });
});

describe("Deliverable 4: Unified onboarding state, 3-step flow, checklist & empty state", () => {
  test("normalizeOnboardingState recovers from malformed inputs and keeps invariants", () => {
    assert.deepEqual(normalizeOnboardingState(null), createDefaultOnboardingState());
    assert.deepEqual(normalizeOnboardingState("bad"), createDefaultOnboardingState());
    const recovered = normalizeOnboardingState({
      version: 99,
      completedSteps: ["connect", "bogus", "connect", "phone"],
      dismissedChecklist: 1,
      replayCount: -4,
    });
    assert.equal(recovered.version, ONBOARDING_STATE_VERSION);
    assert.deepEqual(recovered.completedSteps, ["connect", "phone"]);
    assert.equal(recovered.dismissedChecklist, true);
    assert.equal(recovered.replayCount, 0);
  });

  test("store helpers handle completion, auto-checks, dismiss/restore, and replay count", () => {
    markOnboardingStepCompleted("connect");
    markOnboardingStepCompleted("connect");
    assert.deepEqual(onboardingStateStore.get().completedSteps, ["connect"]);

    syncOnboardingAutoChecks({
      hasConnectedComputer: true,
      hasOpenedWorkspace: true,
      hasPairedPhone: false,
    });
    const progress = getOnboardingProgress(onboardingStateStore.get());
    assert.equal(progress.completed, 2);
    assert.equal(progress.total, ONBOARDING_STEPS.length);
    assert.equal(progress.allRequiredDone, true);
    assert.equal(progress.allDone, false);

    setOnboardingChecklistDismissed(true);
    assert.equal(onboardingStateStore.get().dismissedChecklist, true);
    setOnboardingChecklistDismissed(false);
    assert.equal(onboardingStateStore.get().dismissedChecklist, false);

    incrementOnboardingReplayCount();
    incrementOnboardingReplayCount();
    assert.equal(onboardingStateStore.get().replayCount, 2);

    const items = buildOnboardingChecklistItems(onboardingStateStore.get());
    assert.equal(items.length, 3);
    assert.equal(items[0]?.completed, true);
    assert.equal(items[1]?.completed, true);
    assert.equal(items[2]?.completed, false);
    assert.equal(items[2]?.optional, true);
  });

  test("UnifiedOnboardingFlow, SetupChecklistPill, EmptyStateCard render zero-emoji reversible UI", () => {
    const flowHtml = renderToStaticMarkup(
      h(UnifiedOnboardingFlow, {
        step: "phone",
        localComputerName: "Demo Mac",
        localOnline: true,
        recentWorkspaces: [{ id: "w1", label: "demo-app", path: "/workspace/demo-app" }],
      }),
    );
    assert.match(flowHtml, /data-testid="uof-back-btn"/);
    assert.match(flowHtml, /data-testid="uof-later-btn"/);
    assert.match(flowHtml, /稍后再说/);
    assert.equal(EMOJI_RE.test(flowHtml), false);

    const checklistHtml = renderToStaticMarkup(
      h(SetupChecklistPill, { defaultOpen: true, onReplayGuide: () => {} }),
    );
    assert.match(checklistHtml, /data-testid="setup-checklist-dismiss-btn"/);
    assert.match(checklistHtml, /data-testid="setup-checklist-replay-btn"/);
    assert.equal(EMOJI_RE.test(checklistHtml), false);

    setOnboardingChecklistDismissed(true);
    assert.equal(renderToStaticMarkup(h(SetupChecklistPill, { defaultOpen: true })), "");
    const restoreHtml = renderToStaticMarkup(h(SetupChecklistRestoreButton));
    assert.match(restoreHtml, /恢复上手清单/);

    const emptyHtml = renderToStaticMarkup(
      h(EmptyStateCard, {
        title: "还没有打开的对话",
        description: "点击下方按钮即可直接开始",
        primaryLabel: "新建对话",
        onPrimaryAction: () => {},
        secondaryChips: [
          { id: "c1", label: "导入工作区", onClick: () => {} },
          { id: "c2", label: "连接电脑", onClick: () => {} },
          { id: "c3", label: "应被截断的第三项", onClick: () => {} },
        ],
      }),
    );
    assert.match(emptyHtml, /data-testid="empty-state-card-primary"/);
    assert.match(emptyHtml, /data-testid="empty-state-card-chip-c1"/);
    assert.match(emptyHtml, /data-testid="empty-state-card-chip-c2"/);
    assert.doesNotMatch(emptyHtml, /data-testid="empty-state-card-chip-c3"/);
    assert.equal(EMOJI_RE.test(emptyHtml), false);
  });
});

describe("Deliverable 5: Settings progressive disclosure (5 Basic + collapsible Advanced drawer)", () => {
  test("partitions 12 sections into exact 5 Basic labels + 7 Advanced sections", () => {
    const allIds = [
      "general",
      "connection",
      "quotas",
      "voice",
      "notifications",
      "plugins",
      "browser",
      "updates",
      "performance",
      "logs",
      "experimental",
      "about",
    ].map((id) => ({ id }));
    const { basic, advanced } = partitionSettingsViewSections(allIds);
    assert.deepEqual(
      basic.map((x) => x.id),
      [...SETTINGS_BASIC_SECTION_ORDER],
    );
    assert.equal(basic.length, 5);
    assert.equal(advanced.length, 7);
    assert.equal(SETTINGS_ADVANCED_SECTION_IDS.has("voice"), true);
    assert.equal(SETTINGS_BASIC_LABELS.general, "通用与外观");
    assert.equal(SETTINGS_BASIC_LABELS.updates, "更新与关于");
  });

  test("SettingsView hides Advanced drawer by default and auto-expands on deep-linked advanced section", () => {
    const basicHtml = renderToStaticMarkup(
      h(
        ToastProvider,
        null,
        h(SettingsView, {
          section: "general",
          onSection: () => {},
          mobileLayout: false,
          onPairPhone: () => {},
          onConnectRelay: () => {},
          onReopenGuide: () => {},
        }),
      ),
    );
    assert.match(basicHtml, /data-testid="settings-advanced-toggle"/);
    assert.match(basicHtml, /aria-expanded="false"/);
    assert.doesNotMatch(basicHtml, /data-testid="settings-advanced-drawer"/);
    assert.match(basicHtml, /data-testid="settings-replay-guide-btn"/);
    assert.equal(EMOJI_RE.test(basicHtml), false);

    const advancedHtml = renderToStaticMarkup(
      h(
        ToastProvider,
        null,
        h(SettingsView, {
          section: "plugins",
          onSection: () => {},
          mobileLayout: false,
          onPairPhone: () => {},
          onConnectRelay: () => {},
          onReopenGuide: () => {},
        }),
      ),
    );
    assert.match(advancedHtml, /data-testid="settings-advanced-drawer"/);
    assert.match(advancedHtml, /data-testid="settings-nav-item-plugins"/);
  });
});

describe("Deliverable 6: ChatTerminalModeSwitch & viewportClamp", () => {
  test("ChatTerminalModeSwitch renders explicit active state and shortcut tooltip", () => {
    const chatHtml = renderToStaticMarkup(
      h(ChatTerminalModeSwitch, { mode: "chat", onChange: () => {} }),
    );
    assert.match(chatHtml, /data-mode="chat"/);
    assert.match(chatHtml, /对话/);
    assert.match(chatHtml, /终端/);
    assert.match(chatHtml, /⌘E/);
    assert.equal(EMOJI_RE.test(chatHtml), false);

    const termHtml = renderToStaticMarkup(
      h(ChatTerminalModeSwitch, { mode: "term", onChange: () => {} }),
    );
    assert.match(termHtml, /data-mode="term"/);
  });

  test("PBT: clampFloatingRect keeps every floating surface inside viewport bounds", () => {
    assert.deepEqual(
      clampFloatingRect({ x: -120, y: -40, width: 220, height: 180, viewportWidth: 1280, viewportHeight: 800, margin: 8 }),
      { left: 8, top: 8, maxWidth: 1264, maxHeight: 784, clampedX: true, clampedY: true },
    );

    assertProperty(
      makeGen((rng) => ({
        value: {
          x: rng.int(-500, 2000),
          y: rng.int(-500, 2000),
          width: rng.int(40, 1600),
          height: rng.int(40, 1200),
          viewportWidth: rng.int(240, 1920),
          viewportHeight: rng.int(240, 1200),
          margin: rng.int(0, 24),
        },
        children: () => [],
      })),
      (input) => {
        const res = clampFloatingRect(input);
        const effW = Math.min(input.width, res.maxWidth);
        const effH = Math.min(input.height, res.maxHeight);
        assert.ok(res.left >= input.margin, `left ${res.left} < margin ${input.margin}`);
        assert.ok(res.top >= input.margin, `top ${res.top} < margin ${input.margin}`);
        assert.ok(res.left + effW <= input.viewportWidth - input.margin + 0.001);
        assert.ok(res.top + effH <= input.viewportHeight - input.margin + 0.001);
      },
      { name: "viewport-clamp-bounds", runs: 150, seed: 20260420 },
    );
  });

  test("MobileUnifiedOnboarding enforces zero emoji and max 2 empty-state chips", () => {
    const mobileSrc = readFileSync(
      resolve(MOBILE_ROOT, "src/components/MobileUnifiedOnboarding.tsx"),
      "utf8",
    );
    assert.equal(EMOJI_RE.test(mobileSrc), false);
    assert.match(mobileSrc, /secondaryChips\.slice\(0,\s*2\)/);
    assert.match(mobileSrc, /稍后再说/);
  });
});
