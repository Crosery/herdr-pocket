/** Shared assistant defaults, distinct from the model of an individual session. */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, ScrollView, TextInput, View } from "react-native";
import { Text } from "react-native-paper";
import { Stack } from "expo-router";
import { mobileRouter as router } from "../../lib/routerReadiness";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import {
  ACP_INLINE_INITIAL_VISIBLE_MODELS, ACP_INLINE_SEARCH_THRESHOLD, ACP_PICKER_PAGE_INCREMENT,
  acpCatalogIssue, acpIssueLabel, clampAcpModelEffort,
  filterAndWindowAcpModels,
  formatAcpHarnessLabel,
  formatAcpProbeStatus,
  formatEffortLabel,
  formatUserModelDisplayName,
  mergeAcpHarnessModelChoices,
  normalizeAcpFallbacksOnPrimarySwitch,
  resolveAcpModelThinkingLevels,
  type ModelRef, type AssistantConfigChange, type AssistantConfigView,
} from "@herdr-pocket/protocol";
import { HarnessAvatar, PageBackground, SectionHeader } from "../../components/ui";
import { Row, RowDivider, Toggle } from "../../components/rows";
import { ConfigSnackbar, ConfirmDialog, LoadState, Note, WarningCard } from "../../components/configParts";
import { PocketButton, PocketSpinner, RowAction } from "../../components/pocket";
import { AddModelSheet } from "../../components/AddModelSheet";
import { MobileModelsHarnessGrid } from "../../components/MobileModelsHarnessGrid";
import { CONFIG_SCROLL_FRAME_STYLE, MobileConfigKeyboardFrame, useConfigScrollBottomPad } from "../../components/MobileConfigKeyboardFrame";
import {
  changeConfig,
  loadConfig,
  testModel,
  useAssistantConfig,
  useConfigWatch,
} from "../../lib/assistantConfig";
import { useMobileAcpCatalog } from "../../lib/useMobileAcpCatalog";
import { mergeMobileAcpHarnesses } from "../../lib/mobileAssistantOnboarding";
import { relTime } from "../../lib/format";
import { usePalette } from "../../theme/theme";
import { fonts, radius, space, statusColors } from "../../theme/tokens";

import { DirectModelOrder, distinguishProviders, EffortChoices } from "../../components/assistantModels/DirectModelOrder";

type Feedback = {
  text: string;
  error?: boolean;
  undo?: { models: ModelRef[]; rev: number };
};

export default function ModelsScreen() {
  useConfigWatch("config");
  const config = useAssistantConfig(s => s.config);
  const error = useAssistantConfig(s => s.configError);
  const scope = useAssistantConfig(s => s.scopeEpoch);
  return (
    <PageBackground style={CONFIG_SCROLL_FRAME_STYLE}>
      <Stack.Screen options={{ title: "助理模型" }} />
      {config ? <ModelSettings key={scope} config={config} /> : <LoadState error={error} onRetry={loadConfig} />}
    </PageBackground>
  );
}

