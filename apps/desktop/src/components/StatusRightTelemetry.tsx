import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Activity, Coins, Cpu, Monitor } from "lucide-react";
import { sanitizePlausibleModelId, type Agent, type Device } from "@herdr-pocket/protocol";
import type { HostQuotaTarget } from "../lib/hostQuotasStore";
import { isWindowEffectivelyHidden } from "../lib/energyClock";
import { HOST_USAGE_POLL_MS, fetchMultiHostUsage, useMultiHostUsage } from "../lib/hostUsageStore";
import { hasPromptEvidence } from "../lib/agentPromptEvidence";
import { liveStore } from "../lib/store";
import { openSettingsFrame } from "../shell/shellStore";
import { ConnectionQuickPopover } from "./ConnectionQuickPopover";
import { VendorIcon } from "./MascotAndVendor";
import { ModelBrandIcon } from "./ModelBrandIcon";
import { formatSpendUsd } from "./SpendOverviewPanel";

function formatShortTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(1)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
  return String(Math.round(n));
}

function shortModelName(model?: string): string {
  if (!model) return "";
  const leaf = model.split("/").pop() || model;
  return leaf.length > 18 ? `${leaf.slice(0, 17)}…` : leaf;
}

export interface StatusRightTelemetryProps {
  hosts: readonly HostQuotaTarget[];
  focusedAgentKey?: string | null;
}

/**
 * Precision bottom-right status telemetry strip:
 * Surfaces concise, glanceable vital facts with crisp floating frosted-glass hover cards:
 * 1. Focused agent context % / cost mini-pill (hover for model, tokens & cost breakdown)
 * 2. Host-wide Today API Spend pill (hover for top projects/tools & token volume; click for Quotas/Spend)
 * 3. Fleet pulse pill (`2 运行 · 4/5 设备`, hover for per-device status & running agent list)
 */
