import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronRight, Loader2 } from "lucide-react";
import type { Agent, Device } from "@herdr-pocket/protocol";
import { VendorAvatar } from "../components/MascotAndVendor";
import { EmptyState, useToast } from "../components/PocketUI";
import { StatusIndicatorGlyph } from "../components/StatusIndicator";
import { buildAgentSearchTarget, dispatchPaneFind, isAgentSearchOwner, setPendingChatJump } from "../lib/paneFind";
import { getAgentByKeyIndex, relTime, settingsStore } from "../lib/store";
import { canUseChatUi, lastChange, type ListGroup } from "../shell/agentInfo";
import { splitHighlightSegments } from "../shell/fuzzySearch";
import { SpaceTileIcon } from "../shell/spaceIcon";
import {
  MOBILE_SEARCH_TIER_ORDER,
  buildMobileCachedSessionEntries,
  buildMobileSmartSearchResults,
  createMobileDeepSearchController,
  searchCachedMobileConversations,
  searchMobileRemoteHosts,
  shouldTriggerMobileDeepSearch,
  type MobileMessageSearchHit,
  type MobileMessageSource,
  type MobileSmartSearchResults,
  type MobileSpaceSearchHit,
  type MobileTitleSearchHit,
} from "./mobileSmartSearch";
import "../styles/mobile-smart-search.css";

export const MOBILE_SEARCH_PLACEHOLDER = "搜索空间、标题或消息内容...";

const GROUP_LABEL: Record<ListGroup, string> = {
  blocked: "待批准",
  working: "工作中",
  done: "已完成",
  idle: "空闲",
  offline: "离线",
};

export function resolveMobileEventKindLabel(kind: string | undefined): {
  label: string;
  tone: "user" | "assistant" | "tool" | "reasoning" | "system" | "default";
} {
  switch (kind) {
    case "user_message":
      return { label: "用户", tone: "user" };
    case "assistant_message":
      return { label: "回复", tone: "assistant" };
    case "tool_call":
    case "tool_result":
      return { label: "工具", tone: "tool" };
    case "reasoning":
      return { label: "思考", tone: "reasoning" };
    case "system":
      return { label: "系统", tone: "system" };
    default:
      return { label: "消息", tone: "default" };
  }
}

export function resolveMobileSourceLabel(source: MobileMessageSource): string {
  switch (source) {
    case "cache":
      return "缓存";
    case "live":
      return "实时";
    case "uniflo":
      return "历史";
  }
}

export function MobileHighlightedText({
  text,
  positions,
}: {
  text: string;
  positions?: readonly number[];
}) {
  if (!positions || positions.length === 0) return <>{text}</>;
  const segments = splitHighlightSegments(text, positions);
  return (
    <>
      {segments.map((seg, i) =>
        seg.match ? (
          <mark key={i} className="mp-search-hl">
            {seg.text}
          </mark>
        ) : (
          <span key={i}>{seg.text}</span>
        ),
      )}
    </>
  );
}

/**
 * Orchestrates synchronous Space/Title/Cache search + generation-fenced async
 * `palette.search` (`scope: "content"`) across online hosts.
 */
export function useMobileSmartSearch(input: {
  query: string;
  agents: readonly Agent[];
  agentsMap: Record<string, Agent[]>;
  devices: Record<string, Device>;
  hostFilter?: string | null;
}): {
  results: MobileSmartSearchResults;
  remoteLoading: boolean;
} {
  const { query, agents, agentsMap, devices, hostFilter } = input;
  const trimmed = query.trim();

  const [remoteState, setRemoteState] = useState<{
    query: string;
    hits: MobileMessageSearchHit[];
  }>({ query: "", hits: [] });
  const [remoteLoading, setRemoteLoading] = useState(false);

  const liveRef = useRef({ agentsMap, devices, hostFilter });
  liveRef.current = { agentsMap, devices, hostFilter };

  const controllerRef = useRef<ReturnType<typeof createMobileDeepSearchController> | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = createMobileDeepSearchController({
      onLoadingChange: (loading) => setRemoteLoading(loading),
      onResult: (resolvedQuery, res) => {
        setRemoteState({ query: resolvedQuery, hits: res.hits });
      },
    });
  }

  useEffect(() => {
    const ctrl = controllerRef.current!;
    if (!trimmed || !shouldTriggerMobileDeepSearch(trimmed)) {
      ctrl.cancel();
      setRemoteState({ query: "", hits: [] });
      return;
    }

    ctrl.schedule(trimmed, (q, signal) =>
      searchMobileRemoteHosts(q, {
        agentsMap: liveRef.current.agentsMap,
        devices: liveRef.current.devices,
        hostFilter: liveRef.current.hostFilter ?? null,
        signal,
      }),
    );
  }, [trimmed, hostFilter]);

  useEffect(() => {
    return () => {
      controllerRef.current?.cancel();
    };
  }, []);

  const cachedHits = useMemo(() => {
    if (!trimmed) return [];
    const entries = buildMobileCachedSessionEntries(agentsMap, devices, hostFilter ?? null);
    return searchCachedMobileConversations(trimmed, entries, agents, devices);
  }, [trimmed, agentsMap, agents, devices, hostFilter]);

  const activeRemoteHits = remoteState.query === trimmed ? remoteState.hits : [];

  const results = useMemo(
    () =>
      buildMobileSmartSearchResults({
        query: trimmed,
        agents,
        devices,
        cachedHits,
        remoteHits: activeRemoteHits,
      }),
    [trimmed, agents, devices, cachedHits, activeRemoteHits],
  );

  return { results, remoteLoading };
}

