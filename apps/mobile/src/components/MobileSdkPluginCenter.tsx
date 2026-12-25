import { useMemo, useState, type ReactNode } from "react";
import { Pressable, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import {
  ASSISTANT_PLUGIN_CATEGORY_GROUPS,
  OFFICIAL_ASSISTANT_PLUGIN_CATALOG,
  PLUGIN_AUDIENCE_META,
  getOfficialAssistantPluginMeta,
  resolveAssistantPluginReadiness,
  type AssistantPluginConfigPatch,
  type AssistantPluginConfigView,
  type AssistantPluginHealth,
  type AssistantPluginId,
  type OfficialAssistantPluginCatalogEntry,
} from "@herdr-pocket/protocol";
import { MOBILE_COVER_DEFAULT_HEIGHT, MOBILE_COVER_DETAIL_HEIGHT, MobilePluginCoverArt, type MobileCoverBadgeTone } from "./MobilePluginCoverArt";
import { MobilePluginDynamicModelField } from "./MobilePluginDynamicModelField";

const MOBILE_SDK_ICON_MAP: Record<string, string> = {
  image: "image-outline",
  film: "movie-open-outline",
  smile: "sticker-emoji",
  "volume-2": "volume-high",
  "git-fork": "sitemap-outline",
  "file-text": "file-document-outline",
  languages: "translate",
  rss: "rss",
  "calendar-clock": "calendar-clock-outline",
  terminal: "console",
  database: "database-search-outline",
  globe: "web",
  "folder-search": "source-branch",
  "book-open": "book-open-page-variant-outline",
  webhook: "webhook",
  blocks: "puzzle-outline",
};

export interface MobileSdkPluginPalette {
  dark?: boolean;
  ink: string;
  muted: string;
  faint?: string;
  primary: string;
  onPrimary: string;
  divider: string;
  surface: string;
  surface2: string;
  accentText: string;
  accentContainer?: string;
  warn?: string;
}

export interface MobileSdkPluginCenterUi {
  renderInput?: (props: {
    value: string;
    onChangeText: (v: string) => void;
    placeholder?: string;
    secureTextEntry?: boolean;
  }) => ReactNode;
  renderToggle?: (props: {
    value: boolean;
    disabled?: boolean;
    label: string;
    onChange: (v: boolean) => void;
  }) => ReactNode;
}

export interface MobileSdkPluginCenterProps {
  palette: MobileSdkPluginPalette;
  plugins: Partial<Record<AssistantPluginId, boolean>>;
  pluginConfigs?: Record<string, AssistantPluginConfigView>;
  savingId?: string | null;
  queryWords?: readonly string[];
  audienceFilter?: "all" | "assistant" | "shared";
  enabledOnly?: boolean;
  /** Visual layout: "catalog" preserves 4-category grouped rows (default); "gallery" renders flat dotted-cover visual cards. */
  layout?: "catalog" | "gallery";
  testID?: string;
  /** Optional external detail-page navigation callback (used by Mobile plugins.tsx for full-screen detail subpage). */
  onOpenPlugin?: (id: AssistantPluginId) => void;
  onTogglePlugin: (id: AssistantPluginId, next: boolean) => Promise<void> | void;
  onSavePluginConfig?: (
    pluginId: string,
    patch: AssistantPluginConfigPatch,
  ) => Promise<{ config: AssistantPluginConfigView; health: AssistantPluginHealth }>;
  onTestPluginConfig?: (
    pluginId: string,
    draft?: { values?: Record<string, string | number | boolean>; secrets?: Record<string, string> },
  ) => Promise<AssistantPluginHealth>;
  onToast?: (msg: string) => void;
  ui?: MobileSdkPluginCenterUi;
}

interface MobilePluginDraft {
  values: Record<string, string | number | boolean>;
  secrets: Record<string, string>;
}

function makeInitialDraft(
  entry: OfficialAssistantPluginCatalogEntry,
  saved: AssistantPluginConfigView | undefined,
): MobilePluginDraft {
  const values: Record<string, string | number | boolean> = {};
  for (const field of entry.configFields ?? []) {
    if (field.type === "secret") continue;
    const v = saved?.values?.[field.key];
    if (v !== undefined) values[field.key] = v;
    else if (field.defaultValue !== undefined) values[field.key] = field.defaultValue;
    else if (field.type === "boolean") values[field.key] = false;
    else values[field.key] = "";
  }
  return { values, secrets: {} };
}

function statusInkColor(tone: string, p: MobileSdkPluginPalette): string {
  const isDark = p.dark ?? /^#[0123]/i.test(p.surface.trim());
  if (tone === "mint") return p.accentText;
  if (tone === "sky") return isDark ? "#38BDF8" : "#0369A1";
  if (tone === "warn") return isDark ? "#FACC15" : "#A16207";
  if (tone === "blush") return isDark ? "#FB7185" : "#B91C1C";
  return p.faint ?? p.muted;
}

function galleryCategoryChip(entry: OfficialAssistantPluginCatalogEntry): { label: string; icon: string } {
  if (entry.audience === "shared") return { label: "通用能力", icon: "layers-outline" };
  if (entry.group === "creative-media") return { label: "创意媒体", icon: "palette-outline" };
  if (entry.id === "webhooks") return { label: "消息通知", icon: "bell-outline" };
  return { label: "效率工具", icon: "lightning-bolt-outline" };
}

type PluginReadiness = ReturnType<typeof resolveAssistantPluginReadiness>;

function galleryMetaLine(
  entry: OfficialAssistantPluginCatalogEntry,
  _enabled: boolean,
  _readiness: PluginReadiness,
  _plugins: Partial<Record<AssistantPluginId, boolean>>,
): string {
  const firstDepId = entry.requires?.[0];
  const depMeta = firstDepId ? getOfficialAssistantPluginMeta(firstDepId) : undefined;
  if (depMeta) return `官方 · 联动 ${depMeta.nameZh}`;
  return "官方";
}

function galleryActionLabel(
  enabled: boolean,
  readiness: PluginReadiness,
): string {
  if (!enabled) return "查看与启用";
  if (readiness.state === "needs_config") return "参数设置";
  return "管理";
}

function resolveSdkCoverBadge(
  enabled: boolean,
  readiness: PluginReadiness,
): { label?: string; active: boolean; tone: MobileCoverBadgeTone } {
  if (!enabled) return { label: undefined, active: false, tone: "muted" };
  if (readiness.state === "needs_config") return { label: "待设置", active: false, tone: "warn" };
  return { label: "已启用", active: true, tone: "active" };
}

function iconTintColors(audience: string, p: MobileSdkPluginPalette): { bg: string; fg: string } {
  const isDark = p.dark ?? /^#[0123]/i.test(p.surface.trim());
  if (audience === "shared") {
    return isDark
      ? { bg: "rgba(99,102,241,0.20)", fg: "#A5B4FC" }
      : { bg: "rgba(79,70,229,0.11)", fg: "#4338CA" };
  }
  return isDark
    ? { bg: "rgba(244,63,94,0.18)", fg: "#FDA4AF" }
    : { bg: "rgba(225,29,72,0.10)", fg: "#BE185D" };
}

function groupLabelFor(groupId: string): string {
  return ASSISTANT_PLUGIN_CATEGORY_GROUPS.find((g) => g.id === groupId)?.labelZh ?? "官方插件";
}

export interface MobileSdkPluginDetailPageProps {
  palette: MobileSdkPluginPalette;
  entry: OfficialAssistantPluginCatalogEntry;
  plugins: Partial<Record<AssistantPluginId, boolean>>;
  pluginConfigs?: Record<string, AssistantPluginConfigView>;
  savingId?: string | null;
  onBack: () => void;
  onNavigatePlugin?: (id: AssistantPluginId) => void;
  onTogglePlugin: (id: AssistantPluginId, next: boolean) => Promise<void> | void;
  onSavePluginConfig?: (
    pluginId: string,
    patch: AssistantPluginConfigPatch,
  ) => Promise<{ config: AssistantPluginConfigView; health: AssistantPluginHealth }>;
  onTestPluginConfig?: (
    pluginId: string,
    draft?: { values?: Record<string, string | number | boolean>; secrets?: Record<string, string> },
  ) => Promise<AssistantPluginHealth>;
  onToast?: (msg: string) => void;
  ui?: MobileSdkPluginCenterUi;
}

/** Dedicated full-screen plugin detail & parameter settings page for Mobile (0 accordion clutter). */
export function MobileSdkPluginDetailPage({
  palette: p,
  entry,
  plugins,
  pluginConfigs,
  savingId,
  onBack,
  onNavigatePlugin,
  onTogglePlugin,
  onSavePluginConfig,
  onTestPluginConfig,
  onToast,
  ui,
}: MobileSdkPluginDetailPageProps) {
  const [drafts, setDrafts] = useState<Record<string, MobilePluginDraft>>({});
  const [savingCfgId, setSavingCfgId] = useState<string | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [healthById, setHealthById] = useState<Record<string, AssistantPluginHealth>>({});

  const enabled = plugins[entry.id] === true;
  const savedCfg = pluginConfigs?.[entry.id];
  const mergedCfg: AssistantPluginConfigView | undefined = savedCfg
    ? { ...savedCfg, ...(healthById[entry.id] ? { health: healthById[entry.id] } : {}) }
    : healthById[entry.id]
      ? { values: {}, secrets: {}, health: healthById[entry.id] }
      : undefined;
  const readiness = resolveAssistantPluginReadiness(entry, enabled, mergedCfg, plugins);
  const detailCoverBadge = resolveSdkCoverBadge(enabled, readiness);
  const iconColors = iconTintColors(entry.audience, p);
  const iconName = (MOBILE_SDK_ICON_MAP[entry.icon] ?? "puzzle-outline") as never;
  const hasFields = Boolean(entry.configFields && entry.configFields.length > 0);
  const draft = drafts[entry.id] ?? makeInitialDraft(entry, savedCfg);
  const healthMsg = healthById[entry.id]?.message;
  const audienceShort = entry.audience === "shared" ? "通用 · 助理与智能体" : "小羊专属";

  const setFieldVal = (key: string, val: string | number | boolean) => {
    setDrafts((prev) => {
      const cur = prev[entry.id] ?? makeInitialDraft(entry, savedCfg);
      return { ...prev, [entry.id]: { ...cur, values: { ...cur.values, [key]: val } } };
    });
  };

  const setSecretVal = (key: string, val: string) => {
    setDrafts((prev) => {
      const cur = prev[entry.id] ?? makeInitialDraft(entry, savedCfg);
      return { ...prev, [entry.id]: { ...cur, secrets: { ...cur.secrets, [key]: val } } };
    });
  };

  const handleSave = async () => {
    if (!onSavePluginConfig) return;
    const values: Record<string, string | number | boolean | null> = {};
    const secrets: Record<string, string | null> = {};
    for (const f of entry.configFields ?? []) {
      if (f.type === "secret") {
        const raw = (draft.secrets[f.key] ?? "").trim();
        if (raw) secrets[f.key] = raw;
      } else {
        const raw = draft.values[f.key];
        if (f.type === "number") {
          const num = Number(raw);
          values[f.key] = Number.isFinite(num) ? num : null;
        } else if (f.type === "boolean") {
          values[f.key] = raw === true;
        } else {
          values[f.key] = String(raw ?? "").trim() || null;
        }
      }
    }
    setSavingCfgId(entry.id);
    try {
      const res = await onSavePluginConfig(entry.id, {
        values,
        ...(Object.keys(secrets).length > 0 ? { secrets } : {}),
      });
      setHealthById((prev) => ({ ...prev, [entry.id]: res.health }));
      setDrafts((prev) => ({ ...prev, [entry.id]: makeInitialDraft(entry, res.config) }));
      onToast?.(`已保存「${entry.nameZh}」参数`);
    } catch (e) {
      onToast?.((e as Error).message || "保存参数失败");
    } finally {
      setSavingCfgId(null);
    }
  };

  const handleClearSecret = async (fieldKey: string) => {
    if (!onSavePluginConfig) return;
    setSavingCfgId(entry.id);
    try {
      const res = await onSavePluginConfig(entry.id, {
        secrets: { [fieldKey]: null },
      });
      setHealthById((prev) => ({ ...prev, [entry.id]: res.health }));
      setDrafts((prev) => ({ ...prev, [entry.id]: makeInitialDraft(entry, res.config) }));
      onToast?.(`已清除「${entry.nameZh}」密钥`);
    } catch (e) {
      onToast?.((e as Error).message || "清除密钥失败");
    } finally {
      setSavingCfgId(null);
    }
  };

  const handleTest = async () => {
    if (!onTestPluginConfig) return;
    const values: Record<string, string | number | boolean> = {};
    const secrets: Record<string, string> = {};
    for (const f of entry.configFields ?? []) {
      if (f.type === "secret") {
        const raw = (draft.secrets[f.key] ?? "").trim();
        if (raw) secrets[f.key] = raw;
      } else if (draft.values[f.key] !== undefined && draft.values[f.key] !== "") {
        values[f.key] = draft.values[f.key]!;
      }
    }
    setTestingId(entry.id);
    try {
      const res = await onTestPluginConfig(entry.id, { values, secrets });
      setHealthById((prev) => ({ ...prev, [entry.id]: res }));
      onToast?.(`${entry.nameZh}：${res.message}`);
    } catch (e) {
      const msg = (e as Error).message || "测试连接失败";
      setHealthById((prev) => ({ ...prev, [entry.id]: { ok: false, state: "error", message: msg } }));
      onToast?.(msg);
    } finally {
      setTestingId(null);
    }
  };

  return (
    <View testID="mobile-sdk-plugin-detail-page" accessibilityLabel={`插件详情 ${entry.id}`} style={{ gap: 16 }}>
      {/* Reversible top navigation bar */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
          paddingBottom: 10,
          borderBottomWidth: 1,
          borderBottomColor: p.divider,
        }}
      >
        <Pressable
          testID="mobile-sdk-plugin-detail-back"
          accessibilityRole="button"
          accessibilityLabel="返回插件列表"
          onPress={onBack}
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 5,
            paddingVertical: 4,
            paddingRight: 8,
          }}
        >
          <MaterialCommunityIcons name="arrow-left" size={18} color={p.ink} />
          <Text style={{ fontSize: 14, fontWeight: "600", color: p.ink }}>返回</Text>
        </Pressable>
        <Text numberOfLines={1} style={{ fontSize: 13.5, fontWeight: "700", color: p.ink, flex: 1, textAlign: "center" }}>
          {entry.nameZh}
        </Text>
        <Text style={{ fontSize: 11.5, color: p.faint ?? p.muted }}>{groupLabelFor(entry.group)}</Text>
      </View>

      {/* Identity & Master Toggle with Hero Visual Cover Banner */}
      <View
        style={{
          borderRadius: 14,
          backgroundColor: p.surface,
          borderWidth: 1,
          borderColor: p.divider,
          overflow: "hidden",
        }}
      >
        <MobilePluginCoverArt
          pluginId={entry.id}
          kind="sdk"
          palette={p}
          height={MOBILE_COVER_DETAIL_HEIGHT}
          badgeLabel={detailCoverBadge.label}
          badgeActive={detailCoverBadge.active}
          badgeTone={detailCoverBadge.tone}
          testID={`mobile-sdk-detail-cover-${entry.id}`}
        />
        <View style={{ padding: 16, gap: 12 }}>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 12, flex: 1, minWidth: 0 }}>
              <View
                style={{
                  width: 46,
                  height: 46,
                  borderRadius: 12,
                  backgroundColor: iconColors.bg,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <MaterialCommunityIcons name={iconName} size={23} color={iconColors.fg} />
              </View>
              <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                  <Text numberOfLines={1} style={{ fontSize: 16.5, fontWeight: "700", color: p.ink, flexShrink: 1 }}>
                    {entry.nameZh}
                  </Text>
                  <MaterialCommunityIcons name="check-decagram-outline" size={15} color={p.faint ?? p.muted} />
                </View>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 5, flexWrap: "wrap" }}>
                  <Text style={{ fontSize: 12, color: p.muted }}>{audienceShort}</Text>
                  <Text style={{ fontSize: 12, color: p.faint ?? p.muted }}>·</Text>
                  <Text style={{ fontSize: 12, color: p.muted }}>{`v${entry.version}`}</Text>
                  <Text style={{ fontSize: 12, color: p.faint ?? p.muted }}>·</Text>
                  <Text style={{ fontSize: 12, fontWeight: "600", color: statusInkColor(readiness.tone, p) }}>
                    {readiness.label}
                  </Text>
                </View>
              </View>
            </View>
            {ui?.renderToggle ? (
              ui.renderToggle({
                value: enabled,
                disabled: savingId === entry.id,
                label: entry.nameZh,
                onChange: (v) => void onTogglePlugin(entry.id, v),
              })
            ) : (
              <Pressable
                accessibilityRole="switch"
                accessibilityLabel={entry.nameZh}
                accessibilityState={{ checked: enabled }}
                onPress={() => void onTogglePlugin(entry.id, !enabled)}
                style={{
                  paddingHorizontal: 12,
                  paddingVertical: 6,
                  borderRadius: 999,
                  backgroundColor: enabled ? p.primary : p.surface2,
                }}
              >
                <Text style={{ fontSize: 12, fontWeight: "700", color: enabled ? p.onPrimary : p.muted }}>
                  {enabled ? "已开启" : "已关闭"}
                </Text>
              </Pressable>
            )}
          </View>
          <Text style={{ fontSize: 13.5, lineHeight: 20, color: p.muted }}>{entry.summaryZh}</Text>
        </View>
      </View>

      {/* Dependency callout with 1-tap jump */}
      {(entry.requires ?? []).length > 0 ? (
        <View style={{ gap: 8 }}>
          {(entry.requires ?? []).map((depId) => {
            const depMeta = getOfficialAssistantPluginMeta(depId);
            const depOn = plugins[depId as AssistantPluginId] === true;
            return (
              <View
                key={depId}
                style={{
                  borderRadius: 12,
                  backgroundColor: p.surface2,
                  borderWidth: 1,
                  borderColor: p.divider,
                  padding: 13,
                  gap: 8,
                }}
              >
                <Text style={{ fontSize: 13, fontWeight: "600", color: p.ink }}>
                  {`联动「${depMeta?.nameZh ?? depId}」`}
                </Text>
                <Text style={{ fontSize: 12.5, lineHeight: 18, color: p.muted }}>
                  {depOn
                    ? "已开启联动"
                    : "未开启，当前使用本地兜底"}
                </Text>
                {onNavigatePlugin && depMeta ? (
                  <Pressable
                    testID={`mobile-sdk-dep-jump-${depMeta.id}`}
                    accessibilityRole="button"
                    onPress={() => onNavigatePlugin(depMeta.id)}
                    style={{ flexDirection: "row", alignItems: "center", gap: 4, alignSelf: "flex-start", paddingVertical: 2 }}
                  >
                    <Text style={{ fontSize: 13, fontWeight: "600", color: p.accentText }}>
                      {`前往设置 ${depMeta.nameZh} →`}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            );
          })}
        </View>
      ) : null}

      {/* Parameter Settings Form */}
      {hasFields ? (
        <View
          testID={`mobile-sdk-form-${entry.id}`}
          style={{
            borderRadius: 14,
            backgroundColor: p.surface,
            borderWidth: 1,
            borderColor: p.divider,
            padding: 16,
            gap: 14,
          }}
        >
          <Text style={{ fontSize: 14, fontWeight: "700", color: p.ink }}>参数设置</Text>
          {(entry.configFields ?? []).map((field, idx) => {
            const sepStyle = idx > 0 ? { borderTopWidth: 1, borderTopColor: p.divider, paddingTop: 12 } : {};
            if (field.type === "select" && field.options) {
              const curVal = String(draft.values[field.key] ?? field.defaultValue ?? "");
              return (
                <View key={field.key} style={{ gap: 8, ...sepStyle }}>
                  <Text style={{ fontSize: 13, fontWeight: "600", color: p.ink }}>{field.label}</Text>
                  <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 12, rowGap: 6 }}>
                    {field.options.map((opt) => {
                      const selected = curVal === opt.value;
                      return (
                        <Pressable
                          key={opt.value}
                          onPress={() => setFieldVal(field.key, opt.value)}
                          style={{
                            paddingVertical: 5,
                            borderBottomWidth: 2,
                            borderBottomColor: selected ? p.ink : "transparent",
                          }}
                        >
                          <Text
                            style={{
                              fontSize: 12.5,
                              fontWeight: selected ? "700" : "500",
                              color: selected ? p.ink : p.muted,
                            }}
                          >
                            {opt.label}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                </View>
              );
            }
            if (field.type === "boolean") {
              const checked = draft.values[field.key] === true;
              return (
                <View
                  key={field.key}
                  style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", ...sepStyle }}
                >
                  <Text style={{ fontSize: 13, fontWeight: "600", color: p.ink }}>{field.label}</Text>
                  {ui?.renderToggle ? (
                    ui.renderToggle({
                      value: checked,
                      label: field.label,
                      onChange: (v) => setFieldVal(field.key, v),
                    })
                  ) : (
                    <Pressable onPress={() => setFieldVal(field.key, !checked)}>
                      <Text style={{ fontSize: 13, color: p.accentText }}>{checked ? "开启" : "关闭"}</Text>
                    </Pressable>
                  )}
                </View>
              );
            }
            if (field.dynamicModels) {
              return (
                <View key={field.key} style={sepStyle}>
                  <MobilePluginDynamicModelField
                    palette={p} entry={entry} field={field} value={String(draft.values[field.key] ?? "")}
                    draftValues={draft.values} draftSecrets={draft.secrets} savedConfig={savedCfg}
                    onChange={(nextVal) => setFieldVal(field.key, nextVal)} onToast={onToast} renderInput={ui?.renderInput}
                  />
                </View>
              );
            }
            const isSecret = field.type === "secret";
            const secretView = isSecret ? savedCfg?.secrets?.[field.key] : undefined;
            const inputVal = isSecret
              ? (draft.secrets[field.key] ?? "")
              : String(draft.values[field.key] ?? "");
            return (
              <View key={field.key} style={{ gap: 6, ...sepStyle }}>
                <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                  <Text style={{ fontSize: 13, fontWeight: "600", color: p.ink }}>{field.label}</Text>
                  {secretView?.set ? (
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
                      <Text style={{ fontSize: 11.5, color: statusInkColor("mint", p), fontWeight: "600" }}>
                        {`已封存${secretView.hint ? ` · ••••${secretView.hint}` : ""}`}
                      </Text>
                      {onSavePluginConfig ? (
                        <Pressable
                          testID={`mobile-sdk-clear-secret-${entry.id}-${field.key}`}
                          onPress={() => void handleClearSecret(field.key)}
                        >
                          <Text style={{ fontSize: 11.5, color: p.muted, fontWeight: "600" }}>清除密钥</Text>
                        </Pressable>
                      ) : null}
                    </View>
                  ) : null}
                </View>
                {ui?.renderInput ? (
                  ui.renderInput({
                    value: inputVal,
                    placeholder: isSecret && secretView?.set ? "留空保持已封存密钥" : field.placeholder,
                    secureTextEntry: isSecret,
                    onChangeText: (v) => (isSecret ? setSecretVal(field.key, v) : setFieldVal(field.key, v)),
                  })
                ) : (
                  <View
                    style={{
                      paddingHorizontal: 12,
                      paddingVertical: 10,
                      borderRadius: 10,
                      backgroundColor: p.surface2,
                      borderWidth: 1,
                      borderColor: p.divider,
                    }}
                  >
                    <Text style={{ fontSize: 13.5, color: inputVal ? p.ink : p.muted }}>
                      {inputVal || field.placeholder || ""}
                    </Text>
                  </View>
                )}
              </View>
            );
          })}

          {healthMsg ? (
            <Text style={{ fontSize: 12.5, color: p.accentText }}>{healthMsg}</Text>
          ) : null}

          <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 10, paddingTop: 4 }}>
            {onTestPluginConfig ? (
              <Pressable
                testID={`mobile-sdk-test-btn-${entry.id}`}
                onPress={() => void handleTest()}
                style={{
                  paddingHorizontal: 14,
                  paddingVertical: 9,
                  borderRadius: 10,
                  backgroundColor: p.surface2,
                  borderWidth: 1,
                  borderColor: p.divider,
                }}
              >
                <Text style={{ fontSize: 13, fontWeight: "600", color: p.ink }}>
                  {testingId === entry.id ? "测试中…" : "测试连接"}
                </Text>
              </Pressable>
            ) : null}
            {onSavePluginConfig ? (
              <Pressable
                testID={`mobile-sdk-save-btn-${entry.id}`}
                onPress={() => void handleSave()}
                style={{
                  paddingHorizontal: 16,
                  paddingVertical: 9,
                  borderRadius: 10,
                  backgroundColor: p.primary,
                }}
              >
                <Text style={{ fontSize: 13, fontWeight: "700", color: p.onPrimary }}>
                  {savingCfgId === entry.id ? "保存中…" : "保存参数"}
                </Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      ) : null}

      {/* Structured Metadata Info Box */}
      <View
        testID={`mobile-sdk-detail-meta-${entry.id}`}
        style={{
          borderRadius: 14,
          backgroundColor: p.surface,
          borderWidth: 1,
          borderColor: p.divider,
          padding: 16,
          gap: 10,
        }}
      >
        <Text style={{ fontSize: 14, fontWeight: "700", color: p.ink }}>插件信息</Text>
        {(
          [
            ["版本", `v${entry.version}`, p.ink],
            ["使用对象", entry.audience === "shared" ? "智能体与小羊通用" : "小羊专属", p.ink],
            ["所属分类", groupLabelFor(entry.group), p.ink],
            [
              "联动依赖",
              (entry.requires ?? []).length > 0
                ? (entry.requires ?? []).map((depId) => getOfficialAssistantPluginMeta(depId)?.nameZh ?? depId).join("、")
                : "无",
              p.ink,
            ],
            ["来源", "官方内置", p.ink],
            ["当前状态", readiness.label, statusInkColor(readiness.tone, p)],
          ] as const
        ).map(([k, v, valueColor], idx) => (
          <View
            key={k}
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 12,
              paddingTop: idx > 0 ? 8 : 0,
              borderTopWidth: idx > 0 ? 1 : 0,
              borderTopColor: p.divider,
            }}
          >
            <Text style={{ fontSize: 12.5, color: p.muted }}>{k}</Text>
            <Text numberOfLines={1} style={{ fontSize: 12.5, fontWeight: "600", color: valueColor, flexShrink: 1 }}>
              {v}
            </Text>
          </View>
        ))}
      </View>

      {/* Capabilities List */}
      <View
        style={{
          borderRadius: 14,
          backgroundColor: p.surface,
          borderWidth: 1,
          borderColor: p.divider,
          padding: 16,
          gap: 10,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "baseline", justifyContent: "space-between", gap: 8 }}>
          <Text style={{ fontSize: 14, fontWeight: "700", color: p.ink }}>提供的能力</Text>
          <Text style={{ fontSize: 12, color: p.faint ?? p.muted }}>{`共 ${entry.tools.length} 项`}</Text>
        </View>
        {entry.tools.map((tool, idx) => (
          <View
            key={tool}
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              paddingTop: idx > 0 ? 9 : 2,
              borderTopWidth: idx > 0 ? 1 : 0,
              borderTopColor: p.divider,
            }}
          >
            <Text style={{ fontSize: 12.5, color: p.ink }}>{tool}</Text>
            <Text style={{ fontSize: 11.5, color: p.faint ?? p.muted }}>
              {entry.isSdkPlugin ? "标准接口" : "内置能力"}
            </Text>
          </View>
        ))}
      </View>
    </View>
  );
}