export const StatusRightTelemetry = memo(function StatusRightTelemetry({
  hosts,
  focusedAgentKey,
}: StatusRightTelemetryProps) {
  const devicesMap = liveStore.use((s) => s.devices);
  const agentsMap = liveStore.use((s) => s.agents);
  const usage24h = useMultiHostUsage(hosts, "24h");

  const [hovered, setHovered] = useState<{
    kind: "agent" | "spend" | "fleet";
    left: number;
    bottom: number;
  } | null>(null);
  const [connPopoverOpen, setConnPopoverOpen] = useState(false);
  const fleetBtnRef = useRef<HTMLButtonElement | null>(null);

  const openHover = useCallback((kind: "agent" | "spend" | "fleet", el: HTMLElement | null) => {
    if (!el || typeof window === "undefined") {
      setHovered({ kind, left: 16, bottom: 36 });
      return;
    }
    const r = el.getBoundingClientRect();
    const cardW = 248;
    const left = Math.max(12, Math.min(Math.round(r.left), Math.max(12, window.innerWidth - cardW - 12)));
    const bottom = Math.max(36, Math.round(window.innerHeight - r.top + 8));
    setHovered({ kind, left, bottom });
  }, []);

  const renderHoverPortal = (node: ReactNode) => {
    if (!hovered) return null;
    const content = (
      <div
        className="v3-rt-hover-card is-portal"
        role="tooltip"
        data-testid={`status-${hovered.kind}-hover-card`}
        style={{ left: hovered.left, bottom: hovered.bottom }}
      >
        {node}
      </div>
    );
    return typeof document !== "undefined" ? createPortal(content, document.body) : content;
  };

  useEffect(() => {
    if (hosts.length === 0) return;
    let cancelled = false;
    const poll = () => {
      if (cancelled) return;
      if (isWindowEffectivelyHidden()) return;
      void fetchMultiHostUsage(hosts, "24h");
    };
    poll();
    const timer = setInterval(poll, HOST_USAGE_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [hosts]);

  const fleet = useMemo(() => {
    const hostDevices: Device[] = Object.values(devicesMap)
      .filter((d) => d.kind === "host")
      .sort((a, b) => Number(b.online) - Number(a.online) || (a.name || a.id).localeCompare(b.name || b.id));
    const onlineCount = hostDevices.filter((d) => d.online).length;
    const allLive: Agent[] = [];
    let focusedAgent: Agent | null = null;
    for (const list of Object.values(agentsMap)) {
      for (const a of list) {
        if (a.key === focusedAgentKey) focusedAgent = a;
        if (!a.isShell && !a.exitedToShell) allLive.push(a);
      }
    }
    const working = allLive.filter((a) => a.status === "working");
    const blocked = allLive.filter((a) => devicesMap[a.deviceId]?.online && a.status === "blocked" && hasPromptEvidence(a));
    return {
      hostDevices,
      onlineCount,
      totalHosts: hostDevices.length,
      totalAgents: allLive.length,
      working,
      blocked,
      focusedAgent,
    };
  }, [agentsMap, devicesMap, focusedAgentKey]);

  const focused = fleet.focusedAgent;
  const focusedCtxPct =
    focused && !focused.isShell && typeof focused.contextTokens === "number" && typeof focused.contextLimit === "number" && focused.contextLimit > 0
      ? Math.min(100, Math.round((focused.contextTokens / focused.contextLimit) * 100))
      : null;
  const focusedCost =
    focused && !focused.isShell && typeof focused.costUsd === "number" && focused.costUsd > 0
      ? focused.costUsd
      : 0;
  // StatusQuotaStrip already owns the focused session cost chip (e.g. `AGY $32.6`);
  // keep the focused telemetry pill dedicated exclusively to Context % so the same cost is never duplicated side-by-side.
  const showFocusedPill = Boolean(focused && !focused.isShell && focusedCtxPct !== null);

  const rolling24hSpend = usage24h.available ? usage24h.total.costUsd : 0;
  const rolling24hTokens = usage24h.available ? usage24h.total.input + usage24h.total.output : 0;

  return (
    <div
      className="v3-rt-strip"
      data-testid="status-right-telemetry"
      onMouseLeave={() => setHovered(null)}
    >
      {/* 1. Focused agent context quick pill (session cost shown in hover card only to prevent duplicating StatusQuotaStrip) */}
      {showFocusedPill && focused && focusedCtxPct !== null ? (
        <div
          className="v3-rt-anchor"
          onMouseEnter={(e) => openHover("agent", e.currentTarget)}
          onFocus={(e) => openHover("agent", e.currentTarget)}
          onBlur={() => setHovered((c) => (c?.kind === "agent" ? null : c))}
        >
          <button
            type="button"
            className="v3-status-item v3-status-btn v3-rt-pill mono num"
            data-testid="status-active-agent-pill"
            onClick={() => openSettingsFrame("quotas")}
          >
            <ModelBrandIcon provider={focused.harness} model={sanitizePlausibleModelId(focused.model)} size={12} />
            <span className={`v3-rt-ctx${focusedCtxPct >= 85 ? " is-bad" : focusedCtxPct >= 65 ? " is-warn" : ""}`}>
              CTX {focusedCtxPct}%
            </span>
          </button>

          {hovered?.kind === "agent"
            ? renderHoverPortal(
                <>
                  <div className="v3-rt-card-head">
                    <ModelBrandIcon provider={focused.harness} model={sanitizePlausibleModelId(focused.model)} size={13} />
                    <span className="truncate">{focused.title || focused.localId}</span>
                  </div>
                  <div className="v3-rt-card-rows mono num">
                    {sanitizePlausibleModelId(focused.model) ? (
                      <div className="v3-rt-card-row">
                        <span>模型</span>
                        <b className="truncate">
                          {shortModelName(sanitizePlausibleModelId(focused.model))}
                          {focused.thinkingLevel ? ` · ${focused.thinkingLevel}` : ""}
                        </b>
                      </div>
                    ) : null}
                    {focused.contextTokens !== undefined && focused.contextLimit !== undefined ? (
                      <div className="v3-rt-card-row">
                        <span>上下文</span>
                        <b>
                          {formatShortTokens(focused.contextTokens)} / {formatShortTokens(focused.contextLimit)} (
                          {focusedCtxPct}%)
                        </b>
                      </div>
                    ) : null}
                    {focusedCost > 0 ? (
                      <div className="v3-rt-card-row">
                        <span>本会话折算估值</span>
                        <b>{formatSpendUsd(focusedCost)}</b>
                      </div>
                    ) : null}
                  </div>
                </>,
              )
            : null}
        </div>
      ) : null}

      {/* 2. Rolling 24h API-equivalent spend estimate quick pill */}
      {rolling24hSpend > 0 ? (
        <div
          className="v3-rt-anchor"
          onMouseEnter={(e) => openHover("spend", e.currentTarget)}
          onFocus={(e) => openHover("spend", e.currentTarget)}
          onBlur={() => setHovered((c) => (c?.kind === "spend" ? null : c))}
        >
          <button
            type="button"
            className="v3-status-item v3-status-btn v3-rt-pill is-spend mono num"
            data-testid="status-today-spend-pill"
            title="近 24 小时按 API 牌价折算估值（含订阅额度与缓存读取，非实际扣费）"
            onClick={() => openSettingsFrame("quotas")}
          >
            <Coins size={11.5} aria-hidden="true" />
            <span>24h 估值 {formatSpendUsd(rolling24hSpend)}</span>
          </button>

          {hovered?.kind === "spend"
            ? renderHoverPortal(
                <>
                  <div className="v3-rt-card-head">
                    <Coins size={13} />
                    <span>24h 折算估值</span>
                    <b className="mono num" style={{ marginLeft: "auto" }}>
                      {formatSpendUsd(rolling24hSpend)}
                    </b>
                  </div>
                  <div className="v3-rt-card-sub mono num">
                    按 API 牌价折算（含订阅与缓存）· {formatShortTokens(rolling24hTokens)} tok · {usage24h.total.sessions} 会话
                  </div>
                  {usage24h.byProject.length > 0 ? (
                    <div className="v3-rt-card-rows mono num">
                      {usage24h.byProject.slice(0, 3).map((p) => (
                        <div key={p.key} className="v3-rt-card-row">
                          <span className="truncate">{p.label}</span>
                          <b>{formatSpendUsd(p.costUsd)}</b>
                        </div>
                      ))}
                    </div>
                  ) : null}
                </>,
              )
            : null}
        </div>
      ) : null}

      {/* 3. Global Fleet Pulse pill */}
      {fleet.totalHosts > 0 ? (
        <div
          className="v3-rt-anchor"
          onMouseEnter={(e) => { if (!connPopoverOpen) openHover("fleet", e.currentTarget); }}
          onFocus={(e) => { if (!connPopoverOpen) openHover("fleet", e.currentTarget); }}
          onBlur={() => setHovered((c) => (c?.kind === "fleet" ? null : c))}
        >
          <button
            ref={fleetBtnRef}
            type="button"
            className={`v3-status-item v3-status-btn v3-rt-pill is-fleet mono num${fleet.working.length > 0 ? " is-working" : ""}${connPopoverOpen ? " is-active" : ""}`}
            data-testid="status-fleet-pill"
            aria-expanded={connPopoverOpen}
            onClick={() => {
              setHovered(null);
              setConnPopoverOpen((v) => !v);
            }}
          >
            <span className={`v3-rt-dot${fleet.working.length > 0 ? " is-live" : ""}`} aria-hidden="true" />
            <span>
              {fleet.working.length > 0 ? `${fleet.working.length} 运行` : `${fleet.totalAgents} 会话`}
              {" · "}
              {fleet.onlineCount}/{fleet.totalHosts} 设备
            </span>
          </button>

          {!connPopoverOpen && hovered?.kind === "fleet"
            ? renderHoverPortal(
                <>
                  <div className="v3-rt-card-head">
                    <Activity size={13} />
                    <span>全局运行态</span>
                    <span className="mono num" style={{ marginLeft: "auto", color: "var(--muted)" }}>
                      {fleet.onlineCount}/{fleet.totalHosts} 在线
                    </span>
                  </div>
                  <div className="v3-rt-card-rows">
                    {fleet.hostDevices.slice(0, 4).map((d) => (
                      <div key={d.id} className="v3-rt-card-row">
                        <span className="v3-rt-row-ic">
                          <Monitor size={11} />
                          <span className="truncate">{d.name || d.id}</span>
                        </span>
                        <b className={d.online ? "is-ok" : "is-off"}>{d.online ? "在线" : "离线"}</b>
                      </div>
                    ))}
                  </div>
                  {fleet.working.length > 0 ? (
                    <>
                      <div className="v3-rt-card-sep" />
                      <div className="v3-rt-card-rows">
                        {fleet.working.slice(0, 3).map((a) => (
                          <div key={a.key} className="v3-rt-card-row">
                            <span className="v3-rt-row-ic">
                              <VendorIcon harness={a.harness || "agent"} isShell={Boolean(a.isShell)} size={12} />
                              <span className="truncate">{a.title || a.localId}</span>
                            </span>
                            <span className="v3-rt-state-tag is-live">运行中</span>
                          </div>
                        ))}
                      </div>
                    </>
                  ) : null}
                  {fleet.blocked.length > 0 ? (
                    <div className="v3-rt-card-sub" style={{ color: "var(--warn-text)" }}>
                      <Cpu size={11} style={{ verticalAlign: "-1px", marginRight: 4 }} />
                      {fleet.blocked.length} 个会话等待确认
                    </div>
                  ) : null}
                </>,
              )
            : null}
          <ConnectionQuickPopover
            open={connPopoverOpen}
            anchorEl={fleetBtnRef.current}
            onClose={() => setConnPopoverOpen(false)}
          />
        </div>
      ) : null}
    </div>
  );
});