export function MobileSmartSearchPanel({
  query,
  agents,
  agentsMap,
  devices,
  hostFilter,
  multiHost,
  onSelectSpace,
  onSelectAgent,
}: {
  query: string;
  agents: readonly Agent[];
  agentsMap: Record<string, Agent[]>;
  devices: Record<string, Device>;
  hostFilter: string | null;
  multiHost: boolean;
  onSelectSpace: (spaceName: string, deviceId: string) => void;
  onSelectAgent: (key: string, tab?: "chat" | "term") => void;
}) {
  const toast = useToast();
  const dark = settingsStore.use((s) => s.theme) === "dark";
  const { results, remoteLoading } = useMobileSmartSearch({
    query,
    agents,
    agentsMap,
    devices,
    hostFilter,
  });

  const liveByKey = useMemo(() => getAgentByKeyIndex(agentsMap), [agentsMap]);

  const handleOpenTitle = (hit: MobileTitleSearchHit) => {
    onSelectAgent(hit.agent.key, canUseChatUi(hit.agent) ? "chat" : "term");
  };

  const handleOpenMessage = (hit: MobileMessageSearchHit) => {
    const target = hit.agentKey ? liveByKey.get(hit.agentKey) : undefined;
    if (hit.agentKey && target) {
      const jump = buildAgentSearchTarget(hit);
      if (!jump || !canUseChatUi(target) || !isAgentSearchOwner(jump, target)) {
        toast("无法定位原消息，可能已切换会话或缺少消息标识");
        return;
      }
      setPendingChatJump(hit.agentKey, jump);
      onSelectAgent(hit.agentKey, "chat");
      dispatchPaneFind({ action: "open", targetAgentKey: hit.agentKey, seedQuery: jump.query, targetEventId: jump.eventId });
      return;
    }
    toast(`历史会话「${hit.title || hit.sessionKey}」当前未在运行中`);
  };

  const showMessagesTier = results.messages.length > 0 || remoteLoading;
  const hasAnyVisible =
    results.spaces.length > 0 || results.titles.length > 0 || showMessagesTier;

  if (!hasAnyVisible) {
    return (
      <EmptyState
        mood="waiting"
        title="没有匹配的空间、标题或消息"
        body="换个关键词试试，支持模糊匹配、拼音首字母和会话内容检索。"
      />
    );
  }

  return (
    <div
      className="mp-smart-search"
      data-testid="mobile-smart-search"
      data-tier-order={MOBILE_SEARCH_TIER_ORDER.join(",")}
    >
      {MOBILE_SEARCH_TIER_ORDER.map((tier) => {
        if (tier === "space") {
          if (results.spaces.length === 0) return null;
          return (
            <section key="space" className="mp-search-tier" data-search-tier="space" aria-label="空间">
              <div className="mp-search-tier-head">
                <span className="mp-search-tier-title">
                  <span>空间</span>
                  <span className="mp-search-tier-count">{results.spaces.length}</span>
                </span>
              </div>
              <div className="mp-search-group">
                {results.spaces.map((hit: MobileSpaceSearchHit) => (
                  <button
                    key={hit.id}
                    type="button"
                    className="mp-search-row is-space"
                    onClick={() => onSelectSpace(hit.spaceName, hit.deviceId)}
                  >
                    <SpaceTileIcon
                      spaceKey={hit.id}
                      name={hit.spaceName}
                      blocked={hit.counts.blocked > 0}
                      size="md"
                    />
                    <div className="mp-search-row-body">
                      <div className="mp-search-row-top">
                        <span className="mp-search-row-title">
                          <MobileHighlightedText text={hit.spaceName} positions={hit.namePositions} />
                        </span>
                        <span className="mp-search-row-meta">
                          {hit.counts.blocked > 0 ? (
                            <span className="mp-search-count-pill is-blocked">
                              {hit.counts.blocked} 待批准
                            </span>
                          ) : hit.counts.working > 0 ? (
                            <span className="mp-search-count-pill">
                              {hit.counts.working} 工作中
                            </span>
                          ) : null}
                          <span className="mp-search-count-pill">{hit.count}</span>
                        </span>
                      </div>
                      {multiHost ? (
                        <div className="mp-search-row-sub">
                          <span className={`status-pip${hit.online ? " ok" : ""}`} />
                          <span className="truncate">{hit.deviceName}</span>
                        </div>
                      ) : null}
                    </div>
                    <ChevronRight size={15} className="mp-search-chevron" />
                  </button>
                ))}
              </div>
            </section>
          );
        }

        if (tier === "title") {
          if (results.titles.length === 0) return null;
          return (
            <section key="title" className="mp-search-tier" data-search-tier="title" aria-label="标题">
              <div className="mp-search-tier-head">
                <span className="mp-search-tier-title">
                  <span>标题</span>
                  <span className="mp-search-tier-count">{results.titles.length}</span>
                </span>
              </div>
              <div className="mp-search-group">
                {results.titles.map((hit: MobileTitleSearchHit) => (
                  <button
                    key={hit.id}
                    type="button"
                    className="mp-search-row is-title"
                    onClick={() => handleOpenTitle(hit)}
                  >
                    <VendorAvatar harness={hit.agent.harness} isShell={Boolean(hit.agent.isShell)} dark={dark} size={32} />
                    <div className="mp-search-row-body">
                      <div className="mp-search-row-top">
                        <span className="mp-search-row-title">
                          <MobileHighlightedText text={hit.title} positions={hit.titlePositions} />
                        </span>
                        <span className={`mp-search-status-chip is-${hit.group}`}>
                          <StatusIndicatorGlyph kind={hit.group} size="sm" compact decorative />
                          <span>{GROUP_LABEL[hit.group]}</span>
                        </span>
                      </div>
                      <div className="mp-search-row-sub">
                        {hit.spaceName ? (
                          <span className="mp-search-space-chip truncate">
                            <MobileHighlightedText
                              text={hit.spaceName}
                              positions={hit.spacePositions}
                            />
                          </span>
                        ) : null}
                        {multiHost ? <span className="truncate">{hit.deviceName}</span> : null}
                        <span className="num" style={{ marginLeft: "auto" }}>
                          {relTime(lastChange(hit.agent))}
                        </span>
                      </div>
                    </div>
                  </button>
                ))}
              </div>
            </section>
          );
        }

        if (!showMessagesTier) return null;
        return (
          <section key="message" className="mp-search-tier" data-search-tier="message" aria-label="消息内容">
            <div className="mp-search-tier-head">
              <span className="mp-search-tier-title">
                <span>消息内容</span>
                <span className="mp-search-tier-count">{results.messages.length}</span>
              </span>
              {remoteLoading ? (
                <span className="mp-search-loading-pill">
                  <Loader2 size={11} className="mp-search-spin" />
                  <span>正在检索电脑历史…</span>
                </span>
              ) : null}
            </div>
            <div className="mp-search-group">
              {results.messages.length === 0 ? (
                <div className="mp-search-loading-row">
                  <Loader2 size={14} className="mp-search-spin" />
                  <span>正在检索对话消息与历史会话…</span>
                </div>
              ) : (
                results.messages.map((hit: MobileMessageSearchHit) => {
                  const kindMeta = resolveMobileEventKindLabel(hit.eventKind);
                  const sourceLabel = resolveMobileSourceLabel(hit.source);
                  return (
                    <button
                      key={hit.id}
                      type="button"
                      className="mp-search-row is-message"
                      onClick={() => handleOpenMessage(hit)}
                    >
                      <VendorAvatar
                        harness={hit.harness}
                        isShell={Boolean(hit.agentKey && liveByKey.get(hit.agentKey)?.isShell)}
                        dark={dark}
                        size={30}
                      />
                      <div className="mp-search-row-body">
                        <div className="mp-search-row-top">
                          <span className="mp-search-row-title">
                            <MobileHighlightedText text={hit.title} positions={hit.titlePositions} />
                          </span>
                          <span className="mp-search-badges">
                            <span className={`mp-search-kind-badge is-${kindMeta.tone}`}>
                              {kindMeta.label}
                            </span>
                            <span className={`mp-search-source-badge is-${hit.source}`}>
                              {sourceLabel}
                            </span>
                          </span>
                        </div>
                        <div className="mp-search-snippet">
                          <MobileHighlightedText
                            text={hit.snippet}
                            positions={hit.snippetPositions}
                          />
                        </div>
                        <div className="mp-search-row-sub">
                          {hit.spaceName ? (
                            <span className="mp-search-space-chip truncate">{hit.spaceName}</span>
                          ) : null}
                          {multiHost ? <span className="truncate">{hit.deviceName}</span> : null}
                          {hit.ts ? (
                            <span className="num" style={{ marginLeft: "auto" }}>
                              {relTime(hit.ts)}
                            </span>
                          ) : null}
                        </div>
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          </section>
        );
      })}
    </div>
  );
}
