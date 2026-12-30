/**
 * Desktop-grade intelligent Mobile Search results UI + hook (`useMobileSmartSearch`).
 *
 * Strictly renders results in 3-tier priority order:
 *   1. 空间 (`spaces`)
 *   2. 标题 (`titles`)
 *   3. 消息内容 (`messages`, instant cached `session.events` + `agent.preview` + async `palette.search`)
 *
 * Design rules:
 * - Zero emojis, zero bright-green dots (`p.mint`), crisp monochrome/warm-ink editorial craft.
 * - Uses `SpaceBadge`, `HarnessAvatar`, and `StatusIndicatorGlyph` (respecting active status skin).
 * - Always dismisses keyboard (`Keyboard.dismiss()`) before navigating or filtering on tap.
 */
import { memo, useEffect, useMemo, useState } from "react";
import { ActivityIndicator, Keyboard, Pressable, ScrollView, StyleSheet, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { useQueryClient } from "@tanstack/react-query";
import { buildAgentSearchTarget, isAgentSearchOwner, type AgentSearchTarget, type Agent, type AgentStatus, type ConvEvent, type Device } from "@herdr-pocket/protocol";
import {
  MOBILE_SEARCH_CONFIG,
  buildMobileSmartSearchResults,
  createMobileDeepSearchController,
  formatMobileSearchEventKindLabel,
  formatMobileSearchSourceLabel,
  searchCachedMobileConversations,
  shouldRunMobileDeepSearch,
  splitHighlightSegments,
  type CachedMobileSessionEntry,
  type MobileDeepSearchTargetHost,
  type MobileMessageSearchHit,
  type MobileSmartSearchResults as SmartSearchBundle,
  type MobileSpaceSearchHit,
  type MobileTitleSearchHit,
  type RemotePaletteContentHitLike,
} from "../lib/mobileSmartSearch";
import { agentSpace, agentTitle, canUseMobileChatUi, relTime } from "../lib/format";
import { harnessLook } from "../lib/harness";
import { shouldBuildSmartSearchIndex } from "../lib/mobileRenderStability";
import { call } from "../lib/relay";
import { getCachedMobileSessionEvents } from "../lib/mobileSessionEventsCache";
import { usePalette } from "../theme/theme";
import { effectiveAgentStatus, fonts, radius, space } from "../theme/tokens";
import { SpaceBadge } from "./agents";
import { MobileQuietSessionEmpty, MobileStatusCornerBadge } from "./MobileSessionRow";
import { resolveMobileAgentStatusKey } from "../lib/mobileUiHelpers";
import { StatusIndicatorGlyph, type StatusIndicatorGlyphState } from "./StatusIndicatorGlyph";
import { EmptyState, HarnessAvatar } from "./ui";

const EMPTY_REMOTE_HITS: readonly RemotePaletteContentHitLike[] = [];
const EMPTY_AGENT_LOOKUP = new Map<string, Agent>();
const EMPTY_DEVICE_NAMES: Record<string, string | undefined> = {};
const EMPTY_SMART_SEARCH_INDEX = {
  agentByKey: EMPTY_AGENT_LOOKUP,
  agentBySessionKey: EMPTY_AGENT_LOOKUP,
  deviceNameById: EMPTY_DEVICE_NAMES,
};
const SEARCH_ROW_MIN_HEIGHT = 54;
const SEARCH_SECTION_GAP = 14;
const SEARCH_HIGHLIGHT_RADIUS = 3;

interface CachedEventsPageShape {
  sessionKey?: string | null;
  events?: ConvEvent[];
}

export interface UseMobileSmartSearchParams {
  query: string;
  /** Agents already filtered by `showShells`, `hostFilter`, `activeSpace`, and `statusFilter`. */
  agents: readonly Agent[];
  devices: Readonly<Record<string, Device | undefined>>;
  hosts: readonly Device[];
  hostFilter: string | null;
  activeSpace: string | null;
  statusFilter: AgentStatus | null;
  isOnline: (agent: Agent) => boolean;
}

export interface UseMobileSmartSearchReturn {
  results: SmartSearchBundle;
  deepLoading: boolean;
  deepError: string | null;
  agentByKey: Map<string, Agent>;
  agentBySessionKey: Map<string, Agent>;
}

export function useMobileSmartSearch({
  query,
  agents,
  devices,
  hosts,
  hostFilter,
  activeSpace,
  statusFilter,
  isOnline,
}: UseMobileSmartSearchParams): UseMobileSmartSearchReturn {
  const qc = useQueryClient();
  const trimmed = query.trim();
  const indexActive = shouldBuildSmartSearchIndex(trimmed);

  const { agentByKey, agentBySessionKey, deviceNameById } = useMemo(() => {
    if (!indexActive) return EMPTY_SMART_SEARCH_INDEX;
    const byKey = new Map<string, Agent>();
    const bySess = new Map<string, Agent>();
    for (let i = 0; i < agents.length; i++) {
      const a = agents[i]!;
      byKey.set(a.key, a);
      if (a.sessionKey) bySess.set(`${a.deviceId}:${a.sessionKey}`, a);
    }
    const names: Record<string, string | undefined> = {};
    for (const [id, d] of Object.entries(devices)) {
      if (d?.name) names[id] = d.name;
    }
    return { agentByKey: byKey, agentBySessionKey: bySess, deviceNameById: names };
  }, [agents, devices, indexActive]);

  // Stage 1: Synchronous (<2ms, 0 RPC) cached conversation + agent.preview search
  const cachedHits = useMemo<MobileMessageSearchHit[]>(() => {
    if (!trimmed) return [];
    const rawCached = qc.getQueriesData<CachedEventsPageShape>({ queryKey: ["session.events"] });
    const bySession = new Map<string, CachedMobileSessionEntry>();

    for (let i = 0; i < rawCached.length; i++) {
      const [qKey, data] = rawCached[i]!;
      if (!data || !Array.isArray(data.events) || data.events.length === 0) continue;
      const keyAgentId = typeof qKey[1] === "string" ? qKey[1] : undefined;
      if (!keyAgentId || qKey[2]) continue; // A subagent transcript has a different owner.
      const agent = agentByKey.get(keyAgentId);
      if (!agent) continue;

      const sessionKey =
        (typeof data.sessionKey === "string" && data.sessionKey) ||
        (typeof qKey[3] === "string" && qKey[3]) || agent.sessionKey;
      if (!sessionKey || sessionKey !== agent.sessionKey) continue;
      const existing = bySession.get(`${agent.deviceId}:${sessionKey}`);
      if (existing && existing.events.length >= data.events.length) continue;

      bySession.set(`${agent.deviceId}:${sessionKey}`, {
        agentKey: agent.key,
        deviceId: agent.deviceId,
        deviceName: deviceNameById[agent.deviceId],
        sessionKey,
        harness: agent.harness,
        title: agentTitle(agent),
        spaceName: agentSpace(agent),
        cwd: agent.cwd,
        events: data.events,
      });
    }

    // Include recent streamed/older pages not present in the initial React Query snapshot.
    for (const agent of agents) {
      if (!agent.sessionKey) continue;
      const cached = getCachedMobileSessionEvents(agent.key, undefined, agent.sessionKey);
      if (!cached || cached.sessionKey !== agent.sessionKey || !cached.events.length) continue;
      const key = `${agent.deviceId}:${agent.sessionKey}`;
      if ((bySession.get(key)?.events.length ?? 0) > cached.events.length) continue;
      bySession.set(key, {
        agentKey: agent.key, deviceId: agent.deviceId, deviceName: deviceNameById[agent.deviceId],
        sessionKey: agent.sessionKey, harness: agent.harness, title: agentTitle(agent),
        spaceName: agentSpace(agent), cwd: agent.cwd, events: cached.events,
      });
    }

    return searchCachedMobileConversations(
      trimmed,
      [...bySession.values()],
      agents,
      MOBILE_SEARCH_CONFIG.MAX_MESSAGE_RESULTS,
      deviceNameById,
    );
  }, [agents, agentByKey, deviceNameById, qc, trimmed]);

  // Online target hosts for Stage 2 parallel `palette.search` (keyed by primitive string to avoid snapshot churn)
  const scopeRestricted = Boolean(activeSpace || statusFilter);
  const targetHostKey = useMemo(() => {
    const onlineHosts = hosts.filter((h) => h.online && (!hostFilter || h.id === hostFilter));
    if (!scopeRestricted) {
      return onlineHosts.map((h) => `${h.id}\u0000${h.name}\u0000*`).join("\u0001");
    }
    const keysByHost = new Map<string, string[]>();
    for (let i = 0; i < agents.length; i++) {
      const a = agents[i]!;
      const list = keysByHost.get(a.deviceId) ?? [];
      list.push(a.key);
      keysByHost.set(a.deviceId, list);
    }
    const parts: string[] = [];
    for (let i = 0; i < onlineHosts.length; i++) {
      const h = onlineHosts[i]!;
      const keys = keysByHost.get(h.id);
      if (keys && keys.length > 0) {
        parts.push(`${h.id}\u0000${h.name}\u0000${keys.slice().sort().join(",")}`);
      }
    }
    return parts.join("\u0001");
  }, [agents, hostFilter, hosts, scopeRestricted]);

  const targetHosts = useMemo<MobileDeepSearchTargetHost[]>(() => {
    if (!targetHostKey) return [];
    return targetHostKey.split("\u0001").map((entry) => {
      const [id = "", name = "", rawKeys = "*"] = entry.split("\u0000");
      return rawKeys === "*" || !rawKeys
        ? { id, name }
        : { id, name, agentKeys: rawKeys.split(",") };
    });
  }, [targetHostKey]);

  const searchSignature = useMemo(() => {
    if (!trimmed) return "";
    return `${trimmed}|${hostFilter ?? "*"}|${activeSpace ?? "*"}|${statusFilter ?? "*"}|${targetHostKey}`;
  }, [activeSpace, hostFilter, statusFilter, targetHostKey, trimmed]);

  const shouldDeep = Boolean(trimmed && targetHosts.length > 0 && shouldRunMobileDeepSearch(trimmed));

  const controller = useMemo(
    () =>
      createMobileDeepSearchController({
        searchHost: (hostId, params) => call(hostId, "palette.search", params),
      }),
    [],
  );

  const [deepState, setDeepState] = useState<{
    signature: string;
    hits: readonly RemotePaletteContentHitLike[];
    error: string | null;
  }>({
    signature: "",
    hits: EMPTY_REMOTE_HITS,
    error: null,
  });

  useEffect(() => {
    if (!shouldDeep) {
      controller.cancel();
      return;
    }
    const sig = searchSignature;
    controller.schedule(trimmed, targetHosts, (next) => {
      if (next.loading) return;
      setDeepState({
        signature: sig,
        hits: next.hits,
        error: next.error,
      });
    });
    return () => {
      controller.cancel();
    };
  }, [controller, searchSignature, shouldDeep, targetHosts, trimmed]);

  const isCurrentDeep = deepState.signature === searchSignature;
  const activeRemoteHits = shouldDeep && isCurrentDeep ? deepState.hits : EMPTY_REMOTE_HITS;
  const deepLoading = shouldDeep && !isCurrentDeep;
  const deepError = shouldDeep && isCurrentDeep ? deepState.error : null;

  const results = useMemo(
    () =>
      buildMobileSmartSearchResults({
        query: trimmed,
        agents,
        devices,
        isOnline,
        cachedHits,
        remoteHits: activeRemoteHits,
      }),
    [activeRemoteHits, agents, cachedHits, devices, isOnline, trimmed],
  );

  return {
    results,
    deepLoading,
    deepError,
    agentByKey,
    agentBySessionKey,
  };
}

const HighlightedText = memo(function HighlightedText({
  text,
  positions,
  numberOfLines,
  style,
}: {
  text: string;
  positions?: readonly number[];
  numberOfLines?: number;
  style?: object;
}) {
  const p = usePalette();
  const segments = useMemo(() => splitHighlightSegments(text, positions), [positions, text]);
  return (
    <Text numberOfLines={numberOfLines} style={style}>
      {segments.map((seg, idx) =>
        seg.match ? (
          <Text
            key={idx}
            style={{
              backgroundColor: p.accentContainer,
              color: p.accentText,
              fontFamily: fonts.bodyBold,
              borderRadius: SEARCH_HIGHLIGHT_RADIUS,
            }}
          >
            {seg.text}
          </Text>
        ) : (
          seg.text
        ),
      )}
    </Text>
  );
});

function resolveGlyphStateForTitle(agent: Agent, online: boolean): StatusIndicatorGlyphState {
  if (!online) return "offline";
  if (agent.errored) return "error";
  const st = effectiveAgentStatus(agent);
  if (st === "blocked" || st === "working" || st === "done") return st;
  return "idle";
}

function SectionHeading({
  title,
  count,
  trailing,
}: {
  title: string;
  count: number;
  trailing?: React.ReactNode;
}) {
  const p = usePalette();
  return (
    <View
      accessibilityRole="header"
      style={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        paddingHorizontal: 2,
        paddingBottom: 6,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12.5, color: p.muted, letterSpacing: 0.2 }}>
          {title}
        </Text>
        <Text style={{ fontFamily: fonts.mono, fontSize: 11.5, color: p.faint }}>{count}</Text>
      </View>
      {trailing}
    </View>
  );
}