function ModelSettings({ config }: { config: AssistantConfigView }) {
  const p = usePalette();
  const scrollBottomPad = useConfigScrollBottomPad();
  const [busy, setBusy] = useState(false);
  const writing = useRef(false);
  const [toast, setToast] = useState<Feedback | null>(null);
  const [adding, setAdding] = useState(false);
  const [askReset, setAskReset] = useState(false);
  const displayConfig = useMemo(() => ({ ...config, providers: distinguishProviders(config.providers) }), [config]);
  const acp = config.executionMode === "acp";
  const auto = config.autoFailover ?? (config.acp?.fallbackToModel !== false);
  const activeAcpHarness = config.acp?.harness || "claude";
  const activeAcpDeviceId = config.acp?.deviceId;
  const activeAcpModel = config.acp?.model || "";
  const activeAcpEffort = config.acp?.effort || "";
  const [acpModelSearch, setAcpModelSearch] = useState("");
  const [acpModelVisibleLimit, setAcpModelVisibleLimit] = useState<number>(ACP_INLINE_INITIAL_VISIBLE_MODELS);
  const [showAllHarnesses, setShowAllHarnesses] = useState(false);
  const onScanToast = useCallback((text: string) => setToast({ text }), []);
  const { acpIssue, canSelectAcp, acpHarnesses, acpLiveModels, scanningAcp, loadingAcpModels, scanAcpHarnesses } = useMobileAcpCatalog({
    enabled: acp,
    activeDeviceId: activeAcpDeviceId,
    activeHarness: activeAcpHarness,
    onScanToast,
  });
  useEffect(() => { setAcpModelSearch(""); setAcpModelVisibleLimit(ACP_INLINE_INITIAL_VISIBLE_MODELS); }, [activeAcpHarness, activeAcpDeviceId]);

  const mergedAcpHarnesses = useMemo(() => mergeMobileAcpHarnesses(acpHarnesses), [acpHarnesses]);
  const readyAcpHarnesses = useMemo(() => mergedAcpHarnesses.filter((h) => h.available), [mergedAcpHarnesses]);
  const visibleAcpHarnesses = useMemo(() => {
    if (showAllHarnesses) return mergedAcpHarnesses;
    if (readyAcpHarnesses.length > 0) {
      return mergedAcpHarnesses.filter((h) => h.available || h.id === activeAcpHarness);
    }
    return mergedAcpHarnesses.filter((h) => h.featured || h.id === activeAcpHarness);
  }, [activeAcpHarness, mergedAcpHarnesses, readyAcpHarnesses.length, showAllHarnesses]);
  const hiddenAcpCount = Math.max(0, mergedAcpHarnesses.length - visibleAcpHarnesses.length);
  const acpModelChoices = useMemo(
    () => acpIssue ? [] : mergeAcpHarnessModelChoices(activeAcpHarness, acpLiveModels, activeAcpModel),
    [acpIssue, activeAcpHarness, activeAcpModel, acpLiveModels],
  );
  const windowedAcpModels = useMemo(
    () =>
      filterAndWindowAcpModels(acpModelChoices, {
        query: acpModelSearch,
        limit: acpModelVisibleLimit,
        selectedId: activeAcpModel,
      }),
    [acpModelChoices, acpModelSearch, acpModelVisibleLimit, activeAcpModel],
  );
  const activeAcpHarnessInfo = useMemo(
    () => mergedAcpHarnesses.find((h) => h.id === activeAcpHarness),
    [activeAcpHarness, mergedAcpHarnesses],
  );
  const acpEffortLevels = useMemo(
    () => acpIssue ? [] :
      resolveAcpModelThinkingLevels({
        harnessId: activeAcpHarness,
        modelId: activeAcpModel,
        models: acpModelChoices,
        supportsEffort: activeAcpHarnessInfo?.supportsEffort,
      }),
    [acpIssue, acpModelChoices, activeAcpHarness, activeAcpHarnessInfo?.supportsEffort, activeAcpModel],
  );

  async function save(change: Omit<AssistantConfigChange, "rev">, message: string, undo?: ModelRef[]) {
    if (writing.current) return;
    writing.current = true;
    setBusy(true);
    setToast(null);
    try {
      const saved = await changeConfig(change);
      setToast({ text: message, undo: undo ? { models: undo, rev: saved.rev } : undefined });
    } catch (error) {
      setToast({ text: error instanceof Error ? error.message : "保存失败，请重试", error: true });
    } finally {
      writing.current = false;
      setBusy(false);
    }
  }

  function switchHarness(id: string) {
    const item = visibleAcpHarnesses.find(h => h.id === id);
    if (!item || id === activeAcpHarness || !canSelectAcp(id)) return;
    const fallbacks = normalizeAcpFallbacksOnPrimarySwitch({
      previousHarness: config.acp?.harness,
      previousModel: config.acp?.model,
      nextHarness: item.id,
      nextModel: "",
      existingFallbacks: config.acp?.fallbacks,
      harnesses: acpHarnesses,
      autoFailover: auto,
    });
    void save({
      executionMode: "acp",
      autoFailover: auto,
      acp: {
        ...config.acp,
        harness: item.id,
        model: "",
        effort: "",
        fallbacks,
        fallbackToModel: auto,
      },
    }, `已切换至 ${item.label}`);
  }

  function chooseAcpModel(model: string, label: string) {
    if (model === activeAcpModel || !canSelectAcp()) return;
    const levels = resolveAcpModelThinkingLevels({
      harnessId: activeAcpHarness, modelId: model, models: acpModelChoices,
      supportsEffort: activeAcpHarnessInfo?.supportsEffort,
    });
    const effort = clampAcpModelEffort(levels, activeAcpEffort, model || undefined) ?? "";
    void save({
      executionMode: "acp",
      acp: { ...config.acp, harness: activeAcpHarness, model, effort },
    }, `已选择 ${label}`);
  }

  function modelOption(id: string, label: string, detail?: string) {
    const selected = id === activeAcpModel;
    return (
      <Pressable key={id} accessibilityRole="radio" accessibilityState={{ checked: selected, disabled: busy }}
        accessibilityLabel={[label, detail, id !== label ? id : ""].filter(Boolean).join("，")}
        disabled={busy} onPress={() => chooseAcpModel(id, label)}
        style={({ pressed }) => ({
          flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 44,
          paddingHorizontal: space.sm, paddingVertical: space.xs, borderRadius: radius.sm,
          backgroundColor: selected ? p.accentContainer : pressed ? p.surface3 : "transparent",
        })}>
        <MaterialCommunityIcons name={selected ? "radiobox-marked" : "radiobox-blank"} size={18}
          color={selected ? p.accentText : p.muted} />
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={{ color: selected ? p.accentText : p.ink, fontFamily: selected ? fonts.bodyBold : fonts.body, fontSize: 14 }}>
            {label}
          </Text>
          {detail ? <Text style={{ color: p.muted, fontSize: 12 }}>{detail}</Text> : null}
        </View>
      </Pressable>
    );
  }

  function toggleFailover(enabled: boolean) {
    const fallbacks = enabled ? normalizeAcpFallbacksOnPrimarySwitch({
      nextHarness: activeAcpHarness, nextModel: activeAcpModel,
      existingFallbacks: config.acp?.fallbacks, harnesses: acpHarnesses, autoFailover: true,
    }) : [];
    void save({
      autoFailover: enabled,
      ...(config.acp ? { acp: { ...config.acp, fallbackToModel: enabled, fallbacks } } : {}),
    }, enabled ? "已开启自动回退" : "已关闭自动回退");
  }

  const fallbackHint = !auto ? "已关闭，不会自动切换。"
    : acp
      ? config.acp?.fallbackToModel !== false && config.models.length
        ? "优先尝试其他可用的电脑助手，再按直连顺序回退。"
        : "不可用时尝试其他可用的电脑助手。"
      : config.models.length > 1 ? "主模型出错或超时，按备用顺位依次尝试。"
        : "添加备用模型后，主模型出错或超时会自动切换。";
  const failoverControl = (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.lg, paddingVertical: space.md }}>
      <View style={{ flex: 1, minWidth: 0, gap: space.xs }}>
        <Text style={{ color: p.ink, fontFamily: fonts.bodyBold, fontSize: 15 }}>自动回退</Text>
        <Text style={{ color: p.muted, fontSize: 13 }}>{fallbackHint}</Text>
      </View>
      <Toggle label="自动回退" disabled={busy} value={auto} onChange={toggleFailover} />
    </View>
  );
  const backgroundOn = config.subAssistant?.enabled !== false;
  const backgroundModel = config.subAssistant?.model?.model || (acp ? `跟随${formatAcpHarnessLabel(activeAcpHarness)}` : "跟随主模型");
  function toggleBackground(enabled: boolean) {
    void save({ subAssistant: {
      enabled, autoMemory: enabled, autoCalendar: enabled, autoWake: enabled,
    } }, enabled ? "已开启后台自动整理" : "已暂停后台自动整理");
  }

  const undo = toast?.undo;
  return (
    <>
      <MobileConfigKeyboardFrame>
        {/* In flow, below the header: never cover a row or the keyboard. Leave at
            least half the frame for settings; large text can scroll separately. */}
        {toast ? (
          <ScrollView
            testID="assistant-model-feedback"
            style={{ flexGrow: 0, maxHeight: "50%", backgroundColor: p.surface, borderBottomWidth: 1, borderBottomColor: p.divider }}
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={{ flexDirection: "row", alignItems: "center", gap: space.sm,
              paddingVertical: space.sm, paddingHorizontal: space.lg }}
          >
            <Text accessibilityRole="alert" accessibilityLiveRegion="polite"
              style={{ flex: 1, minWidth: 0, color: toast.error ? p.error : p.ink, fontSize: 14 }}>
              {toast.text}
            </Text>
            {undo && undo.rev === config.rev && !busy ? (
              <PocketButton variant="text" size="sm" onPress={() => void save({ models: undo.models }, "已撤销")}>
                撤销
              </PocketButton>
            ) : null}
            <RowAction icon="close" a11y="关闭保存提示" onPress={() => setToast(null)} />
          </ScrollView>
        ) : null}
        <ScrollView
          style={CONFIG_SCROLL_FRAME_STYLE}
          contentInsetAdjustmentBehavior="automatic"
          keyboardDismissMode="on-drag"
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{ paddingHorizontal: space.lg, paddingTop: space.sm, paddingBottom: scrollBottomPad }}
        >
          <WarningCard lines={config.warnings} />
          <View style={{ gap: space.sm }}>
            <View style={{ flexDirection: "row", gap: space.sm }}>
              <PocketButton grow variant={acp ? "ghost" : "soft"} icon={acp ? undefined : "check"}
                disabled={busy} a11y={acp ? "切换为模型直连" : "模型直连，已选"}
                onPress={() => acp && void save({ executionMode: "model" }, "已切换为模型直连")}>
                模型直连
              </PocketButton>
              <PocketButton grow variant={acp ? "soft" : "ghost"} icon={acp ? "check" : undefined}
                disabled={busy} a11y={acp ? "电脑助手，已选" : "切换为电脑助手"}
                onPress={() => !acp && void save({
                  executionMode: "acp",
                  acp: { harness: config.acp?.harness || "omp", fallbackToModel: auto },
                }, "已切换为电脑助手")}>
                电脑助手
              </PocketButton>
            </View>
            <Text accessibilityLiveRegion="polite" style={{ color: p.muted, fontSize: 13 }}>
              {busy ? "正在保存…" : "更改助理默认设置，所有设备同步。单个会话请在会话内切换。"}
            </Text>
          </View>
          {acp ? (
            <View style={{ gap: space.sm }}>
              <View style={{ flexDirection: "row", alignItems: "center", paddingTop: space.md }}>
                <View style={{ flex: 1, minWidth: 0, gap: space.xs }}>
                  <Text style={{ color: p.accentText, fontFamily: fonts.bodyBold, fontSize: 13 }}>
                    主模型 · {formatAcpHarnessLabel(activeAcpHarness)}
                  </Text>
                  {acpIssue ? <Text style={{ color: p.error, fontSize: 14 }}>{acpIssueLabel(acpIssue)}</Text> : (
                    <Text style={{ color: p.ink, fontFamily: fonts.bodyBold, fontSize: 18 }}>
                      {activeAcpModel ? formatUserModelDisplayName(activeAcpModel, { harnessId: activeAcpHarness }) : "跟随电脑设置"}
                    </Text>
                  )}
                </View>
                <PocketButton variant="text" size="sm" disabled={scanningAcp || busy} loading={scanningAcp}
                  onPress={() => void scanAcpHarnesses(true)}>{scanningAcp ? "检测中" : "重新检测"}</PocketButton>
              </View>
              {failoverControl}
              {auto && config.acp?.fallbacks?.map((fallback, index) => (
                <Text key={index} style={{ fontSize: 13, color: p.muted }}>
                  备用 {index + 1} · {formatAcpHarnessLabel(fallback.harness || activeAcpHarness)}
                  {fallback.model ? ` · ${formatUserModelDisplayName(fallback.model, { harnessId: fallback.harness || activeAcpHarness })}` : ""}
                </Text>
              ))}
              <MobileModelsHarnessGrid
                items={visibleAcpHarnesses.map(item => {
                  const status = formatAcpProbeStatus(item);
                  return {
                    id: item.id, label: item.label, shortLabel: item.shortLabel, available: item.available,
                    probed: item.probed, disabled: Boolean(acpCatalogIssue(item)),
                    statusLabel: status.label, isMissing: status.isMissing,
                  };
                })}
                activeId={activeAcpHarness} busy={busy} hiddenCount={hiddenAcpCount} palette={p}
                dotColor={statusColors("done", p).fg} fonts={fonts} pillRadius={radius.sm}
                renderAvatar={id => <HarnessAvatar harness={id} isShell={false} size={16} />}
                onShowAll={() => setShowAllHarnesses(true)} onSelect={switchHarness}
              />
              {showAllHarnesses && mergedAcpHarnesses.length > readyAcpHarnesses.length ? (
                <PocketButton variant="text" size="sm" onPress={() => setShowAllHarnesses(false)}>收起列表</PocketButton>
              ) : null}
              {!acpIssue ? (
                <>
                  <EffortChoices levels={acpEffortLevels} selected={activeAcpEffort} disabled={busy}
                    onChange={effort => {
                      if (!canSelectAcp()) return;
                      void save({ executionMode: "acp", acp: { ...config.acp, harness: activeAcpHarness, effort } },
                        `思考深度已设为${effort ? formatEffortLabel(effort, true) : "默认"}`);
                    }} />
                  <SectionHeader compact title="切换电脑助手的模型" right={loadingAcpModels ? <PocketSpinner size={14} /> : undefined} />
                  {acpModelChoices.length > ACP_INLINE_SEARCH_THRESHOLD || acpModelSearch ? (
                    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                      <TextInput
                        value={acpModelSearch} onChangeText={setAcpModelSearch} accessibilityLabel="搜索模型"
                        placeholder={`搜索 ${acpModelChoices.length} 个模型`} placeholderTextColor={p.muted}
                        autoCapitalize="none" autoCorrect={false}
                        style={{ flex: 1, minWidth: 0, minHeight: 44, fontFamily: fonts.body, fontSize: 14,
                          color: p.ink, backgroundColor: p.surface2, borderRadius: radius.sm, paddingHorizontal: space.md }}
                      />
                      {acpModelSearch ? <PocketButton size="sm" variant="text" onPress={() => setAcpModelSearch("")}>清除</PocketButton> : null}
                    </View>
                  ) : null}
                  <View accessibilityRole="radiogroup">
                    {modelOption("", "默认模型")}
                    {windowedAcpModels.items.map(m => modelOption(m.id, m.label || formatUserModelDisplayName(m.id, { harnessId: activeAcpHarness }), m.detail))}
                    {acpModelSearch.trim() && !windowedAcpModels.items.length ? (
                      <Text style={{ color: p.muted, fontSize: 13 }}>没有匹配的模型，请更换关键词。</Text>
                    ) : null}
                    {windowedAcpModels.truncated ? (
                      <PocketButton size="sm" variant="text" onPress={() => setAcpModelVisibleLimit(n => n + ACP_PICKER_PAGE_INCREMENT)}>
                        展开更多（剩余 {windowedAcpModels.remainingCount}）
                      </PocketButton>
                    ) : null}
                  </View>
                </>
              ) : null}
            </View>
          ) : null}

          <DirectModelOrder
            config={displayConfig}
            busy={busy}
            failoverControl={acp ? undefined : failoverControl}
            onSave={(models, message) => void save({ models }, message, config.models)}
            onAdd={() => setAdding(true)}
            onProvider={id => id ? router.push({ pathname: "/assistant-config/provider", params: { id } }) : router.push("/assistant-config/provider")}
          />
          <SectionHeader title="驱动模式与后台自动整理" />
          <Row icon="auto-fix" title="后台自动整理记忆与日历复盘"
            sub={backgroundOn ? backgroundModel : "已暂停：点此重新开启后台自动整理"}
            dim={busy} onPress={busy ? undefined : () => toggleBackground(!backgroundOn)}
            right={<Text style={{ color: backgroundOn ? p.accentText : p.muted, fontSize: 13 }}>{backgroundOn ? "已开启" : "已暂停"}</Text>} />
          <RowDivider />
          <Row icon="backup-restore" tone="error" title="恢复服务器设置"
            sub={config.edited ? "将清除应用内的改动和密钥" : "正在使用服务器设置"}
            dim={!config.edited || busy} onPress={config.edited && !busy ? () => setAskReset(true) : undefined} />
          {config.updatedAt ? (
            <Note>{relTime(config.updatedAt)}{config.updatedBy ? `由「${config.updatedBy}」` : ""}更新</Note>
          ) : null}
        </ScrollView>
      </MobileConfigKeyboardFrame>
      {adding ? (
        <AddModelSheet visible config={displayConfig} onDismiss={() => setAdding(false)}
          onAdded={(model, asMain) => {
            setAdding(false);
            setToast({ text: asMain ? "直连首选已更新，正在测速" : "已添加模型，正在测速" });
            void testModel(model);
          }} />
      ) : null}
      <ConfirmDialog
        visible={askReset}
        title="恢复成服务器上的设置？"
        body="应用内修改的模型、服务商和语音将恢复为服务器设置，应用内设置的密钥将被删除。所有设备都会同步。"
        action="恢复" danger onDismiss={() => setAskReset(false)}
        onConfirm={async () => {
          setAskReset(false);
          await save({ reset: true }, "已恢复服务器设置");
        }}
      />
      {!toast ? <ConfigSnackbar message={null} onDismiss={() => setToast(null)} /> : null}
    </>
  );
}
