import { useCallback, useEffect, useState } from "react";
import { Layers, Sparkles } from "lucide-react";
import {
  browserPanelHibernation,
  cleanupIdleAndExcessBrowserTabs,
  planDuplicateTabCleanupIds,
  refreshBrowserPanelGovernanceSnapshot,
  useBrowserPanelGovernance,
} from "../lib/browserPanelHibernation";
import { browserSpacesStore, closeBrowserTab } from "../lib/browserSpaces";
import { PocketButton } from "./PocketUI";

export interface BrowserSpaceGovernanceBarProps {
  /** Scope to a single browser space (subtabs bar) or omit for global governance (Hub header). */
  spaceId?: string;
  compact?: boolean;
  onCleaned?: (summaryText: string) => void;
}

/**
 * Displays live open/hibernated native browser panel counts and provides a 1-click
 * reversible idle/duplicate cleanup action conforming to `docs/design/ui-component-rules.md`.
 */
export function BrowserSpaceGovernanceBar({
  spaceId,
  compact = false,
  onCleaned,
}: BrowserSpaceGovernanceBarProps) {
  const spacesState = browserSpacesStore.use((s) => s.spaces);
  const gov = useBrowserPanelGovernance();
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    refreshBrowserPanelGovernanceSnapshot(spacesState);
  }, [spacesState]);

  const targetSpaces = spaceId ? spacesState.filter((sp) => sp.id === spaceId) : spacesState;
  let totalTabs = 0;
  let duplicateTabs = 0;
  let openCount = 0;
  let hibernatedCount = 0;
  for (const sp of targetSpaces) {
    totalTabs += sp.tabs.length;
    duplicateTabs += planDuplicateTabCleanupIds(sp.tabs, sp.activeTabId).length;
    const perSpace = gov.bySpaceId[sp.id];
    if (perSpace) {
      openCount += perSpace.openCount;
      hibernatedCount += perSpace.hibernatedCount;
    }
  }
  const cleanableIdleCount = browserPanelHibernation.planManualIdleEvictions(spaceId).length;
  const canClean = cleanableIdleCount > 0 || duplicateTabs > 0;

  const handleCleanup = useCallback(async () => {
    if (busy) return;
    setBusy(true);
    try {
      const currentSpaces = browserSpacesStore.get().spaces;
      const res = await cleanupIdleAndExcessBrowserTabs({
        spaceId,
        spaces: currentSpaces,
        closeSpaceTab: (sid, tid) => closeBrowserTab(sid, tid),
      });
      const parts: string[] = [];
      if (res.hibernatedCount > 0) parts.push(`休眠 ${res.hibernatedCount} 个后台页`);
      if (res.deduplicatedCount > 0) parts.push(`去重 ${res.deduplicatedCount} 个重复页`);
      if (res.orphansClosedCount > 0) parts.push(`回收 ${res.orphansClosedCount} 个残留页`);
      const text = parts.length > 0 ? `已${parts.join("，")}（点击标签可随时恢复）` : "当前无多余或空闲浏览器页";
      onCleaned?.(text);
    } finally {
      setBusy(false);
    }
  }, [busy, onCleaned, spaceId]);

  if (totalTabs === 0 && gov.activeLiveCount === 0 && gov.hibernatedCount === 0) {
    return null;
  }

  const badgeText =
    hibernatedCount > 0
      ? `活跃 ${openCount} · 休眠 ${hibernatedCount}`
      : openCount > 0
        ? `活跃 ${openCount}/${totalTabs}`
        : `${totalTabs} 页`;

  return (
    <div
      className={`browser-gov-bar${compact ? " is-compact" : ""}`}
      data-testid="browser-space-governance-bar"
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: "6px",
        minWidth: 0,
        flexShrink: 0,
      }}
    >
      <span
        className="browser-gov-pill mono truncate"
        data-testid="browser-space-governance-count"
        title={`共 ${totalTabs} 个标签页，活跃 ${openCount}，已休眠 ${hibernatedCount}${duplicateTabs > 0 ? `，重复 ${duplicateTabs}` : ""}`}
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: "4px",
          padding: compact ? "2px 7px" : "3px 8px",
          borderRadius: "999px",
          border: "1px solid var(--divider)",
          background: "var(--surface-2)",
          color: "var(--muted)",
          fontSize: "calc(11px * var(--ts, 1))",
          lineHeight: 1.3,
          minWidth: 0,
        }}
      >
        <Layers size={11} aria-hidden="true" />
        <span className="truncate">{badgeText}</span>
      </span>
      {canClean ? (
        <PocketButton
          size="sm"
          variant="soft"
          disabled={busy}
          data-testid="browser-space-cleanup-btn"
          title="休眠空闲后台页并清理重复浏览器页（点击休眠标签可随时恢复）"
          onClick={() => void handleCleanup()}
        >
          <Sparkles size={12} aria-hidden="true" />
          <span>{busy ? "清理中…" : "清理空闲"}</span>
        </PocketButton>
      ) : null}
    </div>
  );
}
