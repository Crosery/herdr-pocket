/**
 * Deterministic regression suite for v0.3.46-beta.30 Mobile Polish Wave:
 * 1. Default minimal Mobile UI (`mobileUiV3 = true`) with smooth upgrade & reversible Classic lock.
 * 2. Zero-noise 4-group Settings progressive disclosure & permission-denied CTA gating.
 * 3. Keyboard-frame-sync composer shell, swipe-down dismiss, burst-snap feathered stream & rect collision avoidance (PBT).
 * 4. 1-tap `在对话里修改` prompt builder & lightweight topic switcher contract.
 * 5. 1-2 tap quota quick-switch, Switch & Resume RPCs, terminal-free login/rename/pause policy & 4-state account model.
 * 6. 3-hop host connection diagnostics, redacted copy, smart pair-link paste & brand/size hygiene.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { describe } from "node:test";
import type {
  Agent,
  Device,
  HostQuotaProviderGroup,
  QuotaAlertItem,
  RegisteredAccountView,
} from "@herdr-pocket/protocol";
import { installMobileTsxHooks } from "./_tsxRenderHelper.mjs";

installMobileTsxHooks({ namespace: "b30-mobile-polish", transpileTs: true });

const { parsePairInput } = await import("@herdr-pocket/protocol");
const {
  DEFAULT_MOBILE_UI_V3,
  MOBILE_UI_DEFAULT_POLICY_VERSION,
  buildMobileUiTogglePatch,
  resolveMobileUiDefaultPolicy,
  resolveMobileUiLayoutCopy,
} = await import("../src/lib/mobileUiDefaultPolicy.ts");
const {
  SETTINGS_CORE_SECTIONS,
  filterVisibleSettingsRows,
  formatSettingsHostsSummary,
  resolveSettingsDisclosure,
} = await import("../src/lib/settingsDisclosure.ts");
const {
  QUICK_EDIT_BUTTON_LABEL,
  buildQuickEditPrompt,
} = await import("../src/lib/quickEditPrompt.ts");
const {
  COMPOSER_COLLISION_CLEARANCE_PT,
  COMPOSER_STREAM_BURST_SNAP_CHARS,
  COMPOSER_STREAM_FEATHER_TAIL_CHARS,
  computeBurstFeatheredStream,
  computeComposerKeyboardSync,
  shouldDismissComposerKeyboardOnSwipe,
  solveComposerFloatingRectAvoidance,
} = await import("../src/lib/mobileComposerShellLogic.ts");
const {
  buildMobileQuickSwitchPlans,
  countStuckAgentsForHostProvider,
  formatMobileRecoveryReceipt,
  invokeMobileRecoverStuck,
  invokeMobileSwitchAndRecover,
  pickBestMobileFallbackAccount,
  resolveMobileHarnessManagedProvider,
  summarizeMobileTopbarQuotaDot,
} = await import("../src/lib/mobileQuotaRecoveryClient.ts");
import type {
  MobileHostRpcInvoker,
  MobileSwitchAndRecoverResult,
} from "../src/lib/mobileQuotaRecoveryClient.ts";
const {
  classifyMobileAccountRowState,
  invokeMobileLoginPoll,
  invokeMobileLoginStart,
  invokeMobilePolicyGet,
  invokeMobilePolicySet,
  invokeMobileRenameAccount,
  isMobileAccountPausedForAutoSwitch,
  toggleMobilePausedAccountId,
} = await import("../src/lib/mobileQuotaAccountActions.ts");
import type { MobileAutoAccountSwitchPolicy } from "../src/lib/mobileQuotaAccountActions.ts";
const {
  buildHostConnectionDiagnosis,
  formatHostConnectionDiagnosticSummary,
  formatHostRouteShortBadge,
} = await import("../src/lib/hostConnectionDiagnostics.ts");

function makeHost(id: string, name: string, online = true): Device {
  return {
    id,
    name,
    kind: "host",
    platform: "darwin",
    online,
    createdAt: 1_700_000_000_000,
    lastSeenAt: 1_700_000_010_000,
  };
}

function makeAccount(
  overrides: Partial<RegisteredAccountView> & { id: string; provider: RegisteredAccountView["provider"] },
): RegisteredAccountView {
  return {
    accountKey: `key-${overrides.id}`,
    label: overrides.id,
    hostId: "h1",
    hostName: "Studio",
    status: "ok",
    isActive: false,
    switchable: true,
    slotAvailable: true,
    primaryRemainPct: 80,
    lastSeenAt: 1_700_000_010_000,
    ...overrides,
  };
}

function makeAgent(overrides: Partial<Agent> & { key: string; deviceId: string }): Agent {
  return {
    id: overrides.key,
    name: "demo-agent",
    harness: "codex",
    status: "idle",
    cwd: "/workspace/demo",
    updatedAt: 1_700_000_010_000,
    ...overrides,
  } as Agent;
}

describe("1. mobileUiDefaultPolicy: minimal default + legacy upgrade + reversible Classic lock", () => {
  test("fresh installs default to mobileUiV3=true and legacy false without explicit lock upgrades cleanly", () => {
    assert.equal(DEFAULT_MOBILE_UI_V3, true);
    const fresh = resolveMobileUiDefaultPolicy({});
    assert.deepEqual(fresh, {
      mobileUiV3: true,
      mobileUiClassicLocked: false,
      mobileUiDefaultPolicyVersion: MOBILE_UI_DEFAULT_POLICY_VERSION,
      migratedFromLegacyDefault: false,
    });

    const legacy = resolveMobileUiDefaultPolicy({ savedMobileUiV3: false });
    assert.equal(legacy.mobileUiV3, true);
    assert.equal(legacy.mobileUiClassicLocked, false);
    assert.equal(legacy.migratedFromLegacyDefault, true);

    const explicitClassic = resolveMobileUiDefaultPolicy({
      savedMobileUiV3: false,
      explicitClassicLocked: true,
      policyVersion: MOBILE_UI_DEFAULT_POLICY_VERSION,
    });
    assert.equal(explicitClassic.mobileUiV3, false);
    assert.equal(explicitClassic.mobileUiClassicLocked, true);
    assert.equal(explicitClassic.migratedFromLegacyDefault, false);
  });

  test("toggle patch is bidirectionally reversible and URL override takes precedence", () => {
    const toClassic = buildMobileUiTogglePatch(false);
    assert.equal(toClassic.mobileUiV3, false);
    assert.equal(toClassic.mobileUiClassicLocked, true);
    const backToMinimal = buildMobileUiTogglePatch(true);
    assert.equal(backToMinimal.mobileUiV3, true);
    assert.equal(backToMinimal.mobileUiClassicLocked, false);

    const urlClassic = resolveMobileUiDefaultPolicy({ savedMobileUiV3: true, urlOverride: false });
    assert.equal(urlClassic.mobileUiV3, false);
    const urlMinimal = resolveMobileUiDefaultPolicy({
      savedMobileUiV3: false,
      explicitClassicLocked: true,
      urlOverride: true,
    });
    assert.equal(urlMinimal.mobileUiV3, true);

    assert.ok(resolveMobileUiLayoutCopy(true).rollbackActionLabel.includes("经典"));
    assert.ok(resolveMobileUiLayoutCopy(false).rollbackActionLabel.includes("极简"));
  });
});

describe("2. settingsDisclosure: exact 4 core sections + strict dependent hiding", () => {
  test("locks 4 section titles and hides dependent alert/voice controls when master switches are off", () => {
    assert.deepEqual(
      SETTINGS_CORE_SECTIONS.map((s) => s.title),
      ["电脑与连接", "外观与提醒", "对话与助理", "关于与诊断"],
    );

    const closed = resolveSettingsDisclosure({
      alertsSupported: true,
      alertsEnabled: false,
      alertPermissionStatus: "denied",
      voiceSupported: true,
      voiceMasterEnabled: false,
      voiceMicPermissionStatus: "denied",
      updatesSupported: true,
      isDemoMode: false,
      onlineHostCount: 0,
      totalHostCount: 0,
      directLinkCount: 0,
    });
    assert.equal(closed.showAlertSubControls, false);
    assert.equal(closed.showAlertSystemSettingsCta, false);
    assert.equal(closed.showVoiceSubControls, false);
    assert.equal(closed.showVoiceSystemSettingsCta, false);
    assert.equal(closed.hostsValueLabel, "尚未配对");

    const openDenied = resolveSettingsDisclosure({
      alertsSupported: true,
      alertsEnabled: true,
      alertPermissionStatus: "denied",
      voiceSupported: true,
      voiceMasterEnabled: true,
      voiceMicPermissionStatus: "granted",
      updatesSupported: true,
      isDemoMode: false,
      onlineHostCount: 2,
      totalHostCount: 3,
      directLinkCount: 1,
    });
    assert.equal(openDenied.showAlertSubControls, false);
    assert.equal(openDenied.showAlertSystemSettingsCta, true);
    assert.equal(openDenied.showVoiceSubControls, true);
    assert.equal(openDenied.hostsValueLabel, "2/3 在线 · 已直连");
    assert.equal(
      formatSettingsHostsSummary({ onlineHostCount: 1, totalHostCount: 2, directLinkCount: 0 }),
      "1/2 在线",
    );

    const visibleRows = filterVisibleSettingsRows(["a", "b", "c"] as const, { a: true, b: false, c: true });
    assert.deepEqual(visibleRows, ["a", "c"]);
  });
});

describe("3. mobileComposerShellLogic: keyboard frame sync, burst-snap feathering & rect avoidance", () => {
  test("keyboard sync hides bottom nav and collapses auxiliary controls smoothly", () => {
    const idle = computeComposerKeyboardSync({ keyboardOpen: false, keyboardHeight: 0 });
    assert.equal(idle.hideBottomNav, false);
    assert.equal(idle.auxiliaryCollapsed, false);
    assert.equal(idle.companionProgress, 1);

    const open = computeComposerKeyboardSync({ keyboardOpen: true, keyboardHeight: 300 });
    assert.equal(open.hideBottomNav, true);
    assert.equal(open.auxiliaryCollapsed, true);
    assert.equal(open.auxiliaryOpacity, 0);

    assert.equal(shouldDismissComposerKeyboardOnSwipe(34, 0.2, 4), true);
    assert.equal(shouldDismissComposerKeyboardOnSwipe(10, 0.1, 4), false);
    assert.equal(shouldDismissComposerKeyboardOnSwipe(34, 0.5, 40), false);
  });

  test("burst-snap feathered streaming jumps large bursts to len-20 tail and settles immediately when non-streaming", () => {
    const burst = "x".repeat(COMPOSER_STREAM_BURST_SNAP_CHARS + 60);
    const snap = computeBurstFeatheredStream({ text: burst, prevSolidLength: 0, streaming: true });
    assert.equal(snap.snappedForBurst, true);
    assert.equal(snap.nextSolidLength, burst.length - COMPOSER_STREAM_FEATHER_TAIL_CHARS);
    assert.equal(snap.isFeathering, true);
    assert.equal(snap.solidText.length + snap.tailSegments.map((s) => s.text).join("").length, burst.length);

    const settled = computeBurstFeatheredStream({ text: burst, prevSolidLength: 10, streaming: false });
    assert.equal(settled.solidText, burst);
    assert.equal(settled.tailSegments.length, 0);
    assert.equal(settled.isFeathering, false);
  });

  test("seeded property-based rect avoidance maintains >=8pt clearance and viewport bounds", () => {
    let seed = 34630;
    const rand = (max: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed % max;
    };
    for (let i = 0; i < 200; i += 1) {
      const viewportHeight = 640 + rand(320);
      const overlayHeight = 32 + rand(20);
      const composerH = 56 + rand(40);
      const composerRect = { x: 12, y: viewportHeight - composerH - 20, width: 350, height: composerH };
      const topBarRect = { x: 0, y: 0, width: 390, height: 84 };
      const res = solveComposerFloatingRectAvoidance({
        viewportWidth: 390,
        viewportHeight,
        overlayHeight,
        preferredAnchor: i % 2 === 0 ? "bottom" : "top",
        safeTop: 44,
        safeBottom: 24,
        reservedRects: [topBarRect, composerRect],
      });
      assert.equal(res.fitsViewport, true, `trial ${i}: must remain within viewport`);
      assert.ok(res.top >= 0 && res.bottom <= viewportHeight + 1);
      const clearAboveComposer = res.bottom + COMPOSER_COLLISION_CLEARANCE_PT <= composerRect.y + 1;
      const clearBelowComposer = res.top >= composerRect.y + composerRect.height + COMPOSER_COLLISION_CLEARANCE_PT - 1;
      assert.ok(clearAboveComposer || clearBelowComposer, `trial ${i}: overlay collided with composer`);
    }
  });
});

describe("4. quickEditPrompt: 1-tap edit prompt formatting for reminder / schedule / approval", () => {
  test("produces concise Chinese prefill prompts with zero undefined/empty tokens", () => {
    assert.equal(QUICK_EDIT_BUTTON_LABEL, "在对话里修改");
    const r = buildQuickEditPrompt({ kind: "reminder", title: "提交发版检查", dueText: "明天 09:00", agentName: "release" });
    assert.ok(r.includes("提交发版检查") && r.includes("明天 09:00") && r.includes("release"));

    const s = buildQuickEditPrompt({ kind: "schedule", title: "每晚汇总进度", whenText: "21:00" });
    assert.ok(s.includes("每晚汇总进度") && s.includes("21:00"));

    const a = buildQuickEditPrompt({ kind: "approval", title: "执行数据库迁移", agentName: "ops-agent" });
    assert.ok(a.includes("执行数据库迁移") && a.includes("ops-agent") && a.includes("先不要直接执行"));
  });
});

describe("5. Mobile quota quick-switch, Switch & Resume & A1-A3 account management", () => {
  test("pickBestMobileFallbackAccount & buildMobileQuickSwitchPlans pick highest standby and skip healthy working agents", () => {
    const now = 1_700_000_000_000;
    const accounts: RegisteredAccountView[] = [
      makeAccount({ id: "a-active", provider: "codex", isActive: true, primaryRemainPct: 0 }),
      makeAccount({ id: "a-expired", provider: "codex", status: "expired", primaryRemainPct: 99 }),
      makeAccount({ id: "a-zero-wait", provider: "codex", primaryRemainPct: 0, primaryResetAt: now + 60_000 }),
      makeAccount({ id: "a-low", provider: "codex", label: "小号", primaryRemainPct: 35 }),
      makeAccount({ id: "a-high", provider: "codex", label: "主力备用", primaryRemainPct: 92 }),
    ];
    const best = pickBestMobileFallbackAccount(accounts, { provider: "codex", hostId: "h1", nowMs: now });
    assert.equal(best.account?.id, "a-high");

    const devices = { h1: makeHost("h1", "Studio", true) };
    const agentsByHost: Record<string, Agent[]> = {
      h1: [
        makeAgent({ key: "h1/1", deviceId: "h1", harness: "codex", errored: true, statusNote: "429 rate limit exceeded" }),
        makeAgent({ key: "h1/2", deviceId: "h1", harness: "codex", errored: true, statusNote: "quota exhausted" }),
        makeAgent({ key: "h1/3", deviceId: "h1", harness: "codex", status: "working", errored: false }),
        makeAgent({ key: "h1/4", deviceId: "h1", harness: "claude", errored: true, statusNote: "quota exhausted" }),
      ],
    };
    assert.equal(resolveMobileHarnessManagedProvider("agy"), "google");
    assert.equal(countStuckAgentsForHostProvider(agentsByHost, devices, "h1", "codex"), 2);

    const groups: HostQuotaProviderGroup[] = [];
    const alerts: QuotaAlertItem[] = [];
    const plans = buildMobileQuickSwitchPlans({
      groups,
      alerts,
      accounts,
      agentsByHost,
      devices,
      onlineHosts: [{ id: "h1", name: "Studio" }],
      nowMs: now,
    });
    assert.equal(plans.length, 1);
    assert.equal(plans[0]?.targetAccount.id, "a-high");
    assert.equal(plans[0]?.stuckCount, 2);

    const dot = summarizeMobileTopbarQuotaDot({ alerts, agentsByHost, devices, onlineHostCount: 1 });
    assert.equal(dot.visible, true);
    assert.equal(dot.severity, "exhausted");
    assert.equal(dot.stuckCount, 3);
  });

  test("Switch & Resume and A1-A3 RPC wrappers emit exact contracts and classify 4 account states", async () => {
    const now = 1_700_000_000_000;
    const basePolicy: MobileAutoAccountSwitchPolicy = {
      enabled: true,
      minRemainPct: 5,
      cooldownMs: 30_000,
      autoContinue: true,
      pausedAccountIds: { codex: ["acc-paused"] },
      updatedAt: now,
    };
    const calls: Array<{ deviceId: string; method: string; params: Record<string, unknown> }> = [];
    const rpc: MobileHostRpcInvoker = async (deviceId, method, params) => {
      calls.push({ deviceId, method, params });
      if (method === "accounts.switchAndRecover") {
        const res: MobileSwitchAndRecoverResult = {
          ok: true,
          provider: "codex",
          activeAccountLabel: "工作号",
          activeRemainPct: 92,
          switched: true,
          rolledBack: false,
          summaryText: "已切至工作号并续跑 2 个会话",
        };
        return res;
      }
      if (method === "accounts.recoverStuck") {
        return {
          ok: true,
          scope: "quota_stuck_only",
          resumed: [],
          continued: [],
          skippedHealthy: [],
          failed: [],
          summaryText: "已续跑 1 个受阻会话",
          durationMs: 120,
        };
      }
      if (method === "accounts.loginStart") {
        return {
          sessionId: "ls-1",
          provider: "codex",
          status: "awaiting_user",
          authUrl: "https://auth.example.com/device",
          userCode: "ABCD-1234",
          startedAt: now,
          expiresAt: now + 300_000,
          updatedAt: now,
        };
      }
      if (method === "accounts.loginPoll") {
        return {
          sessionId: "ls-1",
          provider: "codex",
          status: "completed",
          startedAt: now,
          expiresAt: now + 300_000,
          updatedAt: now + 5_000,
        };
      }
      if (method === "accounts.rename") {
        return { ok: true, accounts: [] };
      }
      if (method === "accounts.policy.get") {
        return { policy: basePolicy };
      }
      if (method === "accounts.policy.set") {
        return {
          policy: {
            ...basePolicy,
            pausedAccountIds: params.pausedAccountIds as MobileAutoAccountSwitchPolicy["pausedAccountIds"],
          },
        };
      }
      return { ok: true };
    };

    const sw = await invokeMobileSwitchAndRecover(rpc, "h1", { provider: "codex", accountId: "a-high", recoverStuck: true });
    assert.equal(sw.ok, true);
    assert.ok(formatMobileRecoveryReceipt(sw).text.includes("工作号"));

    const rec = await invokeMobileRecoverStuck(rpc, "h1", { provider: "codex", agentKeys: ["h1/1"] });
    assert.equal(rec.ok, true);

    const ls = await invokeMobileLoginStart(rpc, "h1", { provider: "codex", label: "工作号" });
    assert.equal(ls.userCode, "ABCD-1234");
    const lp = await invokeMobileLoginPoll(rpc, "h1", { sessionId: "ls-1" });
    assert.equal(lp.status, "completed");
    const rn = await invokeMobileRenameAccount(rpc, "h1", { provider: "codex", accountId: "acc-1", label: "主开发号" });
    assert.equal(rn.ok, true);
    const pg = await invokeMobilePolicyGet(rpc, "h1");
    assert.equal(isMobileAccountPausedForAutoSwitch(pg.policy, "codex", "acc-paused"), true);
    const nextPaused = toggleMobilePausedAccountId(pg.policy, "codex", "acc-2");
    const ps = await invokeMobilePolicySet(rpc, "h1", { pausedAccountIds: nextPaused });
    assert.deepEqual(ps.policy.pausedAccountIds?.codex, ["acc-paused", "acc-2"]);

    assert.deepEqual(
      calls.map((c) => c.method),
      [
        "accounts.switchAndRecover",
        "accounts.recoverStuck",
        "accounts.loginStart",
        "accounts.loginPoll",
        "accounts.rename",
        "accounts.policy.get",
        "accounts.policy.set",
      ],
    );

    assert.equal(classifyMobileAccountRowState(makeAccount({ id: "1", provider: "codex", isActive: true }), now), "active");
    assert.equal(classifyMobileAccountRowState(makeAccount({ id: "2", provider: "codex", status: "expired" }), now), "expired");
    assert.equal(
      classifyMobileAccountRowState(makeAccount({ id: "3", provider: "codex", primaryRemainPct: 0, primaryResetAt: now + 60_000 }), now),
      "cooldown",
    );
    assert.equal(classifyMobileAccountRowState(makeAccount({ id: "4", provider: "codex" }), now), "standby");
  });
});

describe("6. Host connection 3-hop diagnostics, smart pair paste & brand/size hygiene", () => {
  test("diagnoses direct LAN, relay-only, host-offline states with redacted copy", () => {
    const host = makeHost("h-studio", "Studio Mac", true);
    const directDiag = buildHostConnectionDiagnosis({
      device: host,
      relayLink: "online",
      relayRttMs: 42,
      directKind: "lan",
      directLabel: "局域网直连",
      directRttMs: 4,
    });
    assert.equal(directDiag.activeRouteLabel, "局域网直连");
    assert.equal(directDiag.routes.find((r) => r.id === "lan")?.badgeLabel, "使用中");
    assert.equal(directDiag.routes.find((r) => r.id === "relay")?.badgeLabel, "待命");
    assert.equal(directDiag.hops.every((h) => h.status === "ok"), true);
    assert.equal(formatHostRouteShortBadge({ hostOnline: true, relayLink: "online", hasDirect: true }), "直连");
    assert.equal(formatHostRouteShortBadge({ hostOnline: true, relayLink: "online", hasDirect: false }), "中继");
    assert.equal(formatHostRouteShortBadge({ hostOnline: false, relayLink: "online", hasDirect: false }), "离线");

    const relayOnly = buildHostConnectionDiagnosis({
      device: host,
      relayLink: "online",
      relayRttMs: 55,
      directKind: "relay",
    });
    assert.equal(relayOnly.activeRouteLabel, "中继转发");
    assert.equal(relayOnly.hops.find((h) => h.id === "direct")?.status, "fail");
    const summary = formatHostConnectionDiagnosticSummary(relayOnly);
    assert.ok(summary.includes("Studio Mac") && summary.includes("中继转发"));
    assert.equal(summary.includes("http://"), false);
    assert.equal(summary.includes("https://"), false);

    const parsed = parsePairInput("https://pocket.example.com DEMO-9988");
    assert.equal(parsed?.server, "https://pocket.example.com");
    assert.equal(parsed?.code, "DEMO-9988");
  });

  test("all newly added mobile modules stay <=400 lines with zero emojis and zero retired/external terms", () => {
    const newFiles = [
      "../src/lib/mobileUiDefaultPolicy.ts",
      "../src/lib/settingsDisclosure.ts",
      "../src/lib/quickEditPrompt.ts",
      "../src/lib/mobileComposerShellLogic.ts",
      "../src/lib/mobileQuotaAccountActions.ts",
      "../src/lib/mobileQuotaRecoveryClient.ts",
      "../src/lib/hostConnectionDiagnostics.ts",
      "../src/components/PocketMobileComposerShell.tsx",
      "../src/components/MobileTopicSwitchSheet.tsx",
      "../src/components/MobileAccountLoginCard.tsx",
      "../src/components/MobileAccountManageStrip.tsx",
      "../src/components/MobileQuotaQuickSwitchBar.tsx",
      "../src/components/MobileHeaderQuotaButton.tsx",
      "../src/components/MobileHostConnectionSheet.tsx",
      "../src/components/experimental/ExperimentalAssistantSheets.tsx",
    ];
    const emojiRe = /\p{Extended_Pictographic}/u;
    const retiredRe = /(连接器|定时与连接|工具箱|茶话会|社交账号|茶友|茶桌|配置)/;
    for (const rel of newFiles) {
      const content = readFileSync(new URL(rel, import.meta.url), "utf8");
      const lines = content.split("\n").length;
      assert.ok(lines <= 400, `${rel} is ${lines} lines (> 400 cap)`);
      assert.equal(emojiRe.test(content), false, `${rel} must contain zero emojis`);
      assert.equal(retiredRe.test(content), false, `${rel} contains retired wording: ${content.match(retiredRe)?.[0]}`);
    }
  });
});