export function MobileSdkPluginCenter({
  palette: p,
  plugins,
  pluginConfigs,
  savingId,
  queryWords = [],
  audienceFilter = "all",
  enabledOnly = false,
  layout = "catalog",
  testID = "mobile-sdk-plugin-center",
  onOpenPlugin,
  onTogglePlugin,
  onSavePluginConfig,
  onTestPluginConfig,
  onToast,
  ui,
}: MobileSdkPluginCenterProps) {
  const [localSelectedId, setLocalSelectedId] = useState<string | null>(null);

  const filtered = useMemo(() => {
    return OFFICIAL_ASSISTANT_PLUGIN_CATALOG.filter((entry) => {
      if (audienceFilter !== "all" && entry.audience !== audienceFilter) return false;
      if (enabledOnly && plugins[entry.id] !== true) return false;
      if (queryWords.length === 0) return true;
      const audienceLabel = PLUGIN_AUDIENCE_META[entry.audience].labelZh;
      const hay = `${entry.id} ${entry.name} ${entry.nameZh} ${entry.summary} ${entry.summaryZh} ${entry.category} ${audienceLabel} ${entry.tools.join(" ")}`.toLowerCase();
      return queryWords.every((w) => hay.includes(w));
    });
  }, [audienceFilter, enabledOnly, plugins, queryWords]);

  // If mounted standalone (without parent onOpenPlugin) and user tapped a row, render dedicated full detail page cleanly.
  if (!onOpenPlugin && localSelectedId) {
    const selectedEntry = getOfficialAssistantPluginMeta(localSelectedId);
    if (selectedEntry) {
      return (
        <View testID={testID}>
          <MobileSdkPluginDetailPage
            palette={p}
            entry={selectedEntry}
            plugins={plugins}
            pluginConfigs={pluginConfigs}
            savingId={savingId}
            onBack={() => setLocalSelectedId(null)}
            onNavigatePlugin={(depId) => setLocalSelectedId(depId)}
            onTogglePlugin={onTogglePlugin}
            onSavePluginConfig={onSavePluginConfig}
            onTestPluginConfig={onTestPluginConfig}
            onToast={onToast}
            ui={ui}
          />
        </View>
      );
    }
  }

  if (filtered.length === 0) return null;

  const openDetail = (entry: OfficialAssistantPluginCatalogEntry) => {
    if (onOpenPlugin) {
      onOpenPlugin(entry.id);
    } else {
      setLocalSelectedId(entry.id);
    }
  };

  if (layout === "gallery") {
    return (
      <View testID={testID} style={{ gap: 12 }}>
        {filtered.map((entry) => {
          const enabled = plugins[entry.id] === true;
          const savedCfg = pluginConfigs?.[entry.id];
          const readiness = resolveAssistantPluginReadiness(entry, enabled, savedCfg, plugins);
          const coverBadge = resolveSdkCoverBadge(enabled, readiness);
          const metaLine = galleryMetaLine(entry, enabled, readiness, plugins);
          const actionLabel = galleryActionLabel(enabled, readiness);
          const cat = galleryCategoryChip(entry);

          return (
            <View
              key={entry.id}
              testID={`mobile-sdk-card-${entry.id}`}
              style={{
                borderRadius: 12,
                borderWidth: 1,
                borderColor: p.divider,
                backgroundColor: p.surface,
                overflow: "hidden",
              }}
            >
              <Pressable
                testID={`mobile-sdk-params-btn-${entry.id}`}
                accessibilityRole="button"
                accessibilityLabel={`${entry.nameZh} ${metaLine} ${actionLabel}`}
                onPress={() => openDetail(entry)}
                style={({ pressed }) => ({ opacity: pressed ? 0.92 : 1 })}
              >
                <MobilePluginCoverArt
                  pluginId={entry.id}
                  kind="sdk"
                  palette={p}
                  height={MOBILE_COVER_DEFAULT_HEIGHT}
                  badgeLabel={coverBadge.label}
                  badgeActive={coverBadge.active}
                  badgeTone={coverBadge.tone}
                />
                <View style={{ paddingHorizontal: 14, paddingVertical: 12, gap: 4 }}>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                    <Text numberOfLines={1} style={{ fontSize: 14, fontWeight: "700", color: p.ink, flexShrink: 1 }}>
                      {entry.nameZh}
                    </Text>
                    <MaterialCommunityIcons name="check-decagram-outline" size={14} color={p.faint ?? p.muted} />
                  </View>
                  <Text numberOfLines={1} style={{ fontSize: 11.5, lineHeight: 16, color: p.faint ?? p.muted }}>
                    {metaLine}
                  </Text>
                  <Text numberOfLines={2} style={{ fontSize: 12.5, lineHeight: 18, minHeight: 36, color: p.muted, marginTop: 2 }}>
                    {entry.summaryZh}
                  </Text>
                  <View
                    style={{
                      marginTop: 6,
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: queryWords.length > 0 ? "space-between" : "flex-end",
                      gap: 8,
                    }}
                  >
                    {queryWords.length > 0 ? (
                      <View
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          gap: 4,
                          height: 22,
                          paddingHorizontal: 7,
                          borderRadius: 4,
                          borderWidth: 1,
                          borderColor: p.divider,
                          backgroundColor: p.surface2,
                        }}
                      >
                        <MaterialCommunityIcons name={cat.icon as never} size={11} color={p.muted} />
                        <Text numberOfLines={1} style={{ fontSize: 10.5, color: p.muted }}>
                          {cat.label}
                        </Text>
                      </View>
                    ) : null}
                    <View
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 3,
                        height: 28,
                        paddingHorizontal: 10,
                        borderRadius: 6,
                        borderWidth: 1,
                        borderColor: p.divider,
                        backgroundColor: p.surface,
                      }}
                    >
                      <Text style={{ fontSize: 12, fontWeight: "600", color: p.ink }}>{actionLabel}</Text>
                      <MaterialCommunityIcons name="chevron-right" size={14} color={p.faint ?? p.muted} />
                    </View>
                  </View>
                </View>
              </Pressable>
            </View>
          );
        })}
      </View>
    );
  }

  return (
    <View testID={testID} style={{ gap: 14 }}>
      {ASSISTANT_PLUGIN_CATEGORY_GROUPS.map((group) => {
        const items = filtered.filter((entry) => entry.group === group.id);
        if (items.length === 0) return null;
        return (
          <View key={group.id} testID={`mobile-sdk-group-${group.id}`} style={{ gap: 7 }}>
            <View style={{ flexDirection: "row", alignItems: "baseline", justifyContent: "space-between", gap: 8 }}>
              <Text style={{ fontSize: 13, fontWeight: "700", color: p.ink }}>
                {`${group.labelZh}（${items.length}）`}
              </Text>
            </View>
            <View
              style={{
                borderRadius: 12,
                backgroundColor: p.surface,
                borderWidth: 1,
                borderColor: p.divider,
                overflow: "hidden",
              }}
            >
              {items.map((entry, idx) => {
                const enabled = plugins[entry.id] === true;
                const savedCfg = pluginConfigs?.[entry.id];
                const readiness = resolveAssistantPluginReadiness(entry, enabled, savedCfg, plugins);
                const iconColors = iconTintColors(entry.audience, p);
                const iconName = (MOBILE_SDK_ICON_MAP[entry.icon] ?? "puzzle-outline") as never;
                const depA11y = (entry.requires ?? [])
                  .map((depId) => `联动 ${getOfficialAssistantPluginMeta(depId)?.nameZh ?? depId}`)
                  .join(" ");

                return (
                  <View
                    key={entry.id}
                    testID={`mobile-sdk-card-${entry.id}`}
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 10,
                      paddingHorizontal: 13,
                      paddingVertical: 11,
                      borderTopWidth: idx > 0 ? 1 : 0,
                      borderTopColor: p.divider,
                    }}
                  >
                    <Pressable
                      testID={`mobile-sdk-params-btn-${entry.id}`}
                      accessibilityRole="button"
                      accessibilityLabel={`${entry.nameZh} 参数设置 ${readiness.label} ${depA11y} ${entry.tools.join(" ")}`.trim()}
                      onPress={() => openDetail(entry)}
                      style={{ flexDirection: "row", alignItems: "center", gap: 11, flex: 1, minWidth: 0 }}
                    >
                      <View
                        style={{
                          width: 38,
                          height: 38,
                          borderRadius: 10,
                          backgroundColor: iconColors.bg,
                          alignItems: "center",
                          justifyContent: "center",
                        }}
                      >
                        <MaterialCommunityIcons name={iconName} size={19} color={iconColors.fg} />
                      </View>
                      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                        <View style={{ flexDirection: "row", alignItems: "baseline", gap: 7, flexWrap: "wrap" }}>
                          <Text numberOfLines={1} style={{ fontSize: 14.5, fontWeight: "600", color: p.ink }}>
                            {entry.nameZh}
                          </Text>
                          <Text style={{ fontSize: 11.5, fontWeight: "600", color: statusInkColor(readiness.tone, p) }}>
                            {readiness.label}
                          </Text>
                        </View>
                        <Text numberOfLines={1} style={{ fontSize: 12.5, lineHeight: 17, color: p.muted }}>
                          {entry.summaryZh}
                        </Text>
                      </View>
                    </Pressable>

                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                      {ui?.renderToggle ? (
                        ui.renderToggle({
                          value: enabled,
                          disabled: savingId === entry.id,
                          label: entry.nameZh,
                          onChange: (v) => void onTogglePlugin(entry.id, v),
                        })
                      ) : (
                        <Pressable
                          accessibilityRole="switch"
                          accessibilityLabel={entry.nameZh}
                          accessibilityState={{ checked: enabled }}
                          onPress={() => void onTogglePlugin(entry.id, !enabled)}
                          style={{
                            paddingHorizontal: 10,
                            paddingVertical: 5,
                            borderRadius: 999,
                            backgroundColor: enabled ? p.primary : p.surface2,
                          }}
                        >
                          <Text style={{ fontSize: 11.5, fontWeight: "700", color: enabled ? p.onPrimary : p.muted }}>
                            {enabled ? "已开启" : "已关闭"}
                          </Text>
                        </Pressable>
                      )}
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={`打开 ${entry.nameZh} 详情`}
                        onPress={() => openDetail(entry)}
                        hitSlop={6}
                      >
                        <MaterialCommunityIcons name="chevron-right" size={18} color={p.faint ?? p.muted} />
                      </Pressable>
                    </View>
                  </View>
                );
              })}
            </View>
          </View>
        );
      })}
    </View>
  );
}
