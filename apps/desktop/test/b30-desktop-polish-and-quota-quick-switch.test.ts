/**
 * Deterministic unit, seeded PBT, and SSR regression suite for v0.3.46-beta.30 Desktop Polish:
 *   1. PocketDroplet viewport-clamped mascot-avoidance placement (`dropletPlacement.ts`).
 *   2. Assistant quiet single-line execution trace & 1-line settled summary (`assistantTraceSummary.ts`).
 *   3. Composer clearance >= 108px, 44px top fade mask, and inner-clamped jump-to-latest button.
 *   4. Desktop Settings 4-group metadata & progressive disclosure (`settingsGroups.ts`).
 *   5. Desktop 1-2 step quota quick-switch, 1-click switch+recover (Touchpoints A/B/C),
 *      auto-switch policy, and zero-terminal managed login (`accountRecoveryClient.ts` + UI).
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import { afterEach, describe, test } from "node:test";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type {
  Agent,
  AssistantItem,
  HostQuotaProviderGroup,
  RegisteredAccountView,
} from "@herdr-pocket/protocol";
import { assertProperty, makeGen } from "../../../tests/_pbt.ts";
import {
  computeDropletPlacement,
  DROPLET_SAFE_RIGHT_INSET_PX,
  DROPLET_SAFE_RIGHT_TOP_PX,
  DROPLET_VIEWPORT_MARGIN_PX,
  formatDropletSingleLine,
  rectsOverlapWithPad,
  type DropletRectLike,
} from "../src/lib/dropletPlacement.ts";
import {
  ASSISTANT_QUIET_MAX_FILE_PILLS,
  buildQuietAssistantLiveSummary,
  buildQuietAssistantSettledSummary,
  resolveAssistantTraceRenderMode,
} from "../src/lib/assistantTraceSummary.ts";
import {
  ASST_COMPOSER_CLEARANCE_CSS_VAR,
  COMPOSER_CLEARANCE_EXTRA_PAD_PX,
  computeComposerClearancePx,
  formatComposerClearanceCssValue,
  MAX_COMPOSER_CLEARANCE_PX,
  MIN_COMPOSER_CLEARANCE_PX,
  syncComposerClearanceCssVar,
} from "../src/lib/composerClearance.ts";
import { buildAssistantActivityGroupRow } from "../src/lib/assistantExecProgress.ts";
import {
  resetCompactTraceStyleForTest,
  setCompactTraceStyle,
} from "../src/lib/compactTraceMode.ts";
import {
  buildSettingsNavGroups,
  filterSettingsNavGroups,
  resolveBrowserCookieDisclosure,
  resolveNotificationsDisclosure,
  resolveQuotaAlertsDisclosure,
  SETTINGS_NAV_GROUP_LABELS,
} from "../src/views/settings/settingsGroups.ts";
import {
  fetchHostAutoSwitchPolicy,
  findQuotaStuckAgentsForProvider,
  formatShortAccountAlias,
  formatSwitchAndRecoverFeedback,
  managedProviderForHarness,
  pickBestBackupAccount,
  pollManagedAccountLogin,
  recoverStuckAgents,
  resetAccountPolicyStoreForTest,
  startManagedAccountLogin,
  switchAndRecoverAccount,
  updateHostAutoSwitchPolicy,
} from "../src/lib/accountRecoveryClient.ts";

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

const DESKTOP_SRC = resolve(import.meta.dirname, "../src");
const EMOJI_RE = /\p{Extended_Pictographic}/u;

const { PocketDroplet } = await import("../src/components/PocketDroplet.tsx");
const { AssistantTurnProgressPreview } = await import("../src/views/AssistantView.tsx");
const { QuotaAlertDock } = await import("../src/components/QuotaAlertDock.tsx");
const { ChatAgentErrorCard } = await import("../src/components/ChatAgentErrorCard.tsx");
const { QuotaQuickSwitchSection, QuotasAutoRecoveryControls } = await import(
  "../src/components/QuotaQuickSwitchSection.tsx"
);
const { ToastProvider } = await import("../src/components/PocketUI.tsx");
const { attentionStore, resetAttentionRuntimeForTest } = await import("../src/lib/attentionCenter.ts");
const { clearHostQuotasStoreForTest, setHostQuotasSnapshot } = await import("../src/lib/hostQuotasStore.ts");
const { fetchHostAccounts, resetAccountRegistryStoreForTest } = await import(
  "../src/lib/accountRegistryStore.ts"
);
const { liveStore, settingsStore } = await import("../src/lib/store.ts");
const { shellStore } = await import("../src/shell/shellStore.ts");

function wrapToast(node: ReturnType<typeof h>) {
  return h(ToastProvider, null, node);
}

function makeAccount(patch: Partial<RegisteredAccountView>): RegisteredAccountView {
  return {
    id: "acc-1",
    provider: "google",
    hostId: "host-a",
    hostName: "Studio",
    label: "主账号",
    maskedEmail: "al***@example.com",
    isActive: false,
    switchable: true,
    slotAvailable: true,
    status: "ok",
    primaryRemainPct: 80,
    lastProbedAt: 1_760_000_000_000,
    ...patch,
  };
}

function makeAgent(patch: Partial<Agent>): Agent {
  return {
    key: "host-a/hc:1",
    deviceId: "host-a",
    localId: "1",
    source: "hc",
    harness: "agy",
    isShell: false,
    name: "task-1",
    where: "/workspace/demo",
    status: "idle",
    errored: false,
    updatedAt: 1_760_000_000_000,
    ...patch,
  };
}

afterEach(() => {
  resetCompactTraceStyleForTest();
  resetAttentionRuntimeForTest();
  clearHostQuotasStoreForTest();
  resetAccountRegistryStoreForTest();
  resetAccountPolicyStoreForTest();
  liveStore.set({ agents: {}, devices: {}, spaces: {} });
  shellStore.set({ workbenchMode: "work", settings: null });
  settingsStore.set({ notifications: true });
});

describe("Item 1: PocketDroplet intelligent mascot avoidance & viewport clamping", () => {
  test("docks to top-right safe area on assistant stage and keeps top-center on workspace pages", () => {
    const asst = computeDropletPlacement({
      viewportW: 1440,
      viewportH: 900,
      isAssistantStage: true,
      mascotAnchorRect: { left: 691, top: 24, right: 749, bottom: 82, width: 58, height: 58 },
    });
    assert.equal(asst.anchor, "top-right");
    assert.equal(asst.top, DROPLET_SAFE_RIGHT_TOP_PX);
    assert.equal(asst.right, DROPLET_SAFE_RIGHT_INSET_PX);
    assert.equal(asst.avoidsMascot, true);

    const work = computeDropletPlacement({
      viewportW: 1440,
      viewportH: 900,
      isAssistantStage: false,
      mascotAnchorRect: null,
    });
    assert.equal(work.anchor, "top-center");
    assert.equal(work.avoidsMascot, false);
    assert.equal(work.right, null);
  });

  test("PBT: across 120 viewports (390..1920) & centered mascot anchors, droplet NEVER overlaps mascot or clips viewport", () => {
    const gen = makeGen((rng) => {
      const vw = rng.int(390, 1920);
      const vh = rng.int(600, 1200);
      const mascotW = rng.int(52, 84);
      const mascotH = rng.int(52, 84);
      const mascotTop = rng.int(16, 42);
      const mascotLeft = Math.round((vw - mascotW) / 2);
      return {
        value: {
          vw,
          vh,
          dropletW: rng.int(220, 420),
          dropletH: rng.int(30, 40),
          mascot: {
            left: mascotLeft,
            top: mascotTop,
            right: mascotLeft + mascotW,
            bottom: mascotTop + mascotH,
            width: mascotW,
            height: mascotH,
          } satisfies DropletRectLike,
        },
        children: () => [],
      };
    });

    assertProperty(
      gen,
      ({ vw, vh, dropletW, dropletH, mascot }) => {
        const res = computeDropletPlacement({
          viewportW: vw,
          viewportH: vh,
          dropletW,
          dropletH,
          mascotAnchorRect: mascot,
          isAssistantStage: true,
        });
        assert.equal(res.anchor, "top-right");
        const actualW = Math.min(dropletW, res.maxWidth);
        const rightEdge = vw - (res.right ?? DROPLET_SAFE_RIGHT_INSET_PX);
        const leftEdge = rightEdge - actualW;
        const placed: DropletRectLike = {
          left: leftEdge,
          top: res.top,
          right: rightEdge,
          bottom: res.top + dropletH,
          width: actualW,
          height: dropletH,
        };
        assert.ok(placed.left >= DROPLET_VIEWPORT_MARGIN_PX - 1, `left clipped: ${JSON.stringify(placed)}`);
        assert.ok(placed.right <= vw - DROPLET_VIEWPORT_MARGIN_PX + 1, `right clipped: ${JSON.stringify(placed)}`);
        assert.ok(placed.top >= DROPLET_VIEWPORT_MARGIN_PX, `top clipped: ${JSON.stringify(placed)}`);
        assert.ok(placed.bottom <= vh - DROPLET_VIEWPORT_MARGIN_PX, `bottom clipped: ${JSON.stringify(placed)}`);
        assert.equal(
          rectsOverlapWithPad(placed, mascot, 0),
          false,
          `droplet ${JSON.stringify(placed)} overlapped mascot ${JSON.stringify(mascot)}`,
        );
      },
      { name: "droplet-never-overlaps-mascot", runs: 120, seed: 20261230 },
    );
  });

  test("PocketDroplet SSR switches placement to top-right compact corner on assistant stage without breaking work mode", () => {
    const line = formatDropletSingleLine({
      deviceLabel: "Studio",
      title: "主控会话\n换行测试",
      subtitle: "这是一段非常非常非常非常长需要单行截断的提示副文案信息",
      compactCorner: true,
    });
    assert.equal(line.titleText, "Studio · 主控会话 换行测试");
    assert.ok(!line.titleText.includes("\n") && !line.subtitleText.includes("\n"));
    assert.ok(line.subtitleText.endsWith("…"));

    const liveAgent = makeAgent({
      key: "host-a/job",
      status: "blocked",
      statusKind: "approval",
      interaction: { kind: "permission", source: "structured_tool", prompt: "允许执行构建？" },
    });
    liveStore.set({ agents: { "host-a": [liveAgent] } });
    const item = {
      id: "attn-1",
      agentKey: liveAgent.key,
      category: "approval" as const,
      title: "构建审批",
      subtitle: "允许执行构建？",
      deviceLabel: "Studio",
      ts: 1_760_000_000_000,
    };
    attentionStore.set({ items: [item], peek: item, windowFocused: true });

    shellStore.set({ workbenchMode: "assistant" });
    const asstHtml = renderToStaticMarkup(h(PocketDroplet));
    assert.match(asstHtml, /data-placement="top-right"/);
    assert.match(asstHtml, /is-corner-right/);
    assert.match(asstHtml, /is-compact-corner/);

    shellStore.set({ workbenchMode: "work" });
    const workHtml = renderToStaticMarkup(h(PocketDroplet));
    assert.match(workHtml, /data-placement="top-center"/);
    assert.doesNotMatch(workHtml, /is-corner-right/);
  });
});

describe("Item 2: Assistant quiet single-line execution trace & 1-line settled summary", () => {
  test("respects explicit user trace style and defaults real AssistantView to quiet single-line collapsed t3 capsule", () => {
    assert.equal(resolveAssistantTraceRenderMode("detailed", { quietDefault: true }), "t3");
    assert.equal(resolveAssistantTraceRenderMode("detailed", { quietDefault: false }), "deepseek");
    assert.equal(resolveAssistantTraceRenderMode("deepseek", { quietDefault: true }), "deepseek");
    assert.equal(resolveAssistantTraceRenderMode("t3", { quietDefault: false }), "t3");

    const baseTs = 1_760_000_000_000;
    const liveItem: AssistantItem = {
      id: "asst-quiet-live",
      ts: baseTs + 22_000,
      role: "assistant",
      text: "",
      thinking: "I should run ps -eo pid,lstart,command to inspect every antigravity process on disk.",
      thinkingStreaming: true,
      streaming: true,
      traceSteps: [
        { id: "s1", kind: "command", title: "运行命令 · ps -eo pid,lstart,command", status: "running", startedAt: baseTs },
      ],
    };

    resetCompactTraceStyleForTest("detailed");
    const quietLiveHtml = renderToStaticMarkup(
      h(AssistantTurnProgressPreview, { item: liveItem, isTurnActive: true, turnStartedAt: baseTs, quietDefault: true }),
    );
    assert.match(quietLiveHtml, /data-trace-style="t3"/);
    assert.match(quietLiveHtml, /data-quiet-summary="1"/);
    assert.match(quietLiveHtml, /aria-expanded="false"/, "quiet live capsule must start collapsed");
    assert.doesNotMatch(quietLiveHtml, /data-testid="compact-trace-t3-cards"/);
    assert.doesNotMatch(quietLiveHtml, /ps -eo pid,lstart,command/, "must not dump raw shell commands into main feed");
    assert.match(quietLiveHtml, /正在检查运行状态/);

    // Explicit user preference (`精简流` = deepseek) is honored even with quietDefault
    setCompactTraceStyle("deepseek");
    const userPrefHtml = renderToStaticMarkup(
      h(AssistantTurnProgressPreview, { item: liveItem, isTurnActive: true, turnStartedAt: baseTs, quietDefault: true }),
    );
    assert.match(userPrefHtml, /data-trace-style="deepseek"/);
  });

  test("settled quiet summary compresses long 105-step trace into 1 calm line + at most 2 file pills", () => {
    const baseTs = 1_760_000_000_000;
    const steps = Array.from({ length: 105 }, (_, i) => ({
      id: `st-${i}`,
      kind: i % 5 === 0 ? "edit" : i % 3 === 0 ? "read" : "command",
      title: i % 5 === 0 ? `编辑文件 src/mod${i % 6}.ts` : `执行命令 #${i}`,
      detail: `src/mod${i % 6}.ts`,
      status: "done" as const,
      startedAt: baseTs + i * 3_500,
      durationMs: 3_500,
    }));
    const settledItem: AssistantItem = {
      id: "asst-quiet-done",
      ts: baseTs + 376_000,
      role: "assistant",
      text: "全部处理完成。",
      streaming: false,
      traceSteps: steps,
    };
    const row = buildAssistantActivityGroupRow(settledItem, { isTurnActive: false, startedAt: baseTs });
    // Populate edit paths to exercise file-pill capping
    row.tools.slice(0, 6).forEach((t, idx) => {
      t.category = "edit";
      t.input = { Path: `apps/desktop/src/file${idx}.ts`, Target: "a", Replacement: "b\nc" };
    });

    const summary = buildQuietAssistantSettledSummary(row, 376);
    assert.equal(summary.lead, "已完成");
    assert.equal(summary.stepCount, 105);
    assert.equal(summary.durationLabel, "6 分 16 秒");
    assert.equal(summary.line, "已完成 · 105 步 · 6 分 16 秒");
    assert.ok(summary.filePills.length <= ASSISTANT_QUIET_MAX_FILE_PILLS);
    assert.equal(summary.filePills.length, 2);

    const liveSummary = buildQuietAssistantLiveSummary(row, [], 22);
    assert.equal(liveSummary.line, "正在整理结果并规划下一步 · 22 秒");
  });
});

describe("Item 3: Composer clearance >= 108px, 44px fade mask & inner-clamped jump-to-latest", () => {
  test("PBT: computeComposerClearancePx stays >= 108px and syncComposerClearanceCssVar is idempotent", () => {
    assert.equal(computeComposerClearancePx(0), MIN_COMPOSER_CLEARANCE_PX);
    assert.equal(computeComposerClearancePx(-12), MIN_COMPOSER_CLEARANCE_PX);
    assert.equal(computeComposerClearancePx(68), MIN_COMPOSER_CLEARANCE_PX);
    assert.equal(computeComposerClearancePx(120), 120 + COMPOSER_CLEARANCE_EXTRA_PAD_PX);
    assert.equal(computeComposerClearancePx(999), MAX_COMPOSER_CLEARANCE_PX);
    assert.equal(formatComposerClearanceCssValue(70), `${MIN_COMPOSER_CLEARANCE_PX}px`);

    assertProperty(
      makeGen((rng) => ({ value: rng.int(-20, 400), children: () => [] })),
      (hPx) => {
        const c = computeComposerClearancePx(hPx);
        assert.ok(c >= MIN_COMPOSER_CLEARANCE_PX && c <= MAX_COMPOSER_CLEARANCE_PX);
        if (hPx > 0 && hPx + COMPOSER_CLEARANCE_EXTRA_PAD_PX <= MAX_COMPOSER_CLEARANCE_PX) {
          assert.ok(c >= hPx + COMPOSER_CLEARANCE_EXTRA_PAD_PX);
        }
      },
      { name: "composer-clearance-bounds", runs: 100, seed: 20261231 },
    );

    const vals = new Map<string, string>();
    const target = {
      style: {
        getPropertyValue: (k: string) => vals.get(k) ?? "",
        setProperty: (k: string, v: string) => { vals.set(k, v); },
      },
    };
    assert.equal(syncComposerClearanceCssVar(target, 110), true);
    assert.equal(vals.get(ASST_COMPOSER_CLEARANCE_CSS_VAR), "130px");
    assert.equal(syncComposerClearanceCssVar(target, 110), false, "identical value must not re-write style");
  });

  test("assistant-call.css sets 108px clearance fallback, 44px top fade mask, and inner right-edge jump-to-latest clamp", () => {
    const css = readFileSync(resolve(DESKTOP_SRC, "styles/assistant-call.css"), "utf8");
    assert.match(css, /var\(--asst-composer-clearance,\s*108px\)/);
    assert.match(css, /var\(--asst-scroll-fade-h,\s*44px\)/);
    assert.match(
      css,
      /\.asst-stage-lower\s+\.asst-composer-wrap\s+\.asst-jump-latest-btn\s*\{[^}]*left:\s*auto;[^}]*right:\s*14px;[^}]*top:\s*-44px;/s,
    );
  });
});

describe("Item 4: Settings 4-group metadata & progressive disclosure rules", () => {
  test("preserves exact 4 groups and 14 sections (retiring legacy assistant settings), supports search keywords, and hides disabled child rows", () => {
    const groups = buildSettingsNavGroups("macos");
    assert.deepEqual(groups.map((g) => g.label), [...SETTINGS_NAV_GROUP_LABELS]);
    const allIds = groups.flatMap((g) => g.items.map((i) => i.id));
    assert.equal(allIds.length, 14);
    assert.equal(new Set(allIds).size, 14);
    assert.equal(allIds.includes("assistant" as never), false);

    const quotaMatches = filterSettingsNavGroups(groups, "换号").flatMap((g) => g.items.map((i) => i.id));
    assert.deepEqual(quotaMatches, ["quotas"]);

    assert.deepEqual(
      resolveNotificationsDisclosure({ notificationsOn: false, alertSound: false, permission: "granted" }),
      { showFocusSuppress: false, showPermissionRow: false, showSoundGallery: false, showLongTaskChime: false },
    );
    assert.equal(
      resolveNotificationsDisclosure({ notificationsOn: false, alertSound: true, permission: "denied" }).showPermissionRow,
      true,
      "denied OS permission stays visible so user can unblock",
    );
    assert.deepEqual(
      resolveBrowserCookieDisclosure({ cookieImport: "ask", autoImportCookies: false }),
      { showCookieControls: true, showAutoImportSource: false },
    );
    assert.deepEqual(
      resolveBrowserCookieDisclosure({ cookieImport: "off", autoImportCookies: true }),
      { showCookieControls: false, showAutoImportSource: false },
    );
    assert.deepEqual(resolveQuotaAlertsDisclosure({ alertsEnabled: false }), { showThresholdRow: false });
    assert.deepEqual(resolveQuotaAlertsDisclosure({ alertsEnabled: true }), { showThresholdRow: true });
  });
});

describe("Item 5: Desktop 1-2 step quota quick-switch, 1-click recovery & managed login (Touchpoints A/B/C + Settings)", () => {
  test("pickBestBackupAccount & findQuotaStuckAgentsForProvider skip 0%/429/expired accounts and NEVER select healthy working agents", () => {
    const now = 1_760_000_000_000;
    const accounts: RegisteredAccountView[] = [
      makeAccount({ id: "active", isActive: true, primaryRemainPct: 0 }),
      makeAccount({ id: "zero-cool", primaryRemainPct: 0, primaryResetAt: now + 3_600_000 }),
      makeAccount({ id: "rate-429", primaryRemainPct: 95, retryAfterUntilMs: now + 600_000 }),
      makeAccount({ id: "expired", status: "expired", primaryRemainPct: 100 }),
      makeAccount({ id: "mid", primaryRemainPct: 55, maskedEmail: "mi***@example.com" }),
      makeAccount({ id: "best", primaryRemainPct: 92, maskedEmail: "lu***@example.com" }),
    ];

    const picked = pickBestBackupAccount(accounts, { provider: "google", hostId: "host-a", nowMs: now });
    assert.equal(picked.best?.id, "best");
    assert.equal(formatShortAccountAlias(picked.best!), "lu***@example.com");

    // Exhausted pool returns null + earliest reset timestamp
    const emptyPicked = pickBestBackupAccount(accounts.slice(0, 4), { provider: "google", hostId: "host-a", nowMs: now });
    assert.equal(emptyPicked.best, null);
    assert.equal(emptyPicked.earliestResetAt, now + 600_000);

    // Health protection: ONLY quota/rate_limit errored sessions are counted; healthy working Swarm sessions are 100% skipped
    const agents: Agent[] = [
      makeAgent({ key: "host-a/hc:1", harness: "agy", errored: true, statusNote: "Google AI Ultra 额度已耗尽" }),
      makeAgent({ key: "host-a/hc:2", harness: "antigravity", errored: true, statusNote: "429 rate limit exceeded" }),
      makeAgent({ key: "host-a/hc:3", harness: "agy", status: "working", errored: false, statusNote: "running swarm worker" }),
      makeAgent({ key: "host-a/hc:4", harness: "codex", errored: true, statusNote: "quota exhausted" }),
      makeAgent({ key: "host-a/hc:5", harness: "agy", errored: true, statusNote: "syntax error in build" }),
    ];
    const stuck = findQuotaStuckAgentsForProvider(agents, "google", "host-a");
    assert.deepEqual(stuck.map((a) => a.key), ["host-a/hc:1", "host-a/hc:2"]);
    assert.equal(managedProviderForHarness("agy"), "google");
    assert.equal(managedProviderForHarness("codex"), "codex");
    assert.equal(managedProviderForHarness("claude-code"), "claude");
  });

  test("RPC wrappers call exact shared contract methods for switchAndRecover, recoverStuck, policy.get|set, loginStart|loginPoll", async () => {
    const calls: Array<{ deviceId: string; method: string; params: unknown }> = [];
    const mockRpc = async (deviceId: string, method: string, params: unknown) => {
      calls.push({ deviceId, method, params });
      if (method === "accounts.switchAndRecover") {
        return {
          ok: true,
          provider: "google",
          activeAccountId: "acc-hi",
          activeAccountLabel: "lu***@example.com",
          activeRemainPct: 92,
          switched: true,
          rolledBack: false,
          recovery: {
            provider: "google",
            scope: "quota_stuck_only",
            resumed: [{ agentKey: "host-a/hc:1", localId: "1", harness: "agy", reason: "quota" }],
            continued: [{ agentKey: "host-a/hc:1", localId: "1", harness: "agy", reason: "quota", continued: true }],
            skippedHealthy: [{ agentKey: "host-a/hc:3", localId: "3", harness: "agy", reason: "healthy_working" }],
            failed: [],
            summaryText: "",
            durationMs: 420,
          },
          summaryText: "",
        };
      }
      if (method === "accounts.recoverStuck") {
        return {
          ok: true,
          scope: "quota_stuck_only",
          resumed: [],
          continued: [],
          skippedHealthy: [],
          failed: [],
          summaryText: "无受阻会话",
          durationMs: 12,
        };
      }
      if (method === "accounts.policy.get" || method === "accounts.policy.set") {
        const enabled = Boolean((params as { enabled?: boolean })?.enabled);
        return {
          policy: { enabled, minRemainPct: 15, cooldownMs: 120_000, autoContinue: true, updatedAt: 100 },
        };
      }
      if (method === "accounts.loginStart") {
        return {
          sessionId: "login-1",
          provider: "google",
          status: "awaiting_user",
          authUrl: "https://accounts.example.com/oauth",
          startedAt: 1,
          expiresAt: 600_001,
          updatedAt: 1,
        };
      }
      if (method === "accounts.loginPoll") {
        return {
          sessionId: "login-1",
          provider: "google",
          status: "completed",
          startedAt: 1,
          expiresAt: 600_001,
          updatedAt: 2,
        };
      }
      return {};
    };

    const host = { id: "host-a", name: "Studio" };
    const sw = await switchAndRecoverAccount(
      host,
      { provider: "google", accountId: "acc-hi", recoverStuck: true, autoContinue: true },
      { rpcCallImpl: mockRpc, fetchHostQuotasImpl: async () => null as never, fetchHostAccountsImpl: async () => ({ accounts: [], updatedAt: 1, loading: false }) },
    );
    assert.equal(sw.ok, true);
    const fb = formatSwitchAndRecoverFeedback(sw);
    assert.equal(fb.tone, "ok");
    assert.match(fb.text, /lu\*\*\*@example\.com/);
    assert.match(fb.text, /重拉 1 个受阻会话/);
    assert.match(fb.text, /跳过 1 个健康会话/);

    await recoverStuckAgents(host, { provider: "google" }, { rpcCallImpl: mockRpc });
    const pGet = await fetchHostAutoSwitchPolicy("host-a", { rpcCallImpl: mockRpc });
    assert.equal(pGet.policy.enabled, false);
    const pSet = await updateHostAutoSwitchPolicy("host-a", { enabled: true }, { rpcCallImpl: mockRpc });
    assert.equal(pSet.policy.enabled, true);
    const loginStart = await startManagedAccountLogin(host, "google", undefined, { rpcCallImpl: mockRpc });
    assert.equal(loginStart.sessionId, "login-1");
    await pollManagedAccountLogin(host, "login-1", false, {
      rpcCallImpl: mockRpc,
      fetchHostAccountsImpl: async () => ({ accounts: [], updatedAt: 2, loading: false }),
    });

    assert.deepEqual(
      calls.map((c) => c.method),
      [
        "accounts.switchAndRecover",
        "accounts.recoverStuck",
        "accounts.policy.get",
        "accounts.policy.set",
        "accounts.loginStart",
        "accounts.loginPoll",
      ],
    );
  });

  test("SSR Touchpoints A/B/C and Settings auto-recovery render cleanly with zero emojis and zero native form inputs", async () => {
    const now = Date.UTC(2026, 11, 30, 15, 0, 0);
    const host = { id: "host-a", name: "Studio" };
    const seededAccounts: RegisteredAccountView[] = [
      makeAccount({ id: "acc-0", isActive: true, primaryRemainPct: 0, maskedEmail: "cur***@example.com" }),
      makeAccount({ id: "acc-hi", isActive: false, primaryRemainPct: 92, maskedEmail: "lu***@example.com" }),
    ];

    await fetchHostAccounts(host, {
      forceRefresh: true,
      rpcCallImpl: (async () => ({ accounts: seededAccounts, updatedAt: now })) as never,
    });
    liveStore.set({
      devices: {
        "host-a": { id: "host-a", name: "Studio", kind: "host", online: true, sources: ["hc"] },
      },
      agents: {
        "host-a": [
          makeAgent({ key: "host-a/hc:1", harness: "agy", errored: true, statusNote: "Google AI Ultra 额度已耗尽" }),
          makeAgent({ key: "host-a/hc:2", harness: "agy", errored: true, statusNote: "429 rate limit" }),
        ],
      },
    });
    setHostQuotasSnapshot(
      "host-a",
      {
        updatedAt: now,
        sources: ["agy"],
        quotas: [{ provider: "google", source: "agy", label: "Gemini 5h", usedPct: 100, windowMinutes: 300 }],
      },
      "Studio",
    );

    // Touchpoint A: QuotaQuickSwitchSection
    const group: HostQuotaProviderGroup = {
      id: "google",
      providerKey: "google",
      source: "agy",
      brandProvider: "google",
      title: "Antigravity",
      shortLabel: "AGY",
      hostId: "host-a",
      hostIds: ["host-a"],
      hostNames: ["Studio"],
      bars: [],
      minRemainPct: 0,
      tone: "bad",
      alertSeverity: "exhausted",
    };
    const touchAHtml = renderToStaticMarkup(
      wrapToast(h(QuotaQuickSwitchSection, { group, hosts: [host], selectedHostId: "all", countdownNowMs: now })),
    );
    assert.match(touchAHtml, /data-testid="quota-quick-switch-section"/);
    assert.match(touchAHtml, /lu\*\*\*@example\.com/);
    assert.match(touchAHtml, /data-testid="quota-quick-switch-btn"/);
    assert.match(touchAHtml, /\+ 登录新账号/);

    // Touchpoint B: QuotaAlertDock 1-click recovery button
    const touchBHtml = renderToStaticMarkup(wrapToast(h(QuotaAlertDock, { variant: "desktop" })));
    assert.match(touchBHtml, /data-testid="quota-alert-quick-switch-btn"/);
    assert.match(touchBHtml, /一键换号续跑/);
    assert.match(touchBHtml, /lu\*\*\*@example\.com/);
    assert.match(touchBHtml, /92%/);
    assert.match(touchBHtml, /并续跑 2 个/);

    // Touchpoint C: ChatAgentErrorCard with backup vs without backup
    const noop = () => {};
    const touchCHtmlWithBackup = renderToStaticMarkup(
      h(ChatAgentErrorCard, {
        statusNote: "Google AI Ultra 额度已耗尽",
        onRetry: noop,
        onOpenTerminal: noop,
        onOpenQuotas: noop,
        backupAccountLabel: "lu***@example.com",
        backupRemainPct: 92,
        onSwitchAndRecover: noop,
      }),
    );
    assert.match(touchCHtmlWithBackup, /data-action="switch-and-recover"/);
    assert.match(touchCHtmlWithBackup, /换号并续跑/);
    assert.match(touchCHtmlWithBackup, /切至 lu\*\*\*@example\.com（剩 92%）/);

    const touchCHtmlNoBackup = renderToStaticMarkup(
      h(ChatAgentErrorCard, {
        statusNote: "Google AI Ultra 额度已耗尽",
        onRetry: noop,
        onOpenTerminal: noop,
        onOpenQuotas: noop,
        noBackupResetText: "2 小时后重置",
      }),
    );
    assert.match(touchCHtmlNoBackup, /暂无可用高额备用号 · 2 小时后重置/);
    assert.match(touchCHtmlNoBackup, /看额度 \/ 等重置/);

    // Settings QuotasAutoRecoveryControls
    const settingsHtml = renderToStaticMarkup(wrapToast(h(QuotasAutoRecoveryControls, { hosts: [host] })));
    assert.match(settingsHtml, /额度耗尽自动切换高额账号并续跑/);
    assert.match(settingsHtml, /登录新账号/);
    assert.match(settingsHtml, /批量重拉受阻会话/);

    for (const html of [touchAHtml, touchBHtml, touchCHtmlWithBackup, touchCHtmlNoBackup, settingsHtml]) {
      assert.equal(EMOJI_RE.test(html), false, "rendered UI must contain zero emojis");
      assert.doesNotMatch(html, /<select\b|<input[^>]*type="checkbox"/i, "must use Pocket primitives only");
    }
  });
});
