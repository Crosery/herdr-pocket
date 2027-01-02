/**
 * Mobile Phone OS — 100% In-Phone Source Connect & Subscription Setup Sub-View.
 *
 * IM setup, service credentials and RSS discovery stay in this sheet.
 * Official third-party authorization pages require an explicit user action.
 * Zero top-level `../theme/theme`, `../lib/store`, `../lib/auth`, `expo-system-ui`, or `expo-secure-store` imports.
 */
import { memo, useCallback, useEffect, useRef, useState, type ComponentType } from "react";
import { Pressable, ScrollView, StyleSheet, TextInput, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { sanitizeConnectorQrUrl, type SocialQrPlatform } from "@herdr-pocket/protocol";
import type { FeishuBotIdentityView, FeishuBotRegion, FeishuScenarioMode } from "../lib/feishuBotBindings";
import { isMobilePhoneDefaultPalette, resolveMobilePhoneUiAccents } from "../lib/mobilePhoneDefaultTheme";
import type { MobilePhoneSkinPalette } from "../lib/mobilePhoneSkins";
import {
  FEISHU_SCENARIO_CHIPS,
  formatInPhoneConnectError,
  formatInPhoneCountdownLabel,
  isDemoRelayAddress,
  resolveInPhonePlatformAccess,
  safeInPhoneHostLabel,
  validateInPhoneRssUrl,
  type MobilePhoneConnectMode,
} from "../lib/mobilePhoneSourceConnectHelpers";
import { MOBILE_SOCIAL_PLATFORMS, type MobileSocialPlatformSpec } from "../lib/mobileSocialPlatforms";
import { resolveTactilePressScale, triggerCommitHaptic } from "../theme/pocketMotion";
import { fonts } from "../theme/tokens";
import { MobilePhoneServiceChoices, MobilePhoneServiceSetup, phoneServiceLabel, type PhoneServiceKind } from "./MobilePhoneServices";

export {
  formatInPhoneConnectError,
  isDemoRelayAddress,
  resolveInPhonePlatformAccess,
  validateInPhoneRssUrl,
  type MobilePhoneConnectMode,
};

type ConnectPhase = "idle" | "starting" | "pending" | "scanned" | "saving" | "connected" | "expired" | "failed" | "cancelled";
type QrComponentType = ComponentType<{ value?: string; size?: number; color?: string; backgroundColor?: string }>;

const POLL_INTERVAL_MS = 2_000;
const COUNTDOWN_TICK_MS = 1_000;

export interface MobilePhoneSourceConnectViewProps {
  mode: MobilePhoneConnectMode;
  initialPlatform?: SocialQrPlatform | null;
  skin: MobilePhoneSkinPalette;
  isDefaultTheme?: boolean;
  isDark?: boolean;
  assistantId: string;
  assistantName: string;
  reducedMotion: boolean;
  server?: string | null;
  online?: boolean;
  tokenOverride?: string | null;
  fetchImpl?: typeof fetch;
  onBack: () => void;
  onConnected?: () => void;
}

export const MobilePhoneSourceConnectView = memo(function MobilePhoneSourceConnectView({
  mode: initialMode,
  initialPlatform = null,
  skin,
  isDefaultTheme,
  isDark,
  assistantId,
  assistantName,
  reducedMotion,
  server,
  online = true,
  tokenOverride,
  fetchImpl,
  onBack,
  onConnected,
}: MobilePhoneSourceConnectViewProps) {
  const isMain = assistantId === "main";
  const resolvedDefault = isDefaultTheme ?? isMobilePhoneDefaultPalette(skin);
  const resolvedDark = isDark ?? skin.screen.toUpperCase() === "#10141A";
  const uiAccents = resolveMobilePhoneUiAccents(skin, resolvedDefault, resolvedDark);
  const demoMode = isDemoRelayAddress(server);
  const det = (pressed: boolean, scale = 0.97) => ({
    transform: [{ scale: resolveTactilePressScale(pressed, reducedMotion, scale) }],
  });

  const [mode, setMode] = useState<MobilePhoneConnectMode>(initialMode);
  const [service, setService] = useState<PhoneServiceKind | null>(null);
  const [selectedPlatform, setSelectedPlatform] = useState<SocialQrPlatform | null>(
    initialMode === "apps" ? (initialPlatform ?? (isMain ? null : "feishu")) : null,
  );
  const [feishuRegion, setFeishuRegion] = useState<FeishuBotRegion>("feishu");
  const [feishuScenario, setFeishuScenario] = useState<FeishuScenarioMode>(isMain ? "work_group_oncall" : "multi_bot_war_room");
  const [feishuBinding, setFeishuBinding] = useState<FeishuBotIdentityView | null>(null);
  const [feishuProbing, setFeishuProbing] = useState(false);
  const [feishuProbeError, setFeishuProbeError] = useState<string | null>(null);

  const [phase, setPhase] = useState<ConnectPhase>("idle");
  const [attemptId, setAttemptId] = useState<string | null>(null);
  const [qrUrl, setQrUrl] = useState<string | null>(null);
  const [expiresAt, setExpiresAt] = useState<number | null>(null);
  const [statusText, setStatusText] = useState("");
  const [instructionText, setInstructionText] = useState("");
  const [errorText, setErrorText] = useState<string | null>(null);
  const [successText, setSuccessText] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [qrComp, setQrComp] = useState<QrComponentType | null>(null);

  const [rssUrl, setRssUrl] = useState("");
  const [rssLabel, setRssLabel] = useState("");
  const [rssBusy, setRssBusy] = useState(false);

  const mountedRef = useRef(true);
  const seqRef = useRef(0);
  const abortRef = useRef<AbortController>(new AbortController());
  const activeAttemptRef = useRef<{ id: string; kind: "feishu" | "social" } | null>(null);
  const pollBusyRef = useRef(false);

  const buildClientOpts = useCallback(
    () => ({
      ...(fetchImpl ? { fetchImpl } : {}),
      ...(server ? { serverOverride: server } : {}),
      ...(tokenOverride !== undefined && tokenOverride !== null ? { tokenOverride } : {}),
      signal: abortRef.current.signal,
    }),
    [fetchImpl, server, tokenOverride],
  );

  const cancelActiveAttempt = useCallback(() => {
    const cur = activeAttemptRef.current;
    activeAttemptRef.current = null;
    if (!cur) return;
    const opts = {
      ...(fetchImpl ? { fetchImpl } : {}),
      ...(server ? { serverOverride: server } : {}),
      ...(tokenOverride !== undefined && tokenOverride !== null ? { tokenOverride } : {}),
    };
    if (cur.kind === "feishu") {
      void import("../lib/feishuBotBindings").then((m) => m.cancelMobileFeishuBotProvision(cur.id, opts)).catch(() => {});
    } else {
      void import("../lib/connectorSetupClient").then((m) => m.cancelMobileInlineSocialQrProvision(cur.id, opts)).catch(() => {});
    }
  }, [fetchImpl, server, tokenOverride]);

  const resetAttemptUi = useCallback(() => {
    cancelActiveAttempt();
    seqRef.current += 1;
    setPhase("idle");
    setAttemptId(null);
    setQrUrl(null);
    setExpiresAt(null);
    setStatusText("");
    setInstructionText("");
    setErrorText(null);
    setSuccessText(null);
  }, [cancelActiveAttempt]);

  useEffect(() => {
    mountedRef.current = true;
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    return () => {
      mountedRef.current = false;
      ctrl.abort();
      cancelActiveAttempt();
    };
  }, [cancelActiveAttempt]);

  useEffect(() => {
    resetAttemptUi();
    setFeishuScenario(assistantId === "main" ? "owner_dm" : "multi_bot_war_room");
    setFeishuBinding(null);
    setFeishuProbeError(null);
  }, [assistantId, resetAttemptUi]);

  useEffect(() => {
    if (!qrUrl || qrComp) return;
    let alive = true;
    void import("react-native-qrcode-svg")
      .then((mod) => {
        const comp = (mod.default ?? mod) as QrComponentType;
        if (alive && typeof comp === "function") setQrComp(() => comp);
      })
      .catch(() => {});
    return () => { alive = false; };
  }, [qrComp, qrUrl]);

  useEffect(() => {
    if (mode !== "apps" || selectedPlatform !== "feishu" || demoMode || !online || !server?.trim()) {
      setFeishuProbing(false);
      setFeishuProbeError(null);
      if (!server?.trim() || demoMode) setFeishuBinding(null);
      return;
    }
    let alive = true;
    setFeishuProbing(true);
    setFeishuProbeError(null);
    void import("../lib/feishuBotBindings")
      .then(async (mod) => {
        const res = await mod.fetchMobileFeishuBindings({ ...buildClientOpts(), demoMode: false });
        if (!alive || !mountedRef.current) return;
        setFeishuBinding(mod.findFeishuBindingForAssistant(res.bindings, isMain ? "main" : "project", isMain ? undefined : assistantId) ?? null);
      })
      .catch((err) => {
        if (!alive || !mountedRef.current || abortRef.current.signal.aborted) return;
        setFeishuBinding(null);
        setFeishuProbeError(formatInPhoneConnectError(err, "暂无法获取飞书绑定状态"));
      })
      .finally(() => { if (alive && mountedRef.current) setFeishuProbing(false); });
    return () => { alive = false; };
  }, [assistantId, buildClientOpts, demoMode, isMain, mode, online, selectedPlatform, server]);

  useEffect(() => {
    if (!expiresAt || (phase !== "pending" && phase !== "scanned")) return;
    const id = setInterval(() => {
      const now = Date.now();
      setNowMs(now);
      if (now >= expiresAt) {
        activeAttemptRef.current = null;
        setPhase("expired");
        setQrUrl(null);
        setStatusText("本次接入码已过期，可点击重新生成");
      }
    }, COUNTDOWN_TICK_MS);
    return () => clearInterval(id);
  }, [expiresAt, phase]);

  useEffect(() => {
    if (!attemptId || !selectedPlatform || (phase !== "pending" && phase !== "scanned" && phase !== "saving")) return;
    const activeKind = activeAttemptRef.current?.kind;
    if (!activeKind) return;
    let alive = true;
    const specName = MOBILE_SOCIAL_PLATFORMS.find((p) => p.id === selectedPlatform)?.name ?? selectedPlatform;
    const tick = async () => {
      if (pollBusyRef.current) return;
      pollBusyRef.current = true;
      try {
        const opts = buildClientOpts();
        const raw = activeKind === "feishu"
          ? await (await import("../lib/feishuBotBindings")).pollMobileFeishuBotProvision(attemptId, { ...opts, demoMode: false })
          : await (await import("../lib/connectorSetupClient")).pollMobileInlineSocialQrProvision(attemptId, opts);
        if (!alive || !mountedRef.current || activeAttemptRef.current?.id !== attemptId) return;
        const safeUrl = raw.qrUrl ? sanitizeConnectorQrUrl(raw.qrUrl, selectedPlatform) : undefined;
        if (raw.qrUrl && !safeUrl) {
          activeAttemptRef.current = null;
          setPhase("failed");
          setQrUrl(null);
          setErrorText("授权地址未通过官方安全域名校验，已拦截");
          return;
        }
        if (safeUrl) setQrUrl(safeUrl);
        if (raw.expiresAt) setExpiresAt(raw.expiresAt);
        if (raw.status === "connected") {
          activeAttemptRef.current = null;
          setPhase("connected");
          setSuccessText(`已完成${specName}接入，消息将自动同步到手机内。`);
          setErrorText(null);
          onConnected?.();
          return;
        }
        if (raw.status === "scanned") { setPhase("scanned"); setStatusText(raw.statusText || "已扫码，等待手机端确认…"); }
        else if (raw.status === "saving") { setPhase("saving"); setStatusText(raw.statusText || "已确认，正在完成接入…"); }
        else if (raw.status === "expired") { activeAttemptRef.current = null; setPhase("expired"); setQrUrl(null); setStatusText("本次接入码已过期，可点击重新生成"); }
        else if (raw.status === "cancelled") { activeAttemptRef.current = null; setPhase("cancelled"); setQrUrl(null); setStatusText("已取消本次接入"); }
        else if (raw.status === "failed") { activeAttemptRef.current = null; setPhase("failed"); setErrorText(formatInPhoneConnectError(raw.error || raw.statusText, `接入${specName}失败，请稍后重试`)); }
        else if (raw.statusText) setStatusText(raw.statusText);
      } catch (err) {
        if (!alive || !mountedRef.current || abortRef.current.signal.aborted) return;
        const status = typeof err === "object" && err !== null && "status" in err ? (err as { status?: unknown }).status : null;
        if (status === 404) {
          activeAttemptRef.current = null;
          setPhase("expired");
          setQrUrl(null);
          setStatusText("本次接入会话已过期，请重新生成");
        }
      } finally { pollBusyRef.current = false; }
    };
    const timer = setInterval(() => { void tick(); }, POLL_INTERVAL_MS);
    return () => { alive = false; clearInterval(timer); };
  }, [attemptId, buildClientOpts, onConnected, phase, selectedPlatform]);

  const handleStartPlatformProvision = useCallback(async () => {
    if (!selectedPlatform) return;
    const access = resolveInPhonePlatformAccess(selectedPlatform, isMain, assistantName);
    if (!access.allowed) { setErrorText(access.reason ?? "当前身份不支持接入该外部应用"); return; }
    if (demoMode) { setPhase("failed"); setErrorText("当前处于演示模式，不支持真实绑定外部应用；连接真实中继服务器后即可在手机内完成接入。"); return; }
    if (!online || !server?.trim()) { setPhase("failed"); setErrorText("尚未连接到中继服务，请先连接中继后再发起接入。"); return; }
    triggerCommitHaptic(reducedMotion);
    cancelActiveAttempt();
    const seq = (seqRef.current += 1);
    const spec = MOBILE_SOCIAL_PLATFORMS.find((p) => p.id === selectedPlatform);
    setPhase("starting"); setErrorText(null); setSuccessText(null); setQrUrl(null); setAttemptId(null);
    setStatusText(`正在发起${spec?.name ?? selectedPlatform}接入第一步…`);
    try {
      const opts = buildClientOpts();
      if (selectedPlatform === "feishu") {
        const mod = await import("../lib/feishuBotBindings");
        const res = await mod.beginMobileFeishuBotProvision(
          { targetKind: isMain ? "main" : "project", ...(isMain ? {} : { botId: assistantId }), region: feishuRegion, name: assistantName, scenario: feishuScenario },
          { ...opts, demoMode: false },
        );
        if (!mountedRef.current || seqRef.current !== seq) { void mod.cancelMobileFeishuBotProvision(res.attempt.id, opts).catch(() => {}); return; }
        const raw = res.attempt;
        const safeUrl = raw.qrUrl ? sanitizeConnectorQrUrl(raw.qrUrl, "feishu") : undefined;
        if (raw.qrUrl && !safeUrl) { setPhase("failed"); setErrorText("授权地址未通过官方安全域名校验，已拦截"); return; }
        if (raw.status === "failed") { setPhase("failed"); setErrorText(formatInPhoneConnectError(raw.error || raw.statusText, "发起飞书接入失败，请稍后重试")); return; }
        activeAttemptRef.current = { id: raw.id, kind: "feishu" };
        setAttemptId(raw.id); setQrUrl(safeUrl ?? null); setExpiresAt(raw.expiresAt ?? null);
        setInstructionText(raw.instruction || "请用飞书扫描下方二维码确认创建并绑定机器人。");
        setStatusText(raw.statusText || "等待飞书确认…");
        setPhase(raw.status === "connected" ? "connected" : "pending");
        if (raw.status === "connected") { activeAttemptRef.current = null; setSuccessText("已完成飞书机器人接入，消息将自动同步到手机内。"); onConnected?.(); }
        return;
      }

      const setupMod = await import("../lib/connectorSetupClient");
      const raw = await setupMod.startMobileInlineSocialQrProvision(selectedPlatform, opts);
      if (!mountedRef.current || seqRef.current !== seq) { void setupMod.cancelMobileInlineSocialQrProvision(raw.id, opts).catch(() => {}); return; }
      const parsed = setupMod.parseMobileInlineQrAttempt(raw, selectedPlatform, spec?.name ?? selectedPlatform);
      if (parsed.untrustedUrlBlocked) { setPhase("failed"); setErrorText("授权地址未通过官方安全域名校验，已拦截"); return; }
      if (parsed.status === "failed") { setPhase("failed"); setErrorText(formatInPhoneConnectError(parsed.error || parsed.statusText, `发起${spec?.name ?? "应用"}接入失败`)); return; }
      activeAttemptRef.current = { id: parsed.id, kind: "social" };
      setAttemptId(parsed.id); setQrUrl(parsed.safeUrl ?? null); setExpiresAt(parsed.expiresAt ?? null);
      setInstructionText(raw.instruction || spec?.instruction || "请扫码完成授权接入。");
      setStatusText(parsed.statusText || "等待扫码确认…");
      setPhase(parsed.status === "connected" ? "connected" : "pending");
      if (parsed.status === "connected") { activeAttemptRef.current = null; setSuccessText(`已完成${spec?.name ?? "外部应用"}接入，消息将自动同步到手机内。`); onConnected?.(); }
    } catch (err) {
      if (!mountedRef.current || seqRef.current !== seq) return;
      setPhase("failed");
      setErrorText(formatInPhoneConnectError(err, `无法发起${spec?.name ?? "外部应用"}接入，请稍后重试`));
    }
  }, [assistantId, assistantName, buildClientOpts, cancelActiveAttempt, demoMode, feishuRegion, feishuScenario, isMain, onConnected, reducedMotion, selectedPlatform, server, online]);

  const handleSubmitRss = useCallback(async () => {
    if (!isMain) { setErrorText("为保护隐私，订阅源仅归属主助理；请切回主助理后再添加订阅源。"); return; }
    const validated = validateInPhoneRssUrl(rssUrl);
    if (!validated.ok) { setErrorText(validated.message); setSuccessText(null); return; }
    if (demoMode) { setErrorText("当前处于演示模式，不支持新增真实订阅源；连接真实中继服务器后即可添加。"); setSuccessText(null); return; }
    if (!online || !server?.trim()) { setErrorText("尚未连接到中继服务，请先连接中继后再添加订阅源。"); setSuccessText(null); return; }
    triggerCommitHaptic(reducedMotion);
    setRssBusy(true); setErrorText(null); setSuccessText(null);
    try {
      const mod = await import("../lib/connectorQuickAuthClient");
      const trimmedLabel = rssLabel.trim();
      const res = await mod.discoverMobileConnector(
        { connectorKind: "rss", url: validated.url, ...(trimmedLabel ? { label: trimmedLabel } : {}), autoConnect: true, source: "settings" },
        buildClientOpts(),
      );
      if (!mountedRef.current) return;
      if (!res.ok) { setErrorText(formatInPhoneConnectError(res.message, "识别或添加订阅源失败，请检查地址与权限")); return; }
      if (!res.connected || !res.connectorId) { setErrorText("已识别订阅源，中继尚未确认保存。"); return; }
      setSuccessText(`已添加订阅源：${res.title || trimmedLabel || res.discoveredUrl || validated.url}`);
      setRssUrl(""); setRssLabel("");
      onConnected?.();
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorText(formatInPhoneConnectError(err, "添加订阅源失败，请稍后重试"));
    } finally { if (mountedRef.current) setRssBusy(false); }
  }, [buildClientOpts, demoMode, isMain, onConnected, reducedMotion, rssLabel, rssUrl, server, online]);

  const selectedSpec: MobileSocialPlatformSpec | null = selectedPlatform
    ? (MOBILE_SOCIAL_PLATFORMS.find((p) => p.id === selectedPlatform) ?? null)
    : null;
  const platformAccess = selectedPlatform ? resolveInPhonePlatformAccess(selectedPlatform, isMain, assistantName) : null;
  const remainingMs = expiresAt ? Math.max(0, expiresAt - nowMs) : null;
  const verifiedHost = safeInPhoneHostLabel(qrUrl);
  const QrView = qrComp;

  return (
    <View testID="phone-source-connect-view" style={{ flex: 1 }}>
      <View testID="phone-source-connect-header" style={[styles.topBar, { backgroundColor: resolvedDefault ? skin.screen : skin.surfaceSoft, borderBottomColor: skin.line, borderBottomWidth: uiAccents.borderThin }]}>
        <Pressable
          testID="phone-source-connect-back-btn"
          accessibilityRole="button"
          accessibilityLabel="返回来源"
          onPress={() => { triggerCommitHaptic(reducedMotion); cancelActiveAttempt(); onBack(); }}
          style={({ pressed }) => [styles.backPill, { backgroundColor: skin.surfaceSoft, borderColor: skin.line, borderWidth: uiAccents.borderThin }, det(pressed, 0.95)]}
        >
          <MaterialCommunityIcons name="arrow-left" size={14} color={skin.ink} />
          <Text style={{ fontFamily: fonts.bodyBold, fontSize: 11.5, color: skin.ink }}>返回来源</Text>
        </Pressable>
        <Text numberOfLines={1} style={{ flex: 1, textAlign: "right", fontFamily: fonts.bodyBold, fontSize: 12.5, color: skin.ink }}>
          {mode === "rss" ? "添加订阅源" : isMain && service ? phoneServiceLabel[service] : selectedSpec ? `接入${selectedSpec.name}` : "接入外部应用"}
        </Text>
      </View>

      {isMain ? (
        <View testID="phone-connect-mode-bar" style={[styles.modeBar, { backgroundColor: skin.surfaceSoft, borderBottomColor: skin.line }]}>
          {([{ id: "apps", label: "外部应用", icon: "chat-processing-outline" }, { id: "rss", label: "订阅源", icon: "rss" }] as const).map((tab) => {
            const active = mode === tab.id;
            return (
              <Pressable
                key={tab.id}
                testID={`phone-connect-mode-${tab.id}`}
                accessibilityRole="tab"
                accessibilityState={{ selected: active }}
                onPress={() => { if (mode === tab.id) return; triggerCommitHaptic(reducedMotion); resetAttemptUi(); setMode(tab.id); setService(null); }}
                style={({ pressed }) => [styles.modePill, { backgroundColor: active ? uiAccents.activeTabBg : skin.screen, borderColor: active ? (resolvedDefault ? skin.online : uiAccents.activeTabBorder) : skin.line, borderWidth: uiAccents.borderThin }, det(pressed)]}
              >
                <MaterialCommunityIcons name={tab.icon} size={13} color={active ? uiAccents.activeTabInk : skin.muted} />
                <Text style={{ fontFamily: active ? fonts.bodyBold : fonts.bodySemi, fontSize: 11.5, color: active ? uiAccents.activeTabInk : skin.muted }}>{tab.label}</Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}

      <ScrollView key={service ?? selectedPlatform ?? mode} style={{ flex: 1 }}
        keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: 11, gap: 10 }}>
        {demoMode ? (
          <View testID="phone-source-connect-demo-banner" style={[styles.noticeBox, { backgroundColor: uiAccents.pendingBg, borderColor: skin.line }]}>
            <MaterialCommunityIcons name="information-outline" size={15} color={uiAccents.pendingInk} />
            <Text style={{ flex: 1, fontSize: 11.5, lineHeight: 17, color: uiAccents.pendingInk }}>
              当前处于演示模式，不支持真实绑定外部应用或新增订阅。
            </Text>
          </View>
        ) : null}

        {mode === "apps" ? (
          service && isMain ? (
            <MobilePhoneServiceSetup key={service} kind={service} skin={skin} dark={resolvedDark}
              server={server} online={online} tokenOverride={tokenOverride} fetchImpl={fetchImpl}
              onConnected={onConnected} onBack={() => setService(null)} />
          ) : !selectedSpec ? (
            <View testID="phone-connect-platform-list" style={{ gap: 6 }}>
              <Text style={{ fontFamily: fonts.bodySemi, fontSize: 11.5, color: skin.muted, lineHeight: 17 }}>
                扫码接入 · {assistantName}（{isMain ? "主助理" : "协作伙伴"}）
              </Text>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 5 }}>
                {MOBILE_SOCIAL_PLATFORMS.map((spec) => {
                  const access = resolveInPhonePlatformAccess(spec.id, isMain, assistantName);
                  return (
                    <Pressable
                      key={spec.id}
                      testID={`phone-connect-platform-${spec.id}`}
                      accessibilityRole="button"
                      accessibilityLabel={`选择接入${spec.name}`}
                      onPress={() => { triggerCommitHaptic(reducedMotion); resetAttemptUi(); setSelectedPlatform(spec.id); }}
                      style={({ pressed }) => [styles.platformRow, { backgroundColor: pressed ? skin.surfaceSoft : skin.screen, borderColor: skin.line, borderWidth: uiAccents.borderThin, opacity: access.allowed ? 1 : 0.72 }, det(pressed, 0.985)]}
                    >
                      <View style={[styles.platformIconBox, { backgroundColor: skin.onlineSoft }]}>
                        <MaterialCommunityIcons name={spec.icon} size={18} color={skin.online} />
                      </View>
                      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
                          <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13, color: skin.ink }}>{spec.name}</Text>
                          {!access.allowed ? (
                            <View style={[styles.miniTag, { backgroundColor: skin.surfaceSoft, borderColor: skin.line }]}>
                              <Text style={{ fontFamily: fonts.bodySemi, fontSize: 9.5, color: skin.muted }}>仅主助理</Text>
                            </View>
                          ) : null}
                        </View>
                      </View>
                    </Pressable>
                  );
                })}
              </View>
              {isMain && <MobilePhoneServiceChoices skin={skin}
                onSelect={kind => { triggerCommitHaptic(reducedMotion); resetAttemptUi(); setService(kind); }} />}
            </View>
          ) : (
            <View testID="phone-connect-platform-step1" style={{ gap: 10 }}>
              <View style={[styles.card, { backgroundColor: skin.surfaceSoft, borderColor: skin.line, borderWidth: uiAccents.borderThin }]}>
                <View style={styles.rowBetween}>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flex: 1, minWidth: 0 }}>
                    <View style={[styles.platformIconBox, { backgroundColor: skin.onlineSoft }]}>
                      <MaterialCommunityIcons name={selectedSpec.icon} size={18} color={skin.online} />
                    </View>
                    <View style={{ flex: 1, minWidth: 0 }}>
                      <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13.5, color: skin.ink }}>{selectedSpec.name}</Text>
                      <Text numberOfLines={1} style={{ fontSize: 11, color: skin.muted }}>接入身份：{assistantName}（{isMain ? "主助理" : "协作伙伴"}）</Text>
                    </View>
                  </View>
                  <Pressable
                    testID="phone-connect-change-platform-btn"
                    accessibilityRole="button"
                    onPress={() => { triggerCommitHaptic(reducedMotion); resetAttemptUi(); setSelectedPlatform(null); }}
                    style={({ pressed }) => [styles.chipBtn, { backgroundColor: skin.screen, borderColor: skin.line, borderWidth: uiAccents.borderThin }, det(pressed)]}
                  >
                    <Text style={{ fontFamily: fonts.bodySemi, fontSize: 11, color: skin.ink }}>换个应用</Text>
                  </Pressable>
                </View>
                <Text style={{ fontSize: 11.5, color: skin.muted, lineHeight: 17 }}>{selectedSpec.instruction}</Text>
              </View>

              {platformAccess && !platformAccess.allowed ? (
                <View testID="phone-source-connect-guardrail" style={[styles.card, { backgroundColor: uiAccents.pendingBg, borderColor: skin.line, borderWidth: uiAccents.borderThin }]}>
                  <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: uiAccents.pendingInk }}>当前身份受限</Text>
                  <Text style={{ fontSize: 11.5, lineHeight: 17, color: uiAccents.pendingInk }}>{platformAccess.reason}</Text>
                  <Pressable
                    testID="phone-connect-switch-feishu-btn"
                    accessibilityRole="button"
                    onPress={() => { triggerCommitHaptic(reducedMotion); resetAttemptUi(); setSelectedPlatform("feishu"); }}
                    style={({ pressed }) => [styles.primaryBtn, { backgroundColor: uiAccents.actionBg, borderColor: uiAccents.actionBorder }, det(pressed)]}
                  >
                    <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12, color: uiAccents.actionInk }}>改用飞书为「{assistantName}」单独接入</Text>
                  </Pressable>
                </View>
              ) : (
                <>
                  {selectedSpec.id === "feishu" ? (
                    <View style={[styles.card, { backgroundColor: skin.screen, borderColor: skin.line, borderWidth: uiAccents.borderThin }]}>
                      <View style={styles.rowBetween}>
                        <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12, color: skin.ink }}>服务区域</Text>
                        <View style={{ flexDirection: "row", gap: 6 }}>
                          {([{ id: "feishu", label: "飞书（国内）" }, { id: "lark", label: "Lark（国际）" }] as const).map((r) => {
                            const active = feishuRegion === r.id;
                            return (
                              <Pressable key={r.id} testID={`phone-connect-feishu-region-${r.id}`} accessibilityRole="button" onPress={() => setFeishuRegion(r.id)} style={[styles.chipBtn, { backgroundColor: active ? uiAccents.activeChipBg : skin.surfaceSoft, borderColor: active ? uiAccents.activeChipBorder : skin.line, borderWidth: uiAccents.borderThin }]}>
                                <Text style={{ fontFamily: active ? fonts.bodyBold : fonts.bodySemi, fontSize: 11, color: active ? uiAccents.activeChipInk : skin.muted }}>{r.label}</Text>
                              </Pressable>
                            );
                          })}
                        </View>
                      </View>
                      <View style={{ gap: 6 }}>
                        <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12, color: skin.ink }}>默认使用场景</Text>
                        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                          {FEISHU_SCENARIO_CHIPS.map((opt) => {
                            const active = feishuScenario === opt.value;
                            return (
                              <Pressable key={opt.value} testID={`phone-connect-feishu-scenario-${opt.value}`} accessibilityRole="button" onPress={() => setFeishuScenario(opt.value)} style={[styles.chipBtn, { backgroundColor: active ? uiAccents.activeChipBg : skin.surfaceSoft, borderColor: active ? uiAccents.activeChipBorder : skin.line, borderWidth: uiAccents.borderThin }]}>
                                <Text style={{ fontFamily: active ? fonts.bodyBold : fonts.bodySemi, fontSize: 11, color: active ? uiAccents.activeChipInk : skin.muted }}>{opt.label}</Text>
                              </Pressable>
                            );
                          })}
                        </View>
                      </View>
                      {feishuProbing ? (
                        <Text style={{ fontSize: 11, color: skin.muted }}>正在核对当前飞书绑定状态…</Text>
                      ) : feishuBinding ? (
                        <Text testID="phone-connect-feishu-existing" style={{ fontSize: 11, color: skin.online }}>
                          当前已绑定：{feishuBinding.feishuName || feishuBinding.appIdHint || "飞书机器人"}（可重新发起接入更新）
                        </Text>
                      ) : feishuProbeError ? (
                        <Text testID="phone-source-connect-probe-error" style={{ fontSize: 11, color: uiAccents.errorInk }}>{feishuProbeError}</Text>
                      ) : null}
                    </View>
                  ) : null}

                  {phase === "pending" || phase === "scanned" || phase === "saving" ? (
                    <View testID="phone-connect-step1-active" style={[styles.card, { backgroundColor: skin.screen, borderColor: skin.online, borderWidth: uiAccents.borderThin, alignItems: "center" }]}>
                      <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: skin.ink }}>第 1 步：扫码确认{selectedSpec.name}接入</Text>
                      {qrUrl && QrView ? (
                        <View style={styles.qrBox}><QrView value={qrUrl} size={156} color="#14181F" backgroundColor="#FFFFFF" /></View>
                      ) : (
                        <View style={[styles.qrPlaceholder, { backgroundColor: skin.surfaceSoft, borderColor: skin.line }]}>
                          <MaterialCommunityIcons name="qrcode" size={44} color={skin.online} />
                          <Text style={{ fontFamily: fonts.bodySemi, fontSize: 11, color: skin.muted, textAlign: "center" }}>
                            {verifiedHost ? `官方安全域名：${verifiedHost}` : "已生成扫码会话，等待确认"}
                          </Text>
                        </View>
                      )}
                      <Text testID="phone-connect-status-text" style={{ fontFamily: fonts.bodyBold, fontSize: 12, color: skin.online, textAlign: "center" }}>
                        {statusText || "等待扫码确认…"}{remainingMs !== null ? ` · ${formatInPhoneCountdownLabel(remainingMs)}` : ""}
                      </Text>
                      {instructionText ? <Text style={{ fontSize: 11, color: skin.muted, textAlign: "center", lineHeight: 16 }}>{instructionText}</Text> : null}
                      <View style={{ flexDirection: "row", gap: 8, width: "100%" }}>
                        <Pressable testID="phone-connect-retry-btn" accessibilityRole="button" onPress={() => void handleStartPlatformProvision()} style={({ pressed }) => [styles.secondaryBtn, { flex: 1, backgroundColor: skin.surfaceSoft, borderColor: skin.line }, det(pressed)]}>
                          <Text style={{ fontFamily: fonts.bodySemi, fontSize: 11.5, color: skin.ink }}>重新生成</Text>
                        </Pressable>
                        <Pressable testID="phone-connect-cancel-btn" accessibilityRole="button" onPress={() => { triggerCommitHaptic(reducedMotion); cancelActiveAttempt(); setPhase("cancelled"); setQrUrl(null); setStatusText("已取消本次接入"); }} style={({ pressed }) => [styles.secondaryBtn, { flex: 1, backgroundColor: skin.surfaceSoft, borderColor: skin.line }, det(pressed)]}>
                          <Text style={{ fontFamily: fonts.bodySemi, fontSize: 11.5, color: skin.muted }}>取消接入</Text>
                        </Pressable>
                      </View>
                    </View>
                  ) : null}

                  {successText ? (
                    <View testID="phone-connect-success" style={[styles.card, { backgroundColor: skin.onlineSoft, borderColor: skin.online, borderWidth: uiAccents.borderThin }]}>
                      <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: skin.online }}>{successText}</Text>
                      <Pressable testID="phone-connect-done-back-btn" accessibilityRole="button" onPress={() => { triggerCommitHaptic(reducedMotion); onBack(); }} style={({ pressed }) => [styles.primaryBtn, { backgroundColor: uiAccents.actionBg, borderColor: uiAccents.actionBorder }, det(pressed)]}>
                        <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12, color: uiAccents.actionInk }}>返回来源查看</Text>
                      </Pressable>
                    </View>
                  ) : null}

                  {errorText ? (
                    <View testID="phone-source-connect-error" style={[styles.noticeBox, { backgroundColor: uiAccents.errorBg, borderColor: uiAccents.errorInk }]}>
                      <MaterialCommunityIcons name="alert-circle-outline" size={15} color={uiAccents.errorInk} />
                      <Text style={{ flex: 1, fontSize: 11.5, lineHeight: 17, color: uiAccents.errorInk }}>{errorText}</Text>
                    </View>
                  ) : null}

                  {phase !== "pending" && phase !== "scanned" && phase !== "saving" && phase !== "connected" ? (
                    <Pressable testID="phone-connect-start-btn" accessibilityRole="button" disabled={phase === "starting"} onPress={() => void handleStartPlatformProvision()} style={({ pressed }) => [styles.primaryBtn, { backgroundColor: uiAccents.actionBg, borderColor: uiAccents.actionBorder, opacity: phase === "starting" ? 0.6 : 1 }, det(pressed)]}>
                      <MaterialCommunityIcons name="qrcode-scan" size={15} color={uiAccents.actionInk} />
                      <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: uiAccents.actionInk }}>
                        {phase === "starting" ? "正在生成接入码…" : selectedSpec.id === "feishu" ? "开始飞书机器人接入" : `开始${selectedSpec.name}扫码接入`}
                      </Text>
                    </Pressable>
                  ) : null}
                </>
              )}
            </View>
          )
        ) : !isMain ? (
          <View testID="phone-source-connect-guardrail" style={[styles.card, { backgroundColor: uiAccents.pendingBg, borderColor: skin.line, borderWidth: uiAccents.borderThin }]}>
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: uiAccents.pendingInk }}>订阅源仅归属主助理</Text>
            <Text style={{ fontSize: 11.5, lineHeight: 17, color: uiAccents.pendingInk }}>
              为保护隐私，订阅源与个人简报仅归属主助理；请切回主助理后再添加订阅源。
            </Text>
          </View>
        ) : (
          <View testID="phone-connect-rss-form" style={{ gap: 10 }}>
            <View style={[styles.card, { backgroundColor: skin.screen, borderColor: skin.line, borderWidth: uiAccents.borderThin }]}>
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13, color: skin.ink }}>添加 RSS / 信息订阅源</Text>
              <Text style={{ fontSize: 11.5, color: skin.muted, lineHeight: 17 }}>
                输入 RSS / Atom 链接或网站地址，中继会自动识别并接入到「{assistantName}」的来源列表。
              </Text>
              <View style={{ gap: 6 }}>
                <Text style={{ fontFamily: fonts.bodySemi, fontSize: 11.5, color: skin.ink }}>订阅地址</Text>
                <TextInput testID="phone-rss-url-input" value={rssUrl} onChangeText={(v) => { setRssUrl(v); if (errorText) setErrorText(null); }} placeholder="https://example.com/feed.xml" placeholderTextColor={skin.muted} autoCapitalize="none" autoCorrect={false} keyboardType="url" style={[styles.input, { backgroundColor: skin.surfaceSoft, borderColor: skin.line, color: skin.ink }]} />
              </View>
              <View style={{ gap: 6 }}>
                <Text style={{ fontFamily: fonts.bodySemi, fontSize: 11.5, color: skin.ink }}>名称（可选）</Text>
                <TextInput testID="phone-rss-label-input" value={rssLabel} onChangeText={setRssLabel} placeholder="如：科技早报、项目更新" placeholderTextColor={skin.muted} style={[styles.input, { backgroundColor: skin.surfaceSoft, borderColor: skin.line, color: skin.ink }]} />
              </View>
            </View>

            {errorText ? (
              <View testID="phone-source-connect-error" style={[styles.noticeBox, { backgroundColor: uiAccents.errorBg, borderColor: uiAccents.errorInk }]}>
                <MaterialCommunityIcons name="alert-circle-outline" size={15} color={uiAccents.errorInk} />
                <Text style={{ flex: 1, fontSize: 11.5, lineHeight: 17, color: uiAccents.errorInk }}>{errorText}</Text>
              </View>
            ) : null}

            {successText ? (
              <View testID="phone-connect-success" style={[styles.card, { backgroundColor: skin.onlineSoft, borderColor: skin.online, borderWidth: uiAccents.borderThin }]}>
                <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: skin.online }}>{successText}</Text>
                <Pressable testID="phone-connect-done-back-btn" accessibilityRole="button" onPress={() => { triggerCommitHaptic(reducedMotion); onBack(); }} style={({ pressed }) => [styles.primaryBtn, { backgroundColor: uiAccents.actionBg, borderColor: uiAccents.actionBorder }, det(pressed)]}>
                  <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12, color: uiAccents.actionInk }}>返回来源查看</Text>
                </Pressable>
              </View>
            ) : null}

            <Pressable testID="phone-rss-submit-btn" accessibilityRole="button" disabled={rssBusy} onPress={() => void handleSubmitRss()} style={({ pressed }) => [styles.primaryBtn, { backgroundColor: uiAccents.actionBg, borderColor: uiAccents.actionBorder, opacity: rssBusy ? 0.6 : 1 }, det(pressed)]}>
              <MaterialCommunityIcons name="rss" size={15} color={uiAccents.actionInk} />
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: uiAccents.actionInk }}>{rssBusy ? "正在识别并接入…" : "识别并添加订阅"}</Text>
            </Pressable>
          </View>
        )}
      </ScrollView>
    </View>
  );
});

