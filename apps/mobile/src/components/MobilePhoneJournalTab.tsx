/**
 * Mobile Phone OS Tab 3 — 「来源」 (Unified 「小羊的消息来源」 Hub, 100% Internal-Only):
 * - Section 1: External IM Apps (飞书 / 微信 / QQ / 钉钉 / 企微) with honest live status,
 *   per-account unread badges, and in-phone tap-to-filter messages.
 * - Section 2: Message Subscription Sources & Briefings (RSS/feeds, today's briefings, reminders,
 *   and scoped updates) with real timestamps, search, and expandable details — zero external jumps.
 *
 * Preserves exported `MobilePhoneJournalTab` + `MobilePhoneJournalTabProps` compatibility and
 * enforces strict assistant scope boundaries (non-main bots never leak main assistant's sources).
 */
import { memo, useEffect, useMemo, useState } from "react";
import { Pressable, ScrollView, StyleSheet, TextInput, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import type { SocialQrPlatform } from "@herdr-pocket/protocol";
import { useAssistant } from "../lib/assistant";
import { loadConfig, loadMemories, useAssistantConfig } from "../lib/assistantConfig";
import {
  isMobilePhoneDefaultPalette,
  resolveMobilePhoneUiAccents,
} from "../lib/mobilePhoneDefaultTheme";
import {
  type MobilePhoneExternalThread,
  type MobilePhoneSkinPalette,
} from "../lib/mobilePhoneSkins";
import {
  deriveMobileDynamicUpdates,
  deriveMobilePhoneSocialAccounts,
  deriveMobilePhoneSubscriptionSources,
  type MobilePhoneDynamicUpdate,
  type MobilePhoneSocialFilter as MobilePhoneSocialChannel,
} from "../lib/mobilePhoneSources";
import { resolveTactilePressScale, triggerCommitHaptic } from "../theme/pocketMotion";
import { fonts } from "../theme/tokens";
import { MobilePhoneSourceConnectView, type MobilePhoneConnectMode } from "./MobilePhoneSourceConnectView";
import { MobilePhoneSourcesOnboarding } from "./MobilePhoneSourcesOnboarding";

type SourcesSectionFilter = "all" | "accounts" | "feeds";

export interface MobilePhoneJournalTabProps {
  skin: MobilePhoneSkinPalette;
  isDefaultTheme?: boolean;
  isDark?: boolean;
  assistantId: string;
  assistantName: string;
  botSoulSummary?: string;
  botMemorySummary?: string;
  reducedMotion: boolean;
  externalThreads?: readonly MobilePhoneExternalThread[];
  server?: string | null;
  tokenOverride?: string | null;
  fetchImpl?: typeof fetch;
  onRefreshSocialPhone?: () => void;
  onFilterByChannel?: (channel: MobilePhoneSocialChannel) => void;
  onRegisterBackHandler?: (handler: (() => boolean) | null) => void;
}

export const MobilePhoneJournalTab = memo(function MobilePhoneJournalTab({
  skin,
  isDefaultTheme,
  isDark,
  assistantId,
  assistantName,
  botSoulSummary,
  botMemorySummary,
  reducedMotion,
  externalThreads = [],
  server,
  tokenOverride,
  fetchImpl,
  onRefreshSocialPhone,
  onFilterByChannel,
  onRegisterBackHandler,
}: MobilePhoneJournalTabProps) {
  const items = useAssistant((s) => s.items);
  const reminders = useAssistant((s) => s.reminders);
  const config = useAssistantConfig((s) => s.config);
  const configError = useAssistantConfig((s) => s.configError);
  const memories = useAssistantConfig((s) => s.memories);
  const memoriesError = useAssistantConfig((s) => s.memoriesError);

  const [sectionFilter, setSectionFilter] = useState<SourcesSectionFilter>("all");
  const [query, setQuery] = useState("");
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [connectRoute, setConnectRoute] = useState<{ mode: MobilePhoneConnectMode; platform?: SocialQrPlatform | null } | null>(null);

  const isMain = assistantId === "main";
  const resolvedDefault = isDefaultTheme ?? isMobilePhoneDefaultPalette(skin);
  const resolvedDark = isDark ?? skin.screen.toUpperCase() === "#10141A";
  const uiAccents = resolveMobilePhoneUiAccents(skin, resolvedDefault, resolvedDark);
  const det = (pressed: boolean, scale = 0.97) => ({
    transform: [{ scale: resolveTactilePressScale(pressed, reducedMotion, scale) }],
  });

  useEffect(() => {
    if (!isMain) return;
    if (config === null && !configError) void loadConfig();
    if (memories === null && !memoriesError) void loadMemories();
  }, [isMain, config, configError, memories, memoriesError]);

  const socialAccounts = useMemo(
    () => (isMain ? deriveMobilePhoneSocialAccounts(config?.connectors, externalThreads) : []),
    [isMain, config?.connectors, externalThreads],
  );

  const subscriptionSources = useMemo(
    () => (isMain ? deriveMobilePhoneSubscriptionSources(config?.connectors) : []),
    [isMain, config?.connectors],
  );

  const scopeView = useMemo(
    () =>
      deriveMobileDynamicUpdates({
        assistantId,
        assistantName,
        items,
        memories,
        reminders,
        botSoulSummary,
        botMemorySummary,
      }),
    [assistantId, assistantName, items, memories, reminders, botSoulSummary, botMemorySummary],
  );

  const q = query.trim().toLowerCase();

  const filteredAccounts = useMemo(() => {
    if (!q) return socialAccounts;
    return socialAccounts.filter((a) =>
      `${a.displayName} ${a.channelLabel} ${a.accountHint ?? ""} ${a.liveLabel}`.toLowerCase().includes(q),
    );
  }, [socialAccounts, q]);

  const filteredSubSources = useMemo(() => {
    if (!q) return subscriptionSources;
    return subscriptionSources.filter((s) =>
      `${s.title} ${s.kindLabel} ${s.endpoint ?? ""} ${s.note ?? ""}`.toLowerCase().includes(q),
    );
  }, [subscriptionSources, q]);

  const filteredUpdates = useMemo(() => {
    if (!q) return scopeView.updates;
    return scopeView.updates.filter((u) =>
      `${u.title} ${u.body} ${u.why ?? ""} ${u.sourceQuote ?? ""} ${u.sourceLabel} ${u.tags.join(" ")}`
        .toLowerCase()
        .includes(q),
    );
  }, [scopeView.updates, q]);

  const handleRefresh = async () => {
    if (!isMain || refreshing) return;
    triggerCommitHaptic(reducedMotion);
    setRefreshing(true);
    try {
      await Promise.all([loadConfig(), loadMemories()]);
    } finally {
      setRefreshing(false);
    }
  };

  const hasAnyItems = (isMain ? socialAccounts.length + subscriptionSources.length : 0) + scopeView.updates.length > 0;
  const showFilterAndSearch = hasAnyItems || q.length > 0;
  const showAccounts = isMain && (sectionFilter === "all" || sectionFilter === "accounts");
  const showFeeds = sectionFilter === "all" || sectionFilter === "feeds";

  const openConnect = (mode: MobilePhoneConnectMode, platform: SocialQrPlatform | null = null) => {
    triggerCommitHaptic(reducedMotion);
    setConnectRoute({ mode, platform });
  };

  useEffect(() => {
    if (!onRegisterBackHandler) return;
    if (!connectRoute) {
      onRegisterBackHandler(null);
      return;
    }
    onRegisterBackHandler(() => {
      setConnectRoute(null);
      return true;
    });
    return () => onRegisterBackHandler(null);
  }, [connectRoute, onRegisterBackHandler]);

  if (connectRoute) {
    return (
      <View testID="phone-sources-tab" style={{ flex: 1 }}>
        <MobilePhoneSourceConnectView
          mode={connectRoute.mode}
          initialPlatform={connectRoute.platform ?? null}
          skin={skin}
          isDefaultTheme={resolvedDefault}
          isDark={resolvedDark}
          assistantId={assistantId}
          assistantName={assistantName}
          reducedMotion={reducedMotion}
          server={server}
          tokenOverride={tokenOverride}
          fetchImpl={fetchImpl}
          onBack={() => setConnectRoute(null)}
          onConnected={() => {
            void handleRefresh();
            onRefreshSocialPhone?.();
          }}
        />
      </View>
    );
  }

  const renderUpdateCard = (entry: MobilePhoneDynamicUpdate) => {
    const expanded = expandedId === entry.id;
    const iconName =
      entry.sourceKind === "reminder"
        ? "calendar-clock-outline"
        : entry.sourceKind === "briefing"
          ? "newspaper-variant-outline"
          : entry.sourceKind === "memory"
            ? "bookmark-outline"
            : "card-account-details-outline";
    return (
      <Pressable
        key={entry.id}
        testID={`phone-source-update-${entry.id}`}
        onPress={() => {
          triggerCommitHaptic(reducedMotion);
          setExpandedId((prev) => (prev === entry.id ? null : entry.id));
        }}
        style={({ pressed }) => [
          styles.updateCard,
          {
            backgroundColor: expanded ? skin.screen : skin.surfaceSoft,
            borderColor: expanded ? skin.frameBorder : skin.line,
            borderWidth: uiAccents.borderThin,
            borderBottomWidth: uiAccents.shadowBottomWidth,
            borderRightWidth: uiAccents.shadowRightWidth,
            borderBottomColor: resolvedDefault ? skin.line : skin.hardShadow,
            borderRightColor: resolvedDefault ? skin.line : skin.hardShadow,
          },
          det(pressed, 0.985),
        ]}
      >
        <View
          style={[
            styles.accentRail,
            {
              backgroundColor: entry.pinned
                ? skin.unread
                : entry.sourceKind === "briefing" || entry.sourceKind === "reminder"
                  ? skin.online
                  : resolvedDefault ? skin.line : uiAccents.activeTabBg,
            },
          ]}
        />
        <View style={{ flex: 1, minWidth: 0, gap: 5 }}>
          <View style={styles.rowBetween}>
            <View style={[styles.microPill, { backgroundColor: skin.onlineSoft, borderColor: skin.line }]}>
              <MaterialCommunityIcons name={iconName} size={11} color={skin.online} />
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 10, color: skin.online }}>{entry.sourceLabel}</Text>
            </View>
            <Text style={{ fontFamily: fonts.monoBold, fontSize: 9.5, color: skin.muted }}>
              {entry.dateLabel} · {entry.timeLabel}
            </Text>
          </View>

          <Text numberOfLines={expanded ? 4 : 1} style={{ fontFamily: fonts.bodyBold, fontSize: 13, color: skin.ink }}>
            {entry.title}
          </Text>
          <Text numberOfLines={expanded ? 12 : 2} style={{ fontSize: 12, lineHeight: 17.5, color: skin.muted }}>
            {entry.body}
          </Text>

          {expanded && entry.why ? (
            <View style={[styles.quoteBox, { backgroundColor: skin.surfaceSoft, borderColor: skin.line, borderLeftColor: skin.online }]}>
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 10, color: skin.online }}>记录缘由</Text>
              <Text style={{ fontSize: 11.5, lineHeight: 17, color: skin.ink }}>{entry.why}</Text>
            </View>
          ) : null}

          {expanded && entry.sourceQuote ? (
            <View style={[styles.quoteBox, { backgroundColor: skin.surfaceSoft, borderColor: skin.line, borderLeftColor: skin.unread }]}>
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 10, color: skin.unread }}>原话摘录</Text>
              <Text style={{ fontSize: 11.5, lineHeight: 17, color: skin.ink }}>「{entry.sourceQuote}」</Text>
            </View>
          ) : null}

          {entry.tags.length > 0 ? (
            <View style={styles.tagRow}>
              {entry.tags.map((t) => (
                <View key={t} style={[styles.tag, { backgroundColor: skin.screen, borderColor: skin.line }]}>
                  <Text style={{ fontFamily: fonts.bodySemi, fontSize: 10, color: skin.muted }}>{t}</Text>
                </View>
              ))}
            </View>
          ) : null}
        </View>
      </Pressable>
    );
  };

  return (
    <View testID="phone-sources-tab" style={{ flex: 1 }}>
      {/* Compact Source Filter + Search Header */}
      <View style={[styles.headerDeck, { backgroundColor: skin.surfaceSoft, borderBottomColor: skin.frameBorder }]}>
        <View style={styles.rowBetween}>
          <Text numberOfLines={1} style={{ flex: 1, fontFamily: fonts.bodySemi, fontSize: 11.5, color: skin.muted }}>
            {scopeView.scopeCaption}
          </Text>
          {isMain ? (
            <Pressable
              testID="phone-sources-refresh-btn"
              onPress={() => void handleRefresh()}
              disabled={refreshing}
              accessibilityRole="button"
              accessibilityLabel="刷新消息来源"
              style={({ pressed }) => [
                styles.iconKey,
                { backgroundColor: skin.screen, borderColor: skin.frameBorder, opacity: refreshing ? 0.5 : 1 },
                det(pressed, 0.94),
              ]}
            >
              <MaterialCommunityIcons name="refresh" size={14} color={skin.ink} />
            </Pressable>
          ) : null}
        </View>

        {showFilterAndSearch && isMain ? (
          <View style={styles.filterRow}>
            {(
              [
                { id: "all", label: "全部" },
                { id: "accounts", label: `外部应用 (${socialAccounts.length})` },
                { id: "feeds", label: `订阅动态 (${subscriptionSources.length + scopeView.updates.length})` },
              ] as const
            ).map((tab) => {
              const active = sectionFilter === tab.id;
              return (
                <Pressable
                  key={tab.id}
                  testID={`phone-sources-filter-${tab.id}`}
                  onPress={() => {
                    triggerCommitHaptic(reducedMotion);
                    setSectionFilter(tab.id);
                  }}
                  style={({ pressed }) => [
                    styles.filterPill,
                    {
                      backgroundColor: active ? uiAccents.activeFilterBg : skin.screen,
                      borderColor: active ? uiAccents.activeFilterBorder : skin.line,
                      borderWidth: uiAccents.borderThin,
                      borderBottomWidth: active ? uiAccents.shadowBottomWidth : uiAccents.borderThin,
                      borderRightWidth: active ? uiAccents.shadowRightWidth : uiAccents.borderThin,
                    },
                    det(pressed),
                  ]}
                >
                  <Text
                    style={{
                      fontFamily: active ? fonts.bodyBold : fonts.bodySemi,
                      fontSize: 11,
                      color: active ? uiAccents.activeFilterInk : skin.muted,
                    }}
                  >
                    {tab.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        ) : null}

        {showFilterAndSearch ? (
          <View style={[styles.searchRow, { backgroundColor: skin.screen, borderColor: resolvedDefault ? skin.line : skin.frameBorder, borderWidth: uiAccents.borderThin }]}>
            <MaterialCommunityIcons name="magnify" size={15} color={skin.muted} />
            <TextInput
              testID="phone-sources-search-input"
              value={query}
              onChangeText={setQuery}
              placeholder={isMain ? "搜索外部应用、订阅源或动态关键词…" : "搜索协作摘要…"}
              placeholderTextColor={skin.muted}
              style={{ flex: 1, fontSize: 12, color: skin.ink, paddingVertical: 5.5 }}
            />
            {query ? (
              <Pressable onPress={() => setQuery("")} hitSlop={8} accessibilityLabel="清空搜索">
                <MaterialCommunityIcons name="close-circle" size={14} color={skin.muted} />
              </Pressable>
            ) : null}
          </View>
        ) : null}
      </View>

      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 10, gap: 12 }}>
        {/* Zero-item clean onboarding layout — zero `(0)` noise, direct in-phone actions */}
        {!showFilterAndSearch ? (
          <MobilePhoneSourcesOnboarding
            isMain={isMain}
            assistantName={assistantName}
            skin={skin}
            uiAccents={uiAccents}
            reducedMotion={reducedMotion}
            memoriesError={memoriesError}
            onOpenConnect={(mode, platform) => openConnect(mode, platform ?? null)}
          />
        ) : (
          <>
        {/* Section 1: Social IM Accounts */}
        {showAccounts ? (
          <View testID="phone-sources-accounts-section" style={{ gap: 7 }}>
            <View style={styles.sectionHeaderRow}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                <MaterialCommunityIcons name="chat-processing-outline" size={14} color={skin.online} />
                <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: skin.ink }}>
                  外部应用连接 ({filteredAccounts.length})
                </Text>
              </View>
              <Pressable
                testID="phone-sources-add-app-btn"
                accessibilityRole="button"
                onPress={() => openConnect("apps", null)}
                style={({ pressed }) => [
                  styles.sectionAddBtn,
                  { backgroundColor: skin.onlineSoft, borderColor: resolvedDefault ? skin.line : skin.online, borderWidth: uiAccents.borderThin },
                  det(pressed),
                ]}
              >
                <MaterialCommunityIcons name="plus" size={12} color={skin.online} />
                <Text style={{ fontFamily: fonts.bodyBold, fontSize: 11, color: skin.online }}>添加连接</Text>
              </Pressable>
            </View>

            {filteredAccounts.length === 0 ? (
              <View style={[styles.emptyCard, { backgroundColor: skin.surfaceSoft, borderColor: skin.line }]}>
                <MaterialCommunityIcons name="cellphone-link" size={22} color={skin.online} />
                <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: skin.ink }}>
                  {q ? "没有匹配的外部应用" : "尚未接入外部应用"}
                </Text>
                <Text style={{ fontSize: 11.5, color: skin.muted, textAlign: "center", lineHeight: 17 }}>
                  已接入的飞书、微信、QQ、钉钉与企业微信消息会自动汇总到{assistantName}的手机内。
                </Text>
                {!q ? (
                  <Pressable
                    testID="phone-sources-empty-add-app-btn"
                    accessibilityRole="button"
                    onPress={() => openConnect("apps", null)}
                    style={({ pressed }) => [
                      styles.inlineCtaBtn,
                      { backgroundColor: uiAccents.actionBg, borderColor: uiAccents.actionBorder },
                      det(pressed),
                    ]}
                  >
                    <Text style={{ fontFamily: fonts.bodyBold, fontSize: 11.5, color: uiAccents.actionInk }}>接入外部应用</Text>
                  </Pressable>
                ) : null}
              </View>
            ) : (
              <View style={{ gap: 6 }}>
                {filteredAccounts.map((acct) => {
                  const statusBg =
                    acct.liveTone === "online"
                      ? uiAccents.activeTabBg
                      : acct.liveTone === "pending"
                        ? uiAccents.pendingBg
                        : acct.liveTone === "error"
                          ? uiAccents.errorBg
                          : skin.surfaceSoft;
                  const statusInk =
                    acct.liveTone === "online"
                      ? uiAccents.activeTabInk
                      : acct.liveTone === "pending"
                        ? uiAccents.pendingInk
                        : acct.liveTone === "error"
                          ? uiAccents.errorInk
                          : skin.muted;
                  return (
                    <Pressable
                      key={acct.id}
                      testID={`phone-source-account-${acct.id}`}
                      accessibilityRole="button"
                      accessibilityLabel={`筛选 ${acct.displayName} 的消息`}
                      onPress={() => {
                        triggerCommitHaptic(reducedMotion);
                        onFilterByChannel?.(acct.filterKey ?? acct.channel);
                      }}
                      style={({ pressed }) => [
                        styles.accountRow,
                        {
                          backgroundColor: pressed ? skin.surfaceSoft : skin.screen,
                          borderColor: skin.line,
                          borderWidth: uiAccents.borderThin,
                          borderBottomWidth: uiAccents.shadowBottomWidth,
                          borderRightWidth: uiAccents.shadowRightWidth,
                          borderBottomColor: resolvedDefault ? skin.line : skin.hardShadow,
                          borderRightColor: resolvedDefault ? skin.line : skin.hardShadow,
                        },
                        det(pressed, 0.985),
                      ]}
                    >
                      <View style={[styles.accountIconBox, { backgroundColor: acct.badgeColor, borderColor: resolvedDefault ? "transparent" : skin.frameBorder }]}>
                        <MaterialCommunityIcons name={acct.icon} size={17} color="#FFFFFF" />
                      </View>
                      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                          <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 13, color: skin.ink, flexShrink: 1 }}>
                            {acct.displayName}
                          </Text>
                          <View style={[styles.stateChip, { backgroundColor: statusBg, borderColor: resolvedDefault ? "transparent" : uiAccents.actionBorder }]}>
                            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 9.5, color: statusInk }}>{acct.liveLabel}</Text>
                          </View>
                        </View>
                        <Text numberOfLines={1} style={{ fontSize: 11, color: skin.muted }}>
                          {acct.channelLabel}
                          {acct.accountHint ? ` · ${acct.accountHint}` : ""}
                          {acct.liveError ? ` · ${acct.liveError}` : " · 点按筛选对应聊天"}
                        </Text>
                      </View>
                      {acct.unreadCount > 0 ? (
                        <View style={[styles.unreadBadge, { backgroundColor: uiAccents.unreadBg, borderColor: uiAccents.unreadBorder }]}>
                          <Text style={{ fontFamily: fonts.monoBold, fontSize: 10, color: uiAccents.unreadInk }}>
                            {acct.unreadCount > 99 ? "99+" : acct.unreadCount}
                          </Text>
                        </View>
                      ) : (
                        <MaterialCommunityIcons name="chevron-right" size={16} color={skin.muted} />
                      )}
                    </Pressable>
                  );
                })}
              </View>
            )}
          </View>
        ) : null}

        {/* Section 2: Message Subscription Sources & Briefings */}
        {showFeeds ? (
          <View testID="phone-sources-feeds-section" style={{ gap: 7 }}>
            <View style={styles.sectionHeaderRow}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                <MaterialCommunityIcons name="rss" size={14} color={skin.online} />
                <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: skin.ink }}>
                  {isMain ? "消息订阅与动态源" : `${assistantName}专属摘要`}
                </Text>
              </View>
              {isMain ? (
                <Pressable
                  testID="phone-sources-add-rss-btn"
                  accessibilityRole="button"
                  onPress={() => openConnect("rss", null)}
                  style={({ pressed }) => [
                    styles.sectionAddBtn,
                    { backgroundColor: skin.onlineSoft, borderColor: resolvedDefault ? skin.line : skin.online, borderWidth: uiAccents.borderThin },
                    det(pressed),
                  ]}
                >
                  <MaterialCommunityIcons name="plus" size={12} color={skin.online} />
                  <Text style={{ fontFamily: fonts.bodyBold, fontSize: 11, color: skin.online }}>添加订阅</Text>
                </Pressable>
              ) : (
                <Pressable
                  testID="phone-sources-add-app-btn"
                  accessibilityRole="button"
                  onPress={() => openConnect("apps", "feishu")}
                  style={({ pressed }) => [
                    styles.sectionAddBtn,
                    { backgroundColor: skin.onlineSoft, borderColor: resolvedDefault ? skin.line : skin.online, borderWidth: uiAccents.borderThin },
                    det(pressed),
                  ]}
                >
                  <MaterialCommunityIcons name="plus" size={12} color={skin.online} />
                  <Text style={{ fontFamily: fonts.bodyBold, fontSize: 11, color: skin.online }}>飞书接入</Text>
                </Pressable>
              )}
            </View>

            {isMain && filteredSubSources.length > 0 ? (
              <View style={{ gap: 6 }}>
                {filteredSubSources.map((src) => (
                  <View
                    key={src.id}
                    testID={`phone-source-sub-${src.id}`}
                    style={[styles.subRow, { backgroundColor: skin.screen, borderColor: skin.line }]}
                  >
                    <MaterialCommunityIcons
                      name={src.kind === "rss" ? "rss" : src.kind === "calendar" ? "calendar-outline" : "webhook"}
                      size={15}
                      color={skin.online}
                    />
                    <View style={{ flex: 1, minWidth: 0, gap: 1.5 }}>
                      <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: skin.ink }}>
                        {src.title}
                      </Text>
                      <Text numberOfLines={1} style={{ fontSize: 11, color: skin.muted }}>
                        {src.kindLabel}
                        {src.pollIntervalMin ? ` · 每 ${src.pollIntervalMin} 分钟` : ""}
                        {src.note ? ` · ${src.note}` : ""}
                      </Text>
                    </View>
                    <View
                      style={[
                        styles.stateChip,
                        {
                          backgroundColor:
                            src.liveTone === "online"
                              ? uiAccents.activeTabBg
                              : src.liveTone === "error"
                                ? uiAccents.errorBg
                                : skin.surfaceSoft,
                          borderColor: resolvedDefault ? "transparent" : uiAccents.actionBorder,
                        },
                      ]}
                    >
                      <Text
                        style={{
                          fontFamily: fonts.bodyBold,
                          fontSize: 9.5,
                          color:
                            src.liveTone === "online"
                              ? uiAccents.activeTabInk
                              : src.liveTone === "error"
                                ? uiAccents.errorInk
                                : skin.muted,
                        }}
                      >
                        {src.liveLabel}
                      </Text>
                    </View>
                  </View>
                ))}
              </View>
            ) : null}

            {memoriesError && isMain ? (
              <View style={[styles.emptyCard, { backgroundColor: skin.surfaceSoft, borderColor: skin.line }]}>
                <Text style={{ fontSize: 11.5, color: skin.muted }}>{memoriesError}</Text>
              </View>
            ) : null}

            {filteredUpdates.length === 0 && filteredSubSources.length === 0 ? (
              <View style={[styles.emptyCard, { backgroundColor: skin.surfaceSoft, borderColor: skin.line }]}>
                <MaterialCommunityIcons name="newspaper-variant-outline" size={22} color={skin.online} />
                <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: skin.ink }}>
                  {q ? "未找到匹配的订阅或动态" : isMain ? "暂无新的订阅与动态记录" : `${assistantName}暂无专属摘要`}
                </Text>
                <Text style={{ fontSize: 11.5, color: skin.muted, textAlign: "center", lineHeight: 17 }}>
                  {isMain
                    ? "今日简报、日程提醒与已开启的 RSS / 订阅信息源会自动沉淀在这里。"
                    : "为保护隐私，协作伙伴不会读取主助理的个人订阅与消息来源。"}
                </Text>
                {!q && isMain ? (
                  <Pressable
                    testID="phone-sources-empty-add-rss-btn"
                    accessibilityRole="button"
                    onPress={() => openConnect("rss", null)}
                    style={({ pressed }) => [
                      styles.inlineCtaBtn,
                      { backgroundColor: skin.screen, borderColor: skin.line, borderWidth: uiAccents.borderThin },
                      det(pressed),
                    ]}
                  >
                    <Text style={{ fontFamily: fonts.bodyBold, fontSize: 11.5, color: skin.ink }}>添加订阅源</Text>
                  </Pressable>
                ) : null}
              </View>
            ) : (
              <View style={{ gap: 7 }}>{filteredUpdates.map(renderUpdateCard)}</View>
            )}
          </View>
        ) : null}
          </>
        )}
      </ScrollView>
    </View>
  );
});

