/** Mobile per-assistant Feishu Bot binding, drift sync, scenario picker, and Bot-to-Bot thread card. */
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ComponentType } from "react";
import * as RN from "react-native";
import { Image, Pressable, StyleSheet, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { sanitizeConnectorQrUrl } from "@herdr-pocket/protocol";
import { MOBILE_QR_POLL_INTERVAL_MS } from "../lib/connectorSetupClient";
import {
  FEISHU_BOT_CHAIN_DEPTH_MAX, FEISHU_BOT_CHAIN_DEPTH_MIN, FEISHU_SCENARIO_OPTIONS,
  beginMobileFeishuBotProvision, buildFeishuGroupPermissionSummary, buildMobileFeishuRoomPolicyPayload,
  cancelMobileFeishuBotProvision, clampFeishuBotChainDepth, deleteMobileFeishuRoomPolicy,
  describeFeishuSyncDrift, fetchMobileFeishuBindings, findFeishuBindingForAssistant,
  formatFeishuGroupCapabilityLabel, formatFeishuRoomStatusLabel, formatFeishuScenarioLabel,
  isMobileDemoMode, listMobileFeishuGroups, pollMobileFeishuBotProvision, resolveFeishuConsoleUrl,
  revokeMobileFeishuBotBinding, syncMobileFeishuBotIdentity, updateMobileFeishuBotBinding,
  upsertMobileFeishuRoomPolicy, readFeishuClientError, validateFeishuBindingReadBack, type FeishuBotIdentityView, type FeishuBotProvisionAttemptView,
  type FeishuBotRegion, type FeishuGroupSummary, type FeishuRoomPolicyView, type FeishuScenarioMode, type FeishuTargetKind,
  type MobileFeishuBindingClientOptions,
} from "../lib/feishuBotBindings";
import { fonts, makePalette, radius, space, type Palette } from "../theme/tokens";
import * as Pocket from "./pocket";
import type { SheetAction } from "./pocket";

export type MobileFeishuQrComponent = ComponentType<{ value?: string; size?: number; color?: string; backgroundColor?: string }>;
export interface MobileFeishuBotCardProps {
  targetKind: FeishuTargetKind;
  botId?: string;
  assistantName: string;
  assistantDesc?: string;
  palette?: Palette;
  initialBinding?: FeishuBotIdentityView | null;
  initialRoomPolicies?: FeishuRoomPolicyView[];
  apiOptions?: MobileFeishuBindingClientOptions;
  pollIntervalMs?: number;
  QrComponent?: MobileFeishuQrComponent;
  onOpenExternalUrl?: (url: string) => void | boolean | Promise<void | boolean>;
  onCopyText?: (text: string) => void | boolean | Promise<void | boolean>;
  onProvisionStart?: () => void;
  onAssistantNameSynced?: (nextName: string) => void;
  onBindingChange?: (binding: FeishuBotIdentityView | null) => void;
}

const openUrlDefault = async (url: string): Promise<void> => {
  const openFn = (RN as unknown as { Linking?: { openURL?: (u: string) => Promise<unknown> } }).Linking?.openURL;
  if (typeof openFn !== "function") throw new Error("当前环境不支持打开外部链接");
  const res = await openFn(url);
  if (res === false) throw new Error("无法打开飞书开放平台后台，请手动访问");
};
const copyTextDefault = async (text: string): Promise<boolean> => {
  const mod = await import("expo-clipboard");
  if (typeof mod?.setStringAsync !== "function") return false;
  await mod.setStringAsync(text);
  return true;
};

function PocketThemedSwitch({ value, onChange, disabled, label, testID, palette: p }: {
  value: boolean; onChange: (next: boolean) => void; disabled?: boolean; label: string; testID?: string; palette: Palette;
}) {
  return (
    <Pressable testID={testID} accessibilityRole="switch" accessibilityLabel={label}
      accessibilityState={{ checked: value, disabled: Boolean(disabled) }} disabled={disabled} hitSlop={8} onPress={() => onChange(!value)}
      style={{ width: 50, height: 28, borderRadius: 14, padding: 3, justifyContent: "center", alignItems: value ? "flex-end" : "flex-start",
        backgroundColor: value ? p.primary : (p.dark ? p.surface3 : p.divider), opacity: disabled ? 0.5 : 1 }}>
      <View style={{ width: 22, height: 22, borderRadius: 11, backgroundColor: value ? p.onPrimary : (p.dark ? p.ink : p.surface) }} />
    </Pressable>
  );
}

export const MobileFeishuBotCard = memo(function MobileFeishuBotCard({
  targetKind, botId, assistantName, assistantDesc, palette: paletteOverride, initialBinding, initialRoomPolicies,
  apiOptions, pollIntervalMs = MOBILE_QR_POLL_INTERVAL_MS, QrComponent,
  onOpenExternalUrl, onCopyText, onProvisionStart, onAssistantNameSynced, onBindingChange,
}: MobileFeishuBotCardProps) {
  const { PocketButton, PocketDialog, PocketActionSheet } = Pocket;
  const p = paletteOverride ?? makePalette(false);
  const demo = isMobileDemoMode(apiOptions);
  const [binding, setBinding] = useState<FeishuBotIdentityView | null>(initialBinding ?? null);
  const [roomPolicies, setRoomPolicies] = useState<FeishuRoomPolicyView[]>(() =>
    initialBinding && initialRoomPolicies ? initialRoomPolicies.filter((pol) => pol.bindingId === initialBinding.bindingId) : [],
  );
  const [groups, setGroups] = useState<FeishuGroupSummary[]>([]);
  const [groupsLoaded, setGroupsLoaded] = useState(false);
  const [loading, setLoading] = useState(initialBinding === undefined);
  const [busy, setBusy] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [noticeText, setNoticeText] = useState<string | null>(null);
  const [region, setRegion] = useState<FeishuBotRegion>("feishu");
  const [initScenario, setInitScenario] = useState<FeishuScenarioMode>(targetKind === "project" ? "multi_bot_war_room" : "work_group_oncall");
  const [initAllowPeerDm, setInitAllowPeerDm] = useState(false);
  const [initScenarioSheetOpen, setInitScenarioSheetOpen] = useState(false);
  const [attempt, setAttempt] = useState<FeishuBotProvisionAttemptView | null>(null);
  const [scenarioSheetOpen, setScenarioSheetOpen] = useState(false);
  const [regionSheetOpen, setRegionSheetOpen] = useState(false);
  const [revokeOpen, setRevokeOpen] = useState(false);
  const [avatarFailed, setAvatarFailed] = useState(false);
  const [loadedQrComp, setLoadedQrComp] = useState<MobileFeishuQrComponent | null>(() => QrComponent ?? null);
  const mountedRef = useRef(true);
  const attemptIdRef = useRef<string | null>(null);
  const pollingRef = useRef(false);
  const onBindingChangeRef = useRef(onBindingChange);
  onBindingChangeRef.current = onBindingChange;
  const onAssistantNameSyncedRef = useRef(onAssistantNameSynced);
  onAssistantNameSyncedRef.current = onAssistantNameSynced;

  const loadBinding = useCallback(async (notify = false): Promise<{ ok: boolean; binding: FeishuBotIdentityView | null; roomPolicies: FeishuRoomPolicyView[] }> => {
    setErrorText(null);
    setNoticeText(null);
    setLoading(true);
    try {
      const res = await fetchMobileFeishuBindings(apiOptions);
      if (!mountedRef.current) return { ok: false, binding: null, roomPolicies: [] };
      if (!Array.isArray(res.bindings) || !Array.isArray(res.roomPolicies)) {
        setErrorText("读取飞书机器人与群策略数据不完整，请刷新确认");
        return { ok: false, binding: null, roomPolicies: [] };
      }
      const hit = findFeishuBindingForAssistant(res.bindings, targetKind, botId) ?? null;
      const policies = hit ? res.roomPolicies.filter((pol) => pol.bindingId === hit.bindingId) : [];
      setBinding(hit); setRoomPolicies(policies); setAvatarFailed(false);
      if (notify) onBindingChangeRef.current?.(hit);
      return { ok: true, binding: hit, roomPolicies: policies };
    } catch (err) {
      if (mountedRef.current) {
        setNoticeText(null);
        setErrorText(err instanceof Error && err.message.trim() ? err.message.trim() : "暂时无法读取飞书机器人状态");
      }
      return { ok: false, binding: null, roomPolicies: [] };
    } finally { if (mountedRef.current) setLoading(false); }
  }, [apiOptions, botId, targetKind]);

  useEffect(() => {
    mountedRef.current = true;
    if (initialBinding === undefined) void loadBinding();
    return () => {
      mountedRef.current = false;
      const id = attemptIdRef.current; attemptIdRef.current = null;
      if (id) void cancelMobileFeishuBotProvision(id, apiOptions);
    };
  }, [apiOptions, initialBinding, loadBinding]);

  const safeQrUrl = useMemo(() => (attempt?.qrUrl ? sanitizeConnectorQrUrl(attempt.qrUrl, "feishu") : undefined), [attempt?.qrUrl]);

  useEffect(() => {
    if (QrComponent || loadedQrComp || !safeQrUrl) return;
    let alive = true;
    void import("react-native-qrcode-svg").then((mod) => {
      const comp = (mod.default ?? mod) as MobileFeishuQrComponent;
      if (alive && typeof comp === "function") setLoadedQrComp(() => comp);
    }).catch(() => {});
    return () => { alive = false; };
  }, [QrComponent, loadedQrComp, safeQrUrl]);

  const pollOnce = useCallback(async (id: string) => {
    if (pollingRef.current) return;
    pollingRef.current = true;
    try {
      const next = await pollMobileFeishuBotProvision(id, apiOptions);
      if (!mountedRef.current || attemptIdRef.current !== id) return;
      if (next.status === "connected") {
        attemptIdRef.current = null; setAttempt(null);
        const verified = await loadBinding(true);
        if (!mountedRef.current) return;
        if (verified.ok && verified.binding) {
          setNoticeText("已接入飞书机器人");
        } else {
          setNoticeText(null);
          setErrorText("飞书授权已返回，但回读绑定状态失败，请刷新确认");
        }
        return;
      }
      if (next.status === "expired" || next.status === "failed" || next.status === "cancelled") attemptIdRef.current = null;
      setAttempt(next);
    } catch (err) {
      if (!mountedRef.current) return;
      attemptIdRef.current = null; setAttempt(null);
      setErrorText(err instanceof Error && err.message.trim() ? err.message.trim() : "轮询授权状态失败，请重试");
    } finally { pollingRef.current = false; }
  }, [apiOptions, loadBinding]);

  useEffect(() => {
    if (!attempt || demo || (attempt.status !== "pending" && attempt.status !== "scanned" && attempt.status !== "saving")) return;
    const timer = setInterval(() => { void pollOnce(attempt.id); }, pollIntervalMs);
    return () => clearInterval(timer);
  }, [attempt, demo, pollIntervalMs, pollOnce]);

  const startProvision = useCallback(async () => {
    const cleanName = assistantName.trim() || (targetKind === "main" ? "小羊" : "协作助理");
    const cleanDesc = assistantDesc?.trim() || undefined;
    // For the main assistant against a live relay, let the relay coordinator resolve the authoritative
    // customized main assistant name (`settings.customName`) instead of overwriting it with stale defaults.
    const includeExplicitName = targetKind === "project" || isMobileDemoMode(apiOptions);
    setBusy("provision"); setErrorText(null); setNoticeText(null);
    try {
      if (attemptIdRef.current) void cancelMobileFeishuBotProvision(attemptIdRef.current, apiOptions);
      const res = await beginMobileFeishuBotProvision({
        targetKind, ...(targetKind === "project" && botId ? { botId } : {}), region,
        ...(includeExplicitName && cleanName ? { name: cleanName } : {}),
        ...(cleanDesc ? { desc: cleanDesc } : {}), scenario: initScenario, allowPeerDm: initAllowPeerDm,
      }, apiOptions);
      if (!mountedRef.current) return;
      attemptIdRef.current = res.attempt.id; setAttempt(res.attempt);
    } catch (err) {
      if (mountedRef.current) {
        setNoticeText(null);
        setErrorText(err instanceof Error && err.message.trim() ? err.message.trim() : "暂时无法发起飞书 Bot 申请");
      }
    } finally { if (mountedRef.current) setBusy(null); }
  }, [apiOptions, assistantDesc, assistantName, botId, initAllowPeerDm, initScenario, region, targetKind]);

  const handleSync = useCallback(async (direction: "probe" | "pull_to_assistant") => {
    if (!binding) return;
    setBusy("sync"); setErrorText(null); setNoticeText(null);
    try {
      const res = await syncMobileFeishuBotIdentity(binding.bindingId, direction, apiOptions);
      if (!mountedRef.current) return;
      setBinding(res.binding); setAvatarFailed(false); onBindingChangeRef.current?.(res.binding);
      const remoteName = res.binding.feishuName?.trim() || "";
      const hasUnknown = res.binding.syncStates.includes("unknown");
      if (direction === "pull_to_assistant") {
        const syncedName = res.updatedAssistant?.name?.trim() || "";
        if (!remoteName || !syncedName) {
          setNoticeText(null);
          setErrorText("飞书侧未返回机器人名称，已保留当前本地名称");
          return;
        }
        onAssistantNameSyncedRef.current?.(syncedName);
        setNoticeText("已将飞书机器人名称同步到当前助理");
        return;
      }
      if (!remoteName) {
        setNoticeText(null);
        setErrorText("飞书侧未返回机器人名称，已保留本地名称并待重新核对");
        return;
      }
      if (hasUnknown) {
        setNoticeText(null);
        setErrorText("部分飞书机器人资料暂未核对完成，请稍后重试");
        return;
      }
      setNoticeText(
        res.binding.syncStates.includes("name_drift")
          ? "已刷新飞书机器人资料（检测到名称差异，已保留本地名称）"
          : "已刷新飞书机器人资料",
      );
    } catch (err) {
      if (mountedRef.current) {
        setNoticeText(null);
        setErrorText(err instanceof Error && err.message.trim() ? err.message.trim() : "同步飞书资料失败");
      }
    } finally { if (mountedRef.current) setBusy(null); }
  }, [apiOptions, binding]);

  const handleOpenConsole = useCallback(async () => {
    if (!binding) return;
    setErrorText(null);
    setNoticeText(null);
    const nameToCopy =
      targetKind === "main"
        ? (binding.assistantName?.trim() || assistantName.trim())
        : (assistantName.trim() || binding.assistantName?.trim() || "");
    let copied = false;
    if (nameToCopy) {
      try {
        copied = (await (onCopyText ?? copyTextDefault)(nameToCopy)) !== false;
      } catch {
        copied = false;
      }
    }
    let openError: string | null = null;
    try {
      const openedResult = await (onOpenExternalUrl ?? openUrlDefault)(resolveFeishuConsoleUrl(binding));
      if (openedResult === false) {
        openError = "无法打开飞书开放平台后台，请手动访问";
      }
    } catch (err) {
      openError =
        err instanceof Error && err.message.trim()
          ? `无法打开飞书开放平台后台：${err.message.trim()}`
          : "无法打开飞书开放平台后台，请手动访问";
    }
    if (!mountedRef.current) return;
    if (openError) {
      setNoticeText(null);
      setErrorText(copied ? `${openError}（助理名称已复制到剪贴板）` : openError);
      return;
    }
    if (nameToCopy && !copied) {
      setNoticeText("正在打开飞书后台（复制助理名称失败，请手动输入）");
      return;
    }
    setNoticeText(copied ? "已复制助理名称，正在打开飞书后台" : "正在打开飞书后台");
  }, [assistantName, binding, onCopyText, onOpenExternalUrl, targetKind]);

  const handlePatch = useCallback(async (rawPatch: Parameters<typeof updateMobileFeishuBotBinding>[1]) => {
    if (!binding) return;
    const patch = rawPatch.defaultScenario === "owner_dm"
      ? { ...rawPatch, pureLlmReplyEnabled: rawPatch.pureLlmReplyEnabled ?? false, botToBotThreadEnabled: rawPatch.botToBotThreadEnabled ?? false }
      : rawPatch;
    setBusy("patch"); setErrorText(null); setNoticeText(null);
    try {
      const res = await updateMobileFeishuBotBinding(binding.bindingId, patch, apiOptions);
      if (!mountedRef.current) return;
      if (!demo) {
        const readBack = await fetchMobileFeishuBindings(apiOptions);
        if (!mountedRef.current) return;
        const checked = validateFeishuBindingReadBack(readBack, binding.bindingId);
        if (!checked.ok) {
          setNoticeText(null);
          setErrorText(checked.error);
          return;
        }
        const verified = checked.binding;
        const mismatch = (patch.defaultScenario !== undefined && verified.defaultScenario !== patch.defaultScenario)
          || (patch.allowPeerDm !== undefined && Boolean(verified.allowPeerDm) !== patch.allowPeerDm)
          || (patch.pureLlmReplyEnabled !== undefined && verified.pureLlmReplyEnabled !== patch.pureLlmReplyEnabled)
          || (patch.botToBotThreadEnabled !== undefined && verified.botToBotThreadEnabled !== patch.botToBotThreadEnabled)
          || (patch.maxBotChainDepth !== undefined && verified.maxBotChainDepth !== clampFeishuBotChainDepth(patch.maxBotChainDepth));
        setBinding(verified);
        setRoomPolicies(checked.roomPolicies);
        onBindingChangeRef.current?.(verified);
        if (mismatch) {
          setNoticeText(null);
          setErrorText("保存已提交但回读校验未通过，请刷新后重试");
          return;
        }
      } else {
        setBinding(res.binding); onBindingChangeRef.current?.(res.binding);
      }
      setNoticeText("已保存并核实飞书机器人设置");
    } catch (err) {
      if (mountedRef.current) {
        setNoticeText(null);
        setErrorText(err instanceof Error && err.message.trim() ? err.message.trim() : "保存或回读飞书机器人设置失败");
      }
    } finally { if (mountedRef.current) setBusy(null); }
  }, [apiOptions, binding, demo]);

  const handleLoadGroups = useCallback(async () => {
    if (!binding) return;
    setBusy("groups"); setErrorText(null); setNoticeText(null);
    try {
      const [groupResult, stateResult] = await Promise.allSettled([
        listMobileFeishuGroups(binding.bindingId, apiOptions),
        fetchMobileFeishuBindings(apiOptions),
      ]);
      if (!mountedRef.current) return;
      if (groupResult.status === "rejected") {
        setErrorText(readFeishuClientError(groupResult.reason, "读取飞书群聊列表失败"));
        return;
      }
      setGroups(groupResult.value.groups ?? []); setGroupsLoaded(true);
      if (stateResult.status === "rejected") {
        const msg = readFeishuClientError(stateResult.reason, "");
        setErrorText(`群聊列表已读取，但刷新最新策略失败${msg ? `（${msg}）` : ""}，当前策略状态可能不是最新，请重试`);
        return;
      }
      if (demo) {
        const fresh = (stateResult.value.bindings ?? []).find((b) => b.bindingId === binding.bindingId && b.status !== "revoked") ?? null;
        if (fresh) { setBinding(fresh); onBindingChangeRef.current?.(fresh); }
        if (Array.isArray(stateResult.value.roomPolicies)) {
          setRoomPolicies(stateResult.value.roomPolicies.filter((pol) => pol.bindingId === binding.bindingId));
        }
        return;
      }
      const checked = validateFeishuBindingReadBack(stateResult.value, binding.bindingId);
      if (!checked.ok) {
        setErrorText(checked.error);
        return;
      }
      setBinding(checked.binding);
      setRoomPolicies(checked.roomPolicies);
      onBindingChangeRef.current?.(checked.binding);
    } catch (err) {
      if (mountedRef.current) {
        setNoticeText(null);
        setErrorText(err instanceof Error && err.message.trim() ? err.message.trim() : "读取飞书群聊列表失败");
      }
    } finally { if (mountedRef.current) setBusy(null); }
  }, [apiOptions, binding, demo]);

  const handleRoomAction = useCallback(async (chatId: string, roomName: string | undefined, mode: "enable" | "disable") => {
    if (!binding) return;
    setBusy(`room:${chatId}`); setErrorText(null); setNoticeText(null);
    const payload = buildMobileFeishuRoomPolicyPayload(binding, mode, roomName);
    const expectedEnabled = payload.enabled ?? true;
    const expectedDepth = clampFeishuBotChainDepth(payload.maxBotChainDepth);
    try {
      const res = await upsertMobileFeishuRoomPolicy(chatId, payload, apiOptions);
      if (!mountedRef.current) return;
      if (!demo) {
        const readBack = await fetchMobileFeishuBindings(apiOptions);
        if (!mountedRef.current) return;
        const checked = validateFeishuBindingReadBack(readBack, binding.bindingId);
        if (!checked.ok) {
          setNoticeText(null);
          setErrorText(checked.error);
          return;
        }
        setBinding(checked.binding);
        setRoomPolicies(checked.roomPolicies);
        onBindingChangeRef.current?.(checked.binding);
        const verified = checked.roomPolicies.find((pol) =>
          pol.roomId === chatId
          && pol.scenario === payload.scenario
          && pol.enabled === expectedEnabled
          && pol.pureLlmEnabled === payload.pureLlmEnabled
          && pol.allowBotToBotInThread === payload.allowBotToBotInThread
          && pol.maxBotChainDepth === expectedDepth,
        );
        if (!verified) {
          setNoticeText(null);
          setErrorText("群聊策略已提交但回读校验未一致，请刷新确认");
          return;
        }
      } else {
        setRoomPolicies((cur) => [...cur.filter((pol) => pol.roomId !== chatId), res.policy]);
      }
      setNoticeText(mode === "enable" ? `已单独开启「${roomName || chatId}」的群聊响应` : `已停用「${roomName || chatId}」的群聊响应`);
    } catch (err) {
      if (mountedRef.current) {
        setNoticeText(null);
        setErrorText(readFeishuClientError(err, "保存群聊策略失败"));
      }
    } finally { if (mountedRef.current) setBusy(null); }
  }, [apiOptions, binding, demo]);

  const handleResetRoomPolicy = useCallback(async (chatId: string, roomName?: string) => {
    if (!binding) return;
    setBusy(`room:${chatId}`); setErrorText(null); setNoticeText(null);
    try {
      await deleteMobileFeishuRoomPolicy(chatId, binding.bindingId, apiOptions);
      if (!mountedRef.current) return;
      if (!demo) {
        const readBack = await fetchMobileFeishuBindings(apiOptions);
        if (!mountedRef.current) return;
        const checked = validateFeishuBindingReadBack(readBack, binding.bindingId);
        if (!checked.ok) {
          setNoticeText(null);
          setErrorText(checked.error);
          return;
        }
        setBinding(checked.binding);
        setRoomPolicies(checked.roomPolicies);
        onBindingChangeRef.current?.(checked.binding);
        if (checked.roomPolicies.some((pol) => pol.roomId === chatId)) {
          setNoticeText(null);
          setErrorText("恢复默认已提交但回读仍有单独设置，请刷新确认");
          return;
        }
      } else {
        setRoomPolicies((cur) => cur.filter((pol) => pol.roomId !== chatId));
      }
      setNoticeText(`「${roomName || chatId}」已恢复跟随默认设置`);
    } catch (err) {
      if (mountedRef.current) {
        setNoticeText(null);
        setErrorText(readFeishuClientError(err, "恢复群聊默认设置失败"));
      }
    } finally { if (mountedRef.current) setBusy(null); }
  }, [apiOptions, binding, demo]);

  const handleRevoke = useCallback(async () => {
    if (!binding) return;
    setBusy("revoke"); setErrorText(null);
    try {
      await revokeMobileFeishuBotBinding(binding.bindingId, apiOptions);
      if (!mountedRef.current) return;
      setRevokeOpen(false); setBinding(null); onBindingChangeRef.current?.(null); setNoticeText("已解除飞书机器人绑定");
    } catch (err) {
      if (mountedRef.current) {
        setNoticeText(null);
        setErrorText(err instanceof Error && err.message.trim() ? err.message.trim() : "解除绑定失败，请重试");
      }
    } finally { if (mountedRef.current) setBusy(null); }
  }, [apiOptions, binding]);

  const drift = useMemo(() => (binding ? describeFeishuSyncDrift(binding.syncStates) : null), [binding]);
  const permSummary = useMemo(() => (binding ? buildFeishuGroupPermissionSummary(binding, roomPolicies) : null), [binding, roomPolicies]);
  const visibleRooms = useMemo(() => {
    const map = new Map<string, { chatId: string; name: string }>();
    for (const g of groups) map.set(g.chatId, { chatId: g.chatId, name: g.name });
    for (const pol of roomPolicies) {
      if (!map.has(pol.roomId)) map.set(pol.roomId, { chatId: pol.roomId, name: pol.roomName || pol.roomId });
    }
    return [...map.values()];
  }, [groups, roomPolicies]);
  const chainDepth = clampFeishuBotChainDepth(binding?.maxBotChainDepth);
  const safeAvatarUrl = binding?.feishuAvatarUrl && /^https:\/\//i.test(binding.feishuAvatarUrl) && !avatarFailed ? binding.feishuAvatarUrl : null;
  const QrView = QrComponent ?? loadedQrComp;
  const scenarioActions: SheetAction[] = FEISHU_SCENARIO_OPTIONS.map((opt) => ({
    key: opt.value, label: opt.label, sub: opt.hint,
    icon: opt.value === "owner_dm" ? "account-outline" : opt.value === "multi_bot_war_room" ? "account-group-outline" : opt.value === "work_group_oncall" ? "forum-outline" : "eye-outline",
    onPress: () => { void handlePatch({ defaultScenario: opt.value }); },
  }));
  const initScenarioActions: SheetAction[] = FEISHU_SCENARIO_OPTIONS.filter((opt) => opt.value !== "quiet_observer").map((opt) => ({
    key: opt.value, label: opt.value === "work_group_oncall" ? "群聊 @ 响应（安全隔离 · 推荐）" : opt.label, sub: opt.hint,
    icon: opt.value === "owner_dm" ? "account-outline" : opt.value === "multi_bot_war_room" ? "account-group-outline" : "forum-outline",
    onPress: () => { setInitScenario(opt.value); },
  }));
  const regionActions: SheetAction[] = [
    { key: "feishu", label: "飞书（中国版）", sub: "连接飞书开放平台机器人", icon: "web", onPress: () => setRegion("feishu") },
    { key: "lark", label: "Lark（国际版）", sub: "连接 Lark 开放平台机器人", icon: "earth", onPress: () => setRegion("lark") },
  ];
  const pillTone = (tone: "mint" | "warn" | "neutral" | "sky") =>
    tone === "mint" ? { bg: p.mintContainer, fg: p.mint } : tone === "warn" ? { bg: p.warnContainer, fg: p.warn } : tone === "sky" ? { bg: p.skyContainer, fg: p.sky } : { bg: p.surface3, fg: p.muted };

  return (
    <View testID="mobile-feishu-bot-card" style={[styles.card, { backgroundColor: p.surface2, borderColor: p.divider }]}>
      <View style={styles.headRow}>
        {safeAvatarUrl ? (
          <Image source={{ uri: safeAvatarUrl }} onError={() => setAvatarFailed(true)} style={[styles.avatar, { borderColor: p.divider, backgroundColor: p.surface }]} />
        ) : (
          <View style={[styles.avatar, { borderColor: p.divider, backgroundColor: p.skyContainer }]}>
            <MaterialCommunityIcons name="robot-outline" size={20} color={p.sky} />
          </View>
        )}
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <View style={styles.pillRow}>
            <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 14.5, color: p.ink, flexShrink: 1 }}>
              {binding ? (binding.feishuName || binding.assistantName) : "飞书接入与群聊协作"}
            </Text>
            <View style={[styles.pill, { backgroundColor: pillTone(binding ? "sky" : "neutral").bg }]}>
              <Text style={{ fontFamily: fonts.bodySemi, fontSize: 11, color: pillTone(binding ? "sky" : "neutral").fg }}>
                {binding ? (binding.region === "lark" ? "Lark" : "飞书") : (loading ? "读取中" : "未绑定")}
              </Text>
            </View>
            {binding ? (
              <View style={[styles.pill, { backgroundColor: p.surface3 }]}>
                <Text style={{ fontFamily: fonts.bodySemi, fontSize: 11, color: p.muted }}>{formatFeishuGroupCapabilityLabel(binding.groupMsgCapability)}</Text>
              </View>
            ) : null}
          </View>
          <Text numberOfLines={2} style={{ fontFamily: fonts.body, fontSize: 12, color: p.muted }}>
            {binding
              ? (binding.appIdHint ? `应用标识 ${binding.appIdHint}` : "独立收发该助理的飞书私聊与群聊消息")
              : `为「${assistantName.trim() || (targetKind === "main" ? "主助理" : "当前助理")}」绑定独立飞书机器人，支持私聊与项目群协同`}
          </Text>
        </View>
      </View>

      {!binding ? (
        <View style={{ gap: space.sm }}>
          <Pressable testID="mobile-feishu-init-scenario-picker" accessibilityRole="button" accessibilityLabel="群聊响应策略"
            disabled={busy !== null} onPress={() => setInitScenarioSheetOpen(true)}
            style={[styles.selectRow, { backgroundColor: p.surface, borderColor: p.divider }]}>
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text style={{ fontFamily: fonts.body, fontSize: 11.5, color: p.muted }}>群聊响应策略</Text>
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13.5, color: p.ink }}>{formatFeishuScenarioLabel(initScenario)}</Text>
            </View>
            <MaterialCommunityIcons name="chevron-right" size={19} color={p.muted} />
          </Pressable>
          <View style={styles.switchRow}>
            <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
              <Text style={{ fontFamily: fonts.bodySemi, fontSize: 13, color: p.ink }}>允许其他同事私聊（安全隔离回复）</Text>
              <Text style={{ fontFamily: fonts.body, fontSize: 11.5, color: p.muted }}>非机主私聊走隔离沙箱，绝不触达私人记忆与本机权限</Text>
            </View>
            <PocketThemedSwitch testID="mobile-feishu-init-peer-dm-switch" label="允许其他同事私聊" value={initAllowPeerDm}
              disabled={busy !== null} palette={p} onChange={setInitAllowPeerDm} />
          </View>
          <View style={styles.actionRow}>
            <Pressable testID="mobile-feishu-region-picker" accessibilityRole="button" onPress={() => setRegionSheetOpen(true)}
              style={[styles.selectRow, { flex: 1, backgroundColor: p.surface, borderColor: p.divider }]}>
              <Text style={{ fontFamily: fonts.bodySemi, fontSize: 13, color: p.ink }}>{region === "lark" ? "Lark（国际版）" : "飞书（中国版）"}</Text>
              <MaterialCommunityIcons name="chevron-down" size={18} color={p.muted} />
            </Pressable>
            <PocketButton size="sm" icon="qrcode-scan" loading={busy === "provision"} disabled={busy !== null}
              a11y="为该助理申请飞书 Bot" onPress={() => { onProvisionStart?.(); void startProvision(); }}>为该助理申请飞书 Bot</PocketButton>
          </View>
          {attempt ? (
            <View testID="mobile-feishu-qr-stage" style={[styles.subBox, { backgroundColor: p.surface, borderColor: p.divider }]}>
              <Text style={{ fontFamily: fonts.body, fontSize: 12, color: p.muted }}>{attempt.statusText || attempt.instruction}</Text>
              {safeQrUrl ? (
                <View testID="mobile-feishu-qr-plate" style={[styles.qrPlate, { borderColor: p.divider }]}>
                  {QrView ? <QrView value={safeQrUrl} size={140} color="#2B2236" backgroundColor="#FFFFFF" /> : <Text style={{ fontFamily: fonts.mono, fontSize: 11, color: p.ink }}>飞书授权二维码已就绪</Text>}
                  <Text style={{ fontFamily: fonts.bodySemi, fontSize: 11, color: p.muted }}>手机飞书扫一扫确认</Text>
                </View>
              ) : null}
              <View style={styles.actionRow}>
                {safeQrUrl ? (
                  <PocketButton size="sm" grow icon="open-in-new" onPress={() => {
                    void Promise.resolve((onOpenExternalUrl ?? openUrlDefault)(safeQrUrl)).catch((err) => {
                      if (mountedRef.current) {
                        setNoticeText(null);
                        setErrorText(err instanceof Error && err.message.trim() ? err.message.trim() : "无法打开飞书授权页面，请手动扫码");
                      }
                    });
                  }}>前往飞书确认</PocketButton>
                ) : null}
                {demo ? <PocketButton size="sm" variant="soft" onPress={() => void pollOnce(attempt.id)}>模拟扫码完成</PocketButton> : null}
                <PocketButton size="sm" variant="ghost" onPress={() => { const id = attemptIdRef.current; attemptIdRef.current = null; setAttempt(null); if (id) void cancelMobileFeishuBotProvision(id, apiOptions); }}>取消</PocketButton>
              </View>
            </View>
          ) : null}
        </View>
      ) : (
        <View style={{ gap: space.sm }}>
          <View testID="mobile-feishu-drift-banner" style={[styles.subBox, { backgroundColor: drift?.hasDrift ? p.warnContainer : p.surface, borderColor: drift?.hasDrift ? p.warn : p.divider }]}>
            <View style={styles.pillRow}>
              {drift?.badges.map((b) => {
                const c = pillTone(b.tone);
                return <View key={b.state} style={[styles.pill, { backgroundColor: c.bg }]}><Text style={{ fontFamily: fonts.bodyBold, fontSize: 11.5, color: c.fg }}>{b.label}</Text></View>;
              })}
            </View>
            <View style={styles.actionRow}>
              <PocketButton size="sm" variant="soft" icon="refresh" loading={busy === "sync"} disabled={busy !== null}
                a11y="刷新飞书资料" onPress={() => void handleSync("probe")}>刷新飞书资料</PocketButton>
              {drift?.hasNameDrift && binding.feishuName?.trim() ? (
                <PocketButton size="sm" variant="ghost" icon="swap-horizontal" loading={busy === "sync"} disabled={busy !== null}
                  a11y="同步飞书资料" onPress={() => void handleSync("pull_to_assistant")}>用飞书名覆盖本地</PocketButton>
              ) : null}
              <PocketButton size="sm" variant="ghost" icon="open-in-new" disabled={busy !== null}
                a11y="飞书后台修改头像" onPress={() => void handleOpenConsole()}>飞书后台修改头像</PocketButton>
            </View>
          </View>

          {permSummary ? (
            <View testID="mobile-feishu-group-permission-summary" style={[styles.subBox, { backgroundColor: p.surface, borderColor: p.divider }]}>
              <View style={styles.switchRow}>
                <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12.5, color: p.ink, flex: 1 }}>{permSummary.title}</Text>
                <PocketButton size="sm" variant={binding.defaultScenario === "owner_dm" ? "soft" : "ghost"} disabled={busy !== null}
                  a11y={permSummary.toggleLabel}
                  onPress={() => void handlePatch({ defaultScenario: binding.defaultScenario === "owner_dm" ? "work_group_oncall" : "owner_dm" })}>
                  {permSummary.toggleLabel}
                </PocketButton>
              </View>
              <Text style={{ fontFamily: fonts.body, fontSize: 11.5, color: p.muted }}>{permSummary.detail}</Text>
            </View>
          ) : null}

          <Pressable testID="mobile-feishu-scenario-picker" accessibilityRole="button" accessibilityLabel="默认对话场景"
            disabled={busy !== null} onPress={() => setScenarioSheetOpen(true)}
            style={[styles.selectRow, { backgroundColor: p.surface, borderColor: p.divider }]}>
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text style={{ fontFamily: fonts.body, fontSize: 11.5, color: p.muted }}>默认对话场景</Text>
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13.5, color: p.ink }}>{formatFeishuScenarioLabel(binding.defaultScenario)}</Text>
            </View>
            <MaterialCommunityIcons name="chevron-right" size={19} color={p.muted} />
          </Pressable>

          <View style={styles.switchRow}>
            <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
              <Text style={{ fontFamily: fonts.bodySemi, fontSize: 13.5, color: p.ink }}>允许其他同事私聊（安全隔离回复）</Text>
              <Text style={{ fontFamily: fonts.body, fontSize: 11.5, color: p.muted }}>开启后非机主同事私聊机器人也能收到隔离模式回复，绝不触达私人记忆与本机权限</Text>
            </View>
            <PocketThemedSwitch testID="mobile-feishu-peer-dm-switch" label="允许其他同事私聊" value={Boolean(binding.allowPeerDm)}
              disabled={busy !== null} palette={p} onChange={(allowPeerDm) => void handlePatch({ allowPeerDm })} />
          </View>

          <View style={styles.switchRow}>
            <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
              <Text style={{ fontFamily: fonts.bodySemi, fontSize: 13.5, color: p.ink }}>自主判断是否回复</Text>
              <Text style={{ fontFamily: fonts.body, fontSize: 11.5, color: p.muted }}>群消息由模型结合上下文自主判断是否回复，不依赖死板关键词</Text>
            </View>
            <PocketThemedSwitch testID="mobile-feishu-pure-llm-switch" label="自主判断是否回复" value={binding.pureLlmReplyEnabled}
              disabled={busy !== null} palette={p} onChange={(pureLlmReplyEnabled) => void handlePatch({ pureLlmReplyEnabled })} />
          </View>

          <View style={styles.switchRow}>
            <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
              <Text style={{ fontFamily: fonts.bodySemi, fontSize: 13.5, color: p.ink }}>话题内多助理接力协作</Text>
              <Text style={{ fontFamily: fonts.body, fontSize: 11.5, color: p.muted }}>多助理在项目群话题内接力讨论，防止循环刷屏</Text>
            </View>
            <PocketThemedSwitch testID="mobile-feishu-b2b-switch" label="话题内多助理接力协作" value={binding.botToBotThreadEnabled}
              disabled={busy !== null} palette={p} onChange={(botToBotThreadEnabled) => void handlePatch({ botToBotThreadEnabled })} />
          </View>

          <View testID="mobile-feishu-chain-depth-stepper" style={[styles.selectRow, { backgroundColor: p.surface, borderColor: p.divider }]}>
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text style={{ fontFamily: fonts.bodySemi, fontSize: 13, color: p.ink }}>单话题最大接力轮数</Text>
              <Text style={{ fontFamily: fonts.body, fontSize: 11.5, color: p.muted }}>1 至 8 轮，默认 4 轮</Text>
            </View>
            <View style={styles.stepperCtrl}>
              <PocketButton size="sm" variant="ghost" a11y="减少最大接力轮数"
                disabled={busy !== null || !binding.botToBotThreadEnabled || chainDepth <= FEISHU_BOT_CHAIN_DEPTH_MIN}
                onPress={() => void handlePatch({ maxBotChainDepth: clampFeishuBotChainDepth(chainDepth - 1) })}>-</PocketButton>
              <Text testID="mobile-feishu-chain-depth-value" style={{ fontFamily: fonts.mono, fontSize: 13.5, color: p.ink, minWidth: 22, textAlign: "center" }}>{chainDepth}</Text>
              <PocketButton size="sm" variant="ghost" a11y="增加最大接力轮数"
                disabled={busy !== null || !binding.botToBotThreadEnabled || chainDepth >= FEISHU_BOT_CHAIN_DEPTH_MAX}
                onPress={() => void handlePatch({ maxBotChainDepth: clampFeishuBotChainDepth(chainDepth + 1) })}>+</PocketButton>
            </View>
          </View>

          <View testID="mobile-feishu-room-policies" style={[styles.subBox, { backgroundColor: p.surface, borderColor: p.divider }]}>
            <View style={styles.switchRow}>
              <Text style={{ fontFamily: fonts.bodySemi, fontSize: 13, color: p.ink }}>群聊策略生效</Text>
              <PocketButton size="sm" variant="ghost" icon="refresh" loading={busy === "groups"} disabled={busy !== null}
                a11y="加载已加群聊" onPress={() => void handleLoadGroups()}>{groupsLoaded ? "刷新群列表" : "加载已加群聊"}</PocketButton>
            </View>
            {visibleRooms.map((g) => {
              const pol = roomPolicies.find((item) => item.roomId === g.chatId);
              const roomBusy = busy === `room:${g.chatId}`;
              return (
                <View key={g.chatId} testID={`mobile-feishu-room-${g.chatId}`} style={{ gap: 6 }}>
                  <Text numberOfLines={2} style={{ fontFamily: fonts.body, fontSize: 12, color: p.muted }}>
                    {g.name} · {formatFeishuRoomStatusLabel(binding, pol)}
                  </Text>
                  <View style={styles.actionRow}>
                    <PocketButton size="sm" variant="soft" loading={roomBusy} disabled={busy !== null}
                      a11y={`开启本群:${g.name}`} onPress={() => void handleRoomAction(g.chatId, g.name, "enable")}>开启本群</PocketButton>
                    <PocketButton size="sm" variant="ghost" disabled={busy !== null}
                      a11y={`停用本群:${g.name}`} onPress={() => void handleRoomAction(g.chatId, g.name, "disable")}>停用本群</PocketButton>
                    {pol ? (
                      <PocketButton size="sm" variant="ghost" disabled={busy !== null}
                        a11y={`恢复默认:${g.name}`} onPress={() => void handleResetRoomPolicy(g.chatId, g.name)}>恢复默认</PocketButton>
                    ) : null}
                  </View>
                </View>
              );
            })}
            {groupsLoaded && groups.length === 0 ? (
              <Text style={{ fontFamily: fonts.body, fontSize: 11.5, color: p.muted }}>暂未查到已加入的飞书群，请先在飞书中把机器人拉入群聊再刷新。</Text>
            ) : null}
          </View>

          <PocketButton size="sm" variant="danger" icon="link-off" disabled={busy !== null} a11y="解除绑定" onPress={() => setRevokeOpen(true)}>解除绑定</PocketButton>
        </View>
      )}

      {noticeText ? <Text testID="mobile-feishu-notice" style={{ fontFamily: fonts.body, fontSize: 12, color: p.mint }}>{noticeText}</Text> : null}
      {errorText ? <Text testID="mobile-feishu-error" style={{ fontFamily: fonts.body, fontSize: 12, color: p.error }}>{errorText}</Text> : null}

      {PocketActionSheet ? <PocketActionSheet visible={scenarioSheetOpen} onDismiss={() => setScenarioSheetOpen(false)} title="选择飞书对话场景" actions={scenarioActions} /> : null}
      {PocketActionSheet ? <PocketActionSheet visible={initScenarioSheetOpen} onDismiss={() => setInitScenarioSheetOpen(false)} title="初始化群聊响应策略" actions={initScenarioActions} /> : null}
      {PocketActionSheet ? <PocketActionSheet visible={regionSheetOpen} onDismiss={() => setRegionSheetOpen(false)} title="选择飞书区域" actions={regionActions} /> : null}
      <PocketDialog visible={revokeOpen} onDismiss={() => setRevokeOpen(false)} title="解除飞书机器人绑定？"
        body="解除后该助理将停止接收飞书私聊与群聊消息，不会删除已有历史记录，之后可随时重新绑定。"
        actions={[
          { label: "取消", tone: "ghost", disabled: busy === "revoke", onPress: () => setRevokeOpen(false) },
          { label: "确认解除绑定", tone: "danger", loading: busy === "revoke", onPress: () => void handleRevoke() },
        ]} />
    </View>
  );
});

const styles = StyleSheet.create({
  card: { borderRadius: radius.md, borderWidth: StyleSheet.hairlineWidth, padding: space.md, gap: space.sm },
  headRow: { flexDirection: "row", alignItems: "flex-start", gap: space.sm },
  avatar: { width: 38, height: 38, borderRadius: radius.sm, borderWidth: StyleSheet.hairlineWidth, alignItems: "center", justifyContent: "center" },
  pillRow: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 },
  pill: { paddingHorizontal: 8, paddingVertical: 2, borderRadius: radius.pill },
  actionRow: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space.sm },
  subBox: { borderRadius: radius.sm, borderWidth: StyleSheet.hairlineWidth, padding: space.sm + 2, gap: space.sm },
  qrPlate: { alignSelf: "center", padding: 10, borderRadius: radius.sm, backgroundColor: "#FFFFFF", borderWidth: StyleSheet.hairlineWidth, alignItems: "center", gap: 4 },
  selectRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm, minHeight: 44, paddingHorizontal: space.md, paddingVertical: 8, borderRadius: radius.sm, borderWidth: StyleSheet.hairlineWidth },
  switchRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.md, minHeight: 44 },
  stepperCtrl: { flexDirection: "row", alignItems: "center", gap: 6 },
});