const styles = StyleSheet.create({
  topBar: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, paddingHorizontal: 10, paddingVertical: 8 },
  backPill: { flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 9, paddingVertical: 5, borderRadius: 9 },
  modeBar: { flexDirection: "row", gap: 6, paddingHorizontal: 10, paddingVertical: 7, borderBottomWidth: 1 },
  modePill: { flex: 1, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 5, paddingVertical: 6, borderRadius: 9 },
  noticeBox: { flexDirection: "row", alignItems: "flex-start", gap: 7, padding: 10, borderRadius: 10, borderWidth: 1 },
  platformRow: { flexBasis: "48%", minWidth: 106, flexDirection: "row", alignItems: "center", gap: 6, padding: 6, minHeight: 44, borderRadius: 10 },
  platformIconBox: { width: 27, height: 27, borderRadius: 9, alignItems: "center", justifyContent: "center" },
  miniTag: { paddingHorizontal: 5.5, paddingVertical: 1.5, borderRadius: 5, borderWidth: 1 },
  card: { padding: 12, borderRadius: 12, gap: 9 },
  rowBetween: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 8 },
  chipBtn: { paddingHorizontal: 9, paddingVertical: 5, borderRadius: 8 },
  qrBox: { maxWidth: "100%", padding: 10, borderRadius: 12, backgroundColor: "#FFFFFF" },
  qrPlaceholder: { width: "100%", paddingVertical: 16, paddingHorizontal: 12, borderRadius: 10, borderWidth: 1, alignItems: "center", gap: 6 },
  primaryBtn: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6, paddingVertical: 10, paddingHorizontal: 14, borderRadius: 10, borderWidth: 1 },
  secondaryBtn: { alignItems: "center", justifyContent: "center", paddingVertical: 8, paddingHorizontal: 10, borderRadius: 9, borderWidth: 1 },
  input: { borderWidth: 1, borderRadius: 9, paddingHorizontal: 10, paddingVertical: 8, fontSize: 12.5 },
});