export const MobilePhoneSourcesTab = MobilePhoneJournalTab;

const styles = StyleSheet.create({
  headerDeck: { paddingHorizontal: 10, paddingVertical: 8, gap: 7, borderBottomWidth: 1.5 },
  rowBetween: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 6 },
  iconKey: { width: 26, height: 26, borderRadius: 8, borderWidth: 1.5, alignItems: "center", justifyContent: "center" },
  filterRow: { flexDirection: "row", gap: 6 },
  filterPill: { paddingHorizontal: 9, paddingVertical: 4.5, borderRadius: 8, borderWidth: 1.5 },
  searchRow: { flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 9, borderRadius: 9, borderWidth: 1.5 },
  sectionHeaderRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
  sectionAddBtn: { flexDirection: "row", alignItems: "center", gap: 3, paddingHorizontal: 8, paddingVertical: 3.5, borderRadius: 8 },
  inlineCtaBtn: { marginTop: 4, paddingHorizontal: 12, paddingVertical: 6.5, borderRadius: 8, borderWidth: 1 },
  accountRow: { flexDirection: "row", alignItems: "center", gap: 9, padding: 9, borderRadius: 11, borderWidth: 1.5, borderBottomWidth: 3, borderRightWidth: 2.5 },
  accountIconBox: { width: 34, height: 34, borderRadius: 9, borderWidth: 1.5, alignItems: "center", justifyContent: "center" },
  subRow: { flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 10, paddingVertical: 8, borderRadius: 10, borderWidth: 1 },
  stateChip: { paddingHorizontal: 6, paddingVertical: 1.5, borderRadius: 5, borderWidth: 1 },
  unreadBadge: { minWidth: 20, height: 19, borderRadius: 6, borderWidth: 1.5, paddingHorizontal: 4, alignItems: "center", justifyContent: "center" },
  updateCard: { flexDirection: "row", gap: 8, padding: 9, borderRadius: 11, borderWidth: 1.5, borderBottomWidth: 2.5, borderRightWidth: 2.5 },
  accentRail: { width: 3.5, borderRadius: 2 },
  microPill: { flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 6, paddingVertical: 1.5, borderRadius: 5, borderWidth: 1 },
  quoteBox: { padding: 7, borderRadius: 7, borderWidth: 1, borderLeftWidth: 3, gap: 2 },
  tagRow: { flexDirection: "row", flexWrap: "wrap", gap: 5 },
  tag: { paddingHorizontal: 6, paddingVertical: 1.5, borderRadius: 5, borderWidth: 1 },
  emptyCard: { paddingVertical: 18, paddingHorizontal: 14, borderRadius: 12, borderWidth: 1.5, alignItems: "center", gap: 6 },
});