export interface MobileSmartSearchResultsProps {
  results: SmartSearchBundle;
  deepLoading: boolean;
  deepError?: string | null;
  agentByKey: ReadonlyMap<string, Agent>;
  agentBySessionKey: ReadonlyMap<string, Agent>;
  multiHost: boolean;
  /** True for Classic `agents.tsx` (owns its own `ScrollView`); false inside V3 `FlatList`. */
  scrollable?: boolean;
  padLeft?: number;
  padRight?: number;
  bottomPad?: number;
  /** Optional viewport inset (`marginBottom`) so scrollable search stops cleanly above floating tab bars. */
  viewportBottomInset?: number;
  /** Character-free V3 editorial chrome: geometric status mark + quiet empty state. */
  characterFree?: boolean;
  onSelectSpace: (spaceName: string, deviceId: string) => void;
  onOpenAgent: (agent: Agent) => void;
  onOpenMessageAgent: (agent: Agent, search: AgentSearchTarget) => void;
  onArchivedHit: (hit: MobileMessageSearchHit, reason?: string) => void;
}

export const MobileSmartSearchResults = memo(function MobileSmartSearchResults({
  results,
  deepLoading,
  deepError,
  agentByKey,
  agentBySessionKey,
  multiHost,
  scrollable = false,
  padLeft = 0,
  padRight = 0,
  bottomPad = space.xxl,
  viewportBottomInset = 0,
  characterFree = false,
  onSelectSpace,
  onOpenAgent,
  onOpenMessageAgent,
  onArchivedHit,
}: MobileSmartSearchResultsProps) {
  const p = usePalette();

  const renderSpaceRow = (hit: MobileSpaceSearchHit, idx: number) => (
    <Pressable
      key={hit.id}
      accessibilityRole="button"
      accessibilityLabel={`空间 ${hit.spaceName}，${hit.count} 个 Agent`}
      onPress={() => {
        Keyboard.dismiss();
        onSelectSpace(hit.spaceName, hit.deviceId);
      }}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        minHeight: SEARCH_ROW_MIN_HEIGHT,
        paddingHorizontal: 12,
        paddingVertical: 10,
        borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
        borderTopColor: p.divider,
        backgroundColor: pressed ? p.surface2 : "transparent",
        opacity: hit.online ? 1 : 0.68,
      })}
    >
      <SpaceBadge name={hit.spaceName} size={24} />
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <HighlightedText
          text={hit.spaceName}
          positions={hit.namePositions}
          numberOfLines={1}
          style={{ fontFamily: fonts.bodyBold, fontSize: 14.5, color: p.ink }}
        />
        <Text numberOfLines={1} style={{ fontSize: 12, color: p.muted }}>
          {[multiHost ? hit.deviceName : null, `${hit.count} 个 Agent`, hit.online ? null : "离线"]
            .filter(Boolean)
            .join(" · ")}
        </Text>
      </View>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0 }}>
        {hit.counts.blocked > 0 ? (
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 3,
              backgroundColor: p.surface2,
              borderRadius: radius.pill,
              paddingHorizontal: 6,
              paddingVertical: 2,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: p.divider,
            }}
          >
            <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: p.almaDotBlocked }} />
            <Text style={{ fontFamily: fonts.monoBold, fontSize: 11, color: p.almaBlockedText }}>{hit.counts.blocked}</Text>
          </View>
        ) : null}
        {hit.counts.working > 0 ? (
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 3,
              backgroundColor: p.surface2,
              borderRadius: radius.pill,
              paddingHorizontal: 6,
              paddingVertical: 2,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: p.divider,
            }}
          >
            <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: p.almaDotWorking }} />
            <Text style={{ fontFamily: fonts.monoBold, fontSize: 11, color: p.almaWorkingText }}>{hit.counts.working}</Text>
          </View>
        ) : null}
        <MaterialCommunityIcons name="chevron-right" size={16} color={p.faint} />
      </View>
    </Pressable>
  );

  const renderTitleRow = (hit: MobileTitleSearchHit, idx: number) => {
    const glyphState = resolveGlyphStateForTitle(hit.agent, hit.online);
    const harnessLabel = harnessLook(hit.agent.harness, hit.agent.isShell).label;
    const metaTail = [harnessLabel, multiHost ? hit.deviceName : null].filter(Boolean).join(" · ");
    return (
      <Pressable
        key={hit.id}
        accessibilityRole="button"
        accessibilityLabel={`${hit.title}，${harnessLabel}`}
        onPress={() => {
          Keyboard.dismiss();
          onOpenAgent(hit.agent);
        }}
        style={({ pressed }) => ({
          flexDirection: "row",
          alignItems: "center",
          gap: 10,
          minHeight: SEARCH_ROW_MIN_HEIGHT,
          paddingHorizontal: 12,
          paddingVertical: 10,
          borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
          borderTopColor: p.divider,
          backgroundColor: pressed ? p.surface2 : "transparent",
          opacity: hit.online ? 1 : 0.68,
        })}
      >
        <View style={{ width: 32, height: 32, flexShrink: 0, position: "relative", alignItems: "center", justifyContent: "center" }}>
          <HarnessAvatar harness={hit.agent.harness} isShell={hit.agent.isShell} dim={!hit.online} size={32} />
          <MobileStatusCornerBadge status={resolveMobileAgentStatusKey(hit.agent, hit.online)} palette={p} />
        </View>
        <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, minWidth: 0 }}>
            <HighlightedText
              text={hit.title}
              positions={hit.titlePositions}
              numberOfLines={1}
              style={{ flex: 1, minWidth: 0, fontFamily: fonts.bodyBold, fontSize: 14.5, color: hit.online ? p.ink : p.muted }}
            />
            <View style={{ flexShrink: 0, flexDirection: "row", alignItems: "center", gap: 4 }}>
              <StatusIndicatorGlyph state={glyphState} compact size={14} />
              <MaterialCommunityIcons name="chevron-right" size={15} color={p.faint} />
            </View>
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, minWidth: 0 }}>
            <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 4 }}>
              {hit.spaceName ? (
                <HighlightedText
                  text={hit.spaceName}
                  positions={hit.spacePositions}
                  numberOfLines={1}
                  style={{ fontSize: 12, color: p.muted, flexShrink: 1 }}
                />
              ) : null}
              {metaTail ? (
                <Text numberOfLines={1} style={{ fontSize: 12, color: p.faint, flexShrink: 1 }}>
                  {hit.spaceName ? `· ${metaTail}` : metaTail}
                </Text>
              ) : null}
            </View>
            <Text numberOfLines={1} style={{ flexShrink: 0, fontFamily: fonts.mono, fontSize: 11, color: p.faint }}>
              {relTime(hit.agent.statusSince ?? hit.agent.updatedAt)}
            </Text>
          </View>
        </View>
      </Pressable>
    );
  };

  const renderMessageRow = (hit: MobileMessageSearchHit, idx: number) => {
    const liveAgent =
      (hit.agentKey ? agentByKey.get(hit.agentKey) : undefined) ??
      agentBySessionKey.get(`${hit.deviceId}:${hit.sessionKey}`);
    const kindLabel = formatMobileSearchEventKindLabel(hit.eventKind);
    const sourceLabel = formatMobileSearchSourceLabel(hit.source);
    const metaLine = [hit.spaceName, multiHost ? hit.deviceName : null, !liveAgent ? "历史归档" : null]
      .filter(Boolean)
      .join(" · ");

    return (
      <Pressable
        key={hit.id}
        accessibilityRole="button"
        accessibilityLabel={`消息 ${hit.title}，${kindLabel}，${hit.snippet}`}
        onPress={() => {
          Keyboard.dismiss();
          const jump = buildAgentSearchTarget(hit);
          if (liveAgent && jump && canUseMobileChatUi(liveAgent) && isAgentSearchOwner(jump, liveAgent)) {
            onOpenMessageAgent(liveAgent, jump);
          } else {
            onArchivedHit(hit, liveAgent ? "无法定位原消息，可能已切换会话或缺少消息标识" : undefined);
          }
        }}
        style={({ pressed }) => ({
          paddingHorizontal: 12,
          paddingVertical: 10,
          gap: 5,
          borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
          borderTopColor: p.divider,
          backgroundColor: pressed ? p.surface2 : "transparent",
          opacity: liveAgent ? 1 : 0.84,
        })}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, minWidth: 0 }}>
          <HarnessAvatar harness={hit.harness} isShell={false} dim={!liveAgent} size={20} />
          <HighlightedText
            text={hit.title}
            positions={hit.titlePositions}
            numberOfLines={1}
            style={{ flex: 1, minWidth: 0, fontFamily: fonts.bodySemi, fontSize: 13.5, color: p.ink }}
          />
          <View
            style={{
              paddingHorizontal: 6,
              paddingVertical: 1,
              borderRadius: radius.pill,
              backgroundColor: p.surface2,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: p.divider,
            }}
          >
            <Text style={{ fontFamily: fonts.bodySemi, fontSize: 10.5, color: p.muted }}>{kindLabel}</Text>
          </View>
          <View
            style={{
              paddingHorizontal: 6,
              paddingVertical: 1,
              borderRadius: radius.pill,
              backgroundColor: p.surface2,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: p.divider,
            }}
          >
            <Text style={{ fontFamily: fonts.bodySemi, fontSize: 10.5, color: p.faint }}>{sourceLabel}</Text>
          </View>
        </View>
        <HighlightedText
          text={hit.snippet}
          positions={hit.snippetPositions}
          numberOfLines={2}
          style={{ fontSize: 13, lineHeight: 19, color: p.ink }}
        />
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, fontSize: 11.5, color: p.faint }}>
            {metaLine || harnessLook(hit.harness, false).label}
          </Text>
          {hit.ts ? (
            <Text style={{ flexShrink: 0, fontFamily: fonts.mono, fontSize: 11, color: p.faint }}>
              {relTime(hit.ts)}
            </Text>
          ) : null}
        </View>
      </Pressable>
    );
  };

  const hasAny = results.spaces.length > 0 || results.titles.length > 0 || results.messages.length > 0;
  const showMessagesSection = results.messages.length > 0 || deepLoading || Boolean(deepError);

  const content = (
    <View style={{ gap: SEARCH_SECTION_GAP }}>
      {/* Tier 1: 空间 */}
      {results.spaces.length > 0 ? (
        <View>
          <SectionHeading title="空间" count={results.spaces.length} />
          <View
            style={{
              backgroundColor: p.surface,
              borderRadius: radius.md,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: p.divider,
              overflow: "hidden",
            }}
          >
            {results.spaces.map((hit, idx) => renderSpaceRow(hit, idx))}
          </View>
        </View>
      ) : null}

      {/* Tier 2: 标题 */}
      {results.titles.length > 0 ? (
        <View>
          <SectionHeading title="标题" count={results.titles.length} />
          <View
            style={{
              backgroundColor: p.surface,
              borderRadius: radius.md,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: p.divider,
              overflow: "hidden",
            }}
          >
            {results.titles.map((hit, idx) => renderTitleRow(hit, idx))}
          </View>
        </View>
      ) : null}

      {/* Tier 3: 消息内容 */}
      {showMessagesSection ? (
        <View>
          <SectionHeading
            title="消息内容"
            count={results.messages.length}
            trailing={
              deepLoading ? (
                <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                  <ActivityIndicator size="small" color={p.muted} />
                  <Text style={{ fontSize: 11.5, color: p.faint }}>搜索消息中...</Text>
                </View>
              ) : null
            }
          />
          {results.messages.length > 0 ? (
            <View
              style={{
                backgroundColor: p.surface,
                borderRadius: radius.md,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: p.divider,
                overflow: "hidden",
              }}
            >
              {results.messages.map((hit, idx) => renderMessageRow(hit, idx))}
            </View>
          ) : deepError ? (
            <View
              style={{
                paddingHorizontal: space.md,
                paddingVertical: space.sm,
                borderRadius: radius.md,
                backgroundColor: p.surface,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: p.divider,
              }}
            >
              <Text style={{ fontSize: 12.5, color: p.muted }}>{deepError}</Text>
            </View>
          ) : (
            <View
              style={{
                paddingHorizontal: space.md,
                paddingVertical: space.md,
                borderRadius: radius.md,
                backgroundColor: p.surface,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: p.divider,
                flexDirection: "row",
                alignItems: "center",
                gap: 8,
              }}
            >
              <ActivityIndicator size="small" color={p.muted} />
              <Text style={{ fontSize: 12.5, color: p.muted }}>正在检索会话消息记录...</Text>
            </View>
          )}
        </View>
      ) : null}

      {!hasAny && !deepLoading && !deepError ? (
        characterFree ? (
          <MobileQuietSessionEmpty
            palette={p}
            icon="magnify"
            title="没有找到匹配项"
            body="试试空间名、Agent 标题、拼音首字母或对话里的关键词。"
          />
        ) : (
          <EmptyState
            mood="sleepy"
            title="没有找到匹配项"
            body="试试空间名、Agent 标题、拼音首字母或对话里的关键词。"
          />
        )
      ) : null}
    </View>
  );

  if (!scrollable) return content;

  return (
    <ScrollView
      style={{ flex: 1, marginBottom: viewportBottomInset }}
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={{
        paddingLeft: padLeft,
        paddingRight: padRight,
        paddingTop: space.xs,
        paddingBottom: bottomPad,
      }}
    >
      {content}
    </ScrollView>
  );
});
