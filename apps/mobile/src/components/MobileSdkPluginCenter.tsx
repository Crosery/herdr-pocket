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
  testID?: string;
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

function badgeColorsForTone(tone: string, p: MobileSdkPluginPalette): { bg: string; fg: string } {
  switch (tone) {
    case "mint":
      return { bg: "rgba(21,128,61,0.14)", fg: "#15803D" };
    case "sky":
      return { bg: "rgba(3,105,161,0.14)", fg: "#0369A1" };
    case "warn":
      return { bg: "rgba(161,98,7,0.14)", fg: "#A16207" };
    case "blush":
      return { bg: "rgba(185,28,28,0.14)", fg: "#B91C1C" };
    default:
      return { bg: p.surface2, fg: p.muted };
  }
}

export function MobileSdkPluginCenter({
  palette: p,
  plugins,
  pluginConfigs,
  savingId,
  queryWords = [],
  audienceFilter = "all",
  enabledOnly = false,
  testID = "mobile-sdk-plugin-center",
  onTogglePlugin,
  onSavePluginConfig,
  onTestPluginConfig,
  onToast,
  ui,
}: MobileSdkPluginCenterProps) {
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, MobilePluginDraft>>({});
  const [savingCfgId, setSavingCfgId] = useState<string | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [healthById, setHealthById] = useState<Record<string, AssistantPluginHealth>>({});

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

  if (filtered.length === 0) return null;

  const openForm = (entry: OfficialAssistantPluginCatalogEntry) => {
    if (expandedId === entry.id) {
      setExpandedId(null);
      return;
    }
    setDrafts((prev) => ({
      ...prev,
      [entry.id]: makeInitialDraft(entry, pluginConfigs?.[entry.id]),
    }));
    setExpandedId(entry.id);
  };

  const setFieldVal = (pluginId: string, key: string, val: string | number | boolean) => {
    setDrafts((prev) => {
      const entry = getOfficialAssistantPluginMeta(pluginId);
      const cur = prev[pluginId] ?? (entry ? makeInitialDraft(entry, pluginConfigs?.[pluginId]) : { values: {}, secrets: {} });
      return { ...prev, [pluginId]: { ...cur, values: { ...cur.values, [key]: val } } };
    });
  };

  const setSecretVal = (pluginId: string, key: string, val: string) => {
    setDrafts((prev) => {
      const entry = getOfficialAssistantPluginMeta(pluginId);
      const cur = prev[pluginId] ?? (entry ? makeInitialDraft(entry, pluginConfigs?.[pluginId]) : { values: {}, secrets: {} });
      return { ...prev, [pluginId]: { ...cur, secrets: { ...cur.secrets, [key]: val } } };
    });
  };

  const handleSave = async (entry: OfficialAssistantPluginCatalogEntry) => {
    if (!onSavePluginConfig) return;
    const draft = drafts[entry.id] ?? makeInitialDraft(entry, pluginConfigs?.[entry.id]);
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

  const handleClearSecret = async (entry: OfficialAssistantPluginCatalogEntry, fieldKey: string) => {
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

  const handleTest = async (entry: OfficialAssistantPluginCatalogEntry) => {
    if (!onTestPluginConfig) return;
    const draft = drafts[entry.id] ?? makeInitialDraft(entry, pluginConfigs?.[entry.id]);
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
    <View testID={testID} style={{ gap: 14 }}>
      {ASSISTANT_PLUGIN_CATEGORY_GROUPS.map((group) => {
        const items = filtered.filter((entry) => entry.group === group.id);
        if (items.length === 0) return null;
        return (
          <View key={group.id} testID={`mobile-sdk-group-${group.id}`} style={{ gap: 8 }}>
            <View style={{ flexDirection: "row", alignItems: "baseline", justifyContent: "space-between", gap: 8 }}>
              <Text style={{ fontSize: 13.5, fontWeight: "700", color: p.ink }}>
                {`${group.labelZh}（${items.length}）`}
              </Text>
              <Text numberOfLines={1} style={{ fontSize: 11.5, color: p.muted, flexShrink: 1 }}>
                {group.summaryZh}
              </Text>
            </View>
            <View
              style={{
                borderRadius: 14,
                backgroundColor: p.surface,
                borderWidth: 1,
                borderColor: p.divider,
                overflow: "hidden",
              }}
            >
              {items.map((entry, idx) => {
                const enabled = plugins[entry.id] === true;
                const savedCfg = pluginConfigs?.[entry.id];
                const mergedCfg: AssistantPluginConfigView | undefined = savedCfg
                  ? { ...savedCfg, ...(healthById[entry.id] ? { health: healthById[entry.id] } : {}) }
                  : healthById[entry.id]
                    ? { values: {}, secrets: {}, health: healthById[entry.id] }
                    : undefined;
                const readiness = resolveAssistantPluginReadiness(entry, enabled, mergedCfg, plugins);
                const badgeStyle = badgeColorsForTone(readiness.tone, p);
                const isDarkSurface = p.dark ?? /^#[0123]/i.test(p.surface.trim());
                const audienceColors =
                  entry.audience === "shared"
                    ? isDarkSurface
                      ? { bg: "rgba(99,102,241,0.22)", fg: "#A5B4FC" }
                      : { bg: "rgba(79,70,229,0.12)", fg: "#4338CA" }
                    : isDarkSurface
                      ? { bg: "rgba(244,63,94,0.20)", fg: "#FDA4AF" }
                      : { bg: "rgba(225,29,72,0.12)", fg: "#BE185D" };
                const audienceLabel = entry.audience === "shared" ? "通用 · 助理与智能体" : "小羊专属";
                const iconName = (MOBILE_SDK_ICON_MAP[entry.icon] ?? "puzzle-outline") as never;
                const hasFields = Boolean(entry.configFields && entry.configFields.length > 0);
                const isExpanded = expandedId === entry.id;
                const draft = drafts[entry.id] ?? makeInitialDraft(entry, savedCfg);
                const healthMsg = healthById[entry.id]?.message;

                return (
                  <View
                    key={entry.id}
                    testID={`mobile-sdk-card-${entry.id}`}
                    style={{
                      padding: 12,
                      gap: 8,
                      borderTopWidth: idx > 0 ? 1 : 0,
                      borderTopColor: p.divider,
                    }}
                  >
                    <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 9, flex: 1, minWidth: 0 }}>
                        <View
                          style={{
                            width: 32,
                            height: 32,
                            borderRadius: 10,
                            backgroundColor: audienceColors.bg,
                            alignItems: "center",
                            justifyContent: "center",
                          }}
                        >
                          <MaterialCommunityIcons
                            name={iconName}
                            size={17}
                            color={entry.audience === "shared" ? audienceColors.fg : p.accentText}
                          />
                        </View>
                        <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
                          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                            <Text style={{ fontSize: 14, fontWeight: "700", color: p.ink }}>{entry.nameZh}</Text>
                            <Text style={{ fontSize: 11, color: p.muted }}>{`v${entry.version}`}</Text>
                          </View>
                          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                            <View style={{ paddingHorizontal: 7, paddingVertical: 2, borderRadius: 999, backgroundColor: badgeStyle.bg }}>
                              <Text style={{ fontSize: 10.5, fontWeight: "600", color: badgeStyle.fg }}>{readiness.label}</Text>
                            </View>
                            <View style={{ paddingHorizontal: 7, paddingVertical: 2, borderRadius: 999, backgroundColor: audienceColors.bg }}>
                              <Text style={{ fontSize: 10.5, fontWeight: "600", color: audienceColors.fg }}>{audienceLabel}</Text>
                            </View>
                            {(entry.requires ?? []).map((depId) => {
                              const depMeta = getOfficialAssistantPluginMeta(depId);
                              return (
                                <View
                                  key={depId}
                                  style={{ paddingHorizontal: 7, paddingVertical: 2, borderRadius: 999, backgroundColor: p.surface2 }}
                                >
                                  <Text style={{ fontSize: 10.5, color: p.accentText, fontWeight: "600" }}>
                                    {`联动 ${depMeta?.nameZh ?? depId}`}
                                  </Text>
                                </View>
                              );
                            })}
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
                    </View>

                    <Text numberOfLines={2} style={{ fontSize: 12.5, lineHeight: 18, color: p.muted }}>
                      {entry.summaryZh}
                    </Text>

                    <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingTop: 2 }}>
                      <Pressable
                        testID={`mobile-sdk-params-btn-${entry.id}`}
                        accessibilityLabel={`${hasFields ? "参数设置" : "查看详情"} · ${entry.tools.join(", ")}`}
                        onPress={() => openForm(entry)}
                        style={{
                          paddingHorizontal: 10,
                          paddingVertical: 5,
                          borderRadius: 999,
                          backgroundColor: p.surface2,
                          borderWidth: 1,
                          borderColor: p.divider,
                        }}
                      >
                        <Text style={{ fontSize: 12, fontWeight: "600", color: p.accentText }}>
                          {hasFields ? (isExpanded ? "收起参数" : "参数设置") : (isExpanded ? "收起详情" : "查看详情")}
                        </Text>
                      </Pressable>
                      {hasFields && onTestPluginConfig ? (
                        <Pressable
                          onPress={() => void handleTest(entry)}
                          style={{ paddingHorizontal: 10, paddingVertical: 5, borderRadius: 999, backgroundColor: p.surface2 }}
                        >
                          <Text style={{ fontSize: 12, fontWeight: "600", color: p.muted }}>
                            {testingId === entry.id ? "测试中…" : "测试连接"}
                          </Text>
                        </Pressable>
                      ) : null}
                    </View>

                    {isExpanded ? (
                      <View
                        testID={`mobile-sdk-form-${entry.id}`}
                        style={{
                          padding: 10,
                          borderRadius: 10,
                          backgroundColor: p.surface2,
                          borderWidth: 1,
                          borderColor: p.divider,
                          gap: 10,
                        }}
                      >
                        {hasFields ? (
                          <>
                            {(entry.configFields ?? []).map((field) => {
                              if (field.type === "select" && field.options) {
                                const curVal = String(draft.values[field.key] ?? field.defaultValue ?? "");
                                return (
                                  <View key={field.key} style={{ gap: 5 }}>
                                    <Text style={{ fontSize: 12, fontWeight: "600", color: p.ink }}>{field.label}</Text>
                                    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                                      {field.options.map((opt) => {
                                        const selected = curVal === opt.value;
                                        return (
                                          <Pressable
                                            key={opt.value}
                                            onPress={() => setFieldVal(entry.id, field.key, opt.value)}
                                            style={{
                                              paddingHorizontal: 10,
                                              paddingVertical: 5,
                                              borderRadius: 999,
                                              backgroundColor: selected ? p.primary : p.surface,
                                              borderWidth: 1,
                                              borderColor: selected ? p.primary : p.divider,
                                            }}
                                          >
                                            <Text
                                              style={{
                                                fontSize: 11.5,
                                                fontWeight: "600",
                                                color: selected ? p.onPrimary : p.ink,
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
                                    style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}
                                  >
                                    <Text style={{ fontSize: 12, fontWeight: "600", color: p.ink }}>{field.label}</Text>
                                    {ui?.renderToggle ? (
                                      ui.renderToggle({
                                        value: checked,
                                        label: field.label,
                                        onChange: (v) => setFieldVal(entry.id, field.key, v),
                                      })
                                    ) : (
                                      <Pressable onPress={() => setFieldVal(entry.id, field.key, !checked)}>
                                        <Text style={{ fontSize: 12, color: p.accentText }}>{checked ? "开启" : "关闭"}</Text>
                                      </Pressable>
                                    )}
                                  </View>
                                );
                              }
                              const isSecret = field.type === "secret";
                              const secretView = isSecret ? savedCfg?.secrets?.[field.key] : undefined;
                              const inputVal = isSecret
                                ? (draft.secrets[field.key] ?? "")
                                : String(draft.values[field.key] ?? "");
                              return (
                                <View key={field.key} style={{ gap: 4 }}>
                                  <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
                                    <Text style={{ fontSize: 12, fontWeight: "600", color: p.ink }}>{field.label}</Text>
                                    {secretView?.set ? (
                                      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                                        <Text style={{ fontSize: 10.5, color: "#15803D", fontWeight: "600" }}>
                                          {`已封存${secretView.hint ? ` · ••••${secretView.hint}` : ""}`}
                                        </Text>
                                        {onSavePluginConfig ? (
                                          <Pressable
                                            testID={`mobile-sdk-clear-secret-${entry.id}-${field.key}`}
                                            onPress={() => void handleClearSecret(entry, field.key)}
                                          >
                                            <Text style={{ fontSize: 10.5, color: p.accentText, fontWeight: "700" }}>
                                              清除密钥
                                            </Text>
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
                                      onChangeText: (v) =>
                                        isSecret ? setSecretVal(entry.id, field.key, v) : setFieldVal(entry.id, field.key, v),
                                    })
                                  ) : (
                                    <View
                                      style={{
                                        paddingHorizontal: 10,
                                        paddingVertical: 7,
                                        borderRadius: 8,
                                        backgroundColor: p.surface,
                                        borderWidth: 1,
                                        borderColor: p.divider,
                                      }}
                                    >
                                      <Text style={{ fontSize: 12, color: inputVal ? p.ink : p.muted }}>
                                        {inputVal || field.placeholder || ""}
                                      </Text>
                                    </View>
                                  )}
                                </View>
                              );
                            })}

                            {healthMsg ? (
                              <Text style={{ fontSize: 12, color: p.accentText }}>{healthMsg}</Text>
                            ) : null}

                            <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
                              {onTestPluginConfig ? (
                                <Pressable
                                  onPress={() => void handleTest(entry)}
                                  style={{
                                    paddingHorizontal: 12,
                                    paddingVertical: 6,
                                    borderRadius: 999,
                                    backgroundColor: p.surface,
                                    borderWidth: 1,
                                    borderColor: p.divider,
                                  }}
                                >
                                  <Text style={{ fontSize: 12, fontWeight: "600", color: p.ink }}>
                                    {testingId === entry.id ? "测试中…" : "测试连接"}
                                  </Text>
                                </Pressable>
                              ) : null}
                              {onSavePluginConfig ? (
                                <Pressable
                                  onPress={() => void handleSave(entry)}
                                  style={{
                                    paddingHorizontal: 12,
                                    paddingVertical: 6,
                                    borderRadius: 999,
                                    backgroundColor: p.primary,
                                  }}
                                >
                                  <Text style={{ fontSize: 12, fontWeight: "700", color: p.onPrimary }}>
                                    {savingCfgId === entry.id ? "保存中…" : "保存参数"}
                                  </Text>
                                </Pressable>
                              ) : null}
                            </View>
                          </>
                        ) : null}

                        <View style={{ gap: 6, paddingTop: hasFields ? 6 : 0, borderTopWidth: hasFields ? 1 : 0, borderTopColor: p.divider }}>
                          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                            <Text style={{ fontSize: 11, fontWeight: "600", color: p.muted }}>
                              {`可用能力接口（${entry.tools.length}）`}
                            </Text>
                            <View style={{ paddingHorizontal: 6, paddingVertical: 1, borderRadius: 999, backgroundColor: p.surface }}>
                              <Text style={{ fontSize: 10, color: p.accentText, fontWeight: "600" }}>
                                {entry.isSdkPlugin ? "SDK v1" : "内置标准能力"}
                              </Text>
                            </View>
                          </View>
                          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 5 }}>
                            {entry.tools.map((tool) => (
                              <View
                                key={tool}
                                style={{
                                  paddingHorizontal: 6,
                                  paddingVertical: 2,
                                  borderRadius: 6,
                                  backgroundColor: p.surface,
                                  borderWidth: 1,
                                  borderColor: p.divider,
                                }}
                              >
                                <Text style={{ fontSize: 10.5, color: p.muted }}>{tool}</Text>
                              </View>
                            ))}
                          </View>
                        </View>
                      </View>
                    ) : null}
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
