/**
 * B1: Bottom-bar Connection Quick-Overview Popover anchored above the
 * `status-fleet-pill` in `StatusRightTelemetry`.
 *
 * Surfaces relay health + latency + probe/reconnect, per-host active route
 * capsules + 1-click "尝试直连" / offline reason / jump-to-agents, and quiet
 * "+ 添加电脑" / "连接设置" footer shortcuts without navigating away.
 */

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { Activity, Laptop, Plus, RefreshCw, Settings, Wifi, X } from "lucide-react";
import type { Device } from "@herdr-pocket/protocol";
import { PocketButton, PocketIconButton, overlayStore, useToast } from "./PocketUI";
import { serverLabel } from "./Sidebar";
import { buildHostConnectionDiagnosis } from "../lib/connectionDiagnosticsModel";
import { classifyLatency } from "../lib/networkMeta";
import { ensureDirectLinkNow, measureHostRtt, measureRelayRtt, pingRelay } from "../lib/relay";
import { liveStore, settingsStore } from "../lib/store";
import { openSettingsFrame } from "../shell/shellStore";

const POPOVER_WIDTH_PX = 340;
const POPOVER_MARGIN_PX = 12;
const POPOVER_ANCHOR_GAP_PX = 8;
const POPOVER_Z_INDEX = 132;
const PROBE_TIMEOUT_MS = 4_000;
const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

export interface ConnectionQuickPopoverProps {
  open: boolean;
  anchorEl: HTMLElement | null;
  onClose: () => void;
  onSelectHost?: (hostId: string) => void;
}

export function computeConnectionPopoverPosition(
  anchorRect: { left: number; right: number; top: number } | null,
  viewportW: number,
  viewportH: number,
): { left: number; bottom: number; width: number; maxHeight: number } {
  const width = Math.min(POPOVER_WIDTH_PX, Math.max(240, viewportW - POPOVER_MARGIN_PX * 2));
  const rawLeft = anchorRect ? anchorRect.right - width : viewportW - width - POPOVER_MARGIN_PX;
  const left = Math.max(POPOVER_MARGIN_PX, Math.min(Math.round(rawLeft), Math.max(POPOVER_MARGIN_PX, viewportW - width - POPOVER_MARGIN_PX)));
  const bottom = anchorRect
    ? Math.max(36, Math.round(viewportH - anchorRect.top + POPOVER_ANCHOR_GAP_PX))
    : 40;
  const maxHeight = Math.max(180, Math.min(440, viewportH - bottom - POPOVER_MARGIN_PX));
  return { left, bottom, width, maxHeight };
}

export const ConnectionQuickPopover = memo(function ConnectionQuickPopover({
  open,
  anchorEl,
  onClose,
  onSelectHost,
}: ConnectionQuickPopoverProps) {
  const toast = useToast();
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const server = settingsStore.use((s) => s.server);
  const link = liveStore.use((s) => s.link);
  const relayRttMs = liveStore.use((s) => s.rttMs);
  const devicesMap = liveStore.use((s) => s.devices);
  const directMap = liveStore.use((s) => s.direct);
  const directMeta = liveStore.use((s) => s.directMeta);
  const hostProbeRttMs = liveStore.use((s) => s.hostProbeRttMs);
  const [probing, setProbing] = useState(false);
  const [tryingDirectId, setTryingDirectId] = useState<string | null>(null);

  const measurePos = useCallback(() => {
    if (typeof window === "undefined") {
      return computeConnectionPopoverPosition(null, 1280, 800);
    }
    const r = anchorEl?.getBoundingClientRect() ?? null;
    return computeConnectionPopoverPosition(
      r && r.width > 0 ? { left: r.left, right: r.right, top: r.top } : null,
      window.innerWidth,
      window.innerHeight,
    );
  }, [anchorEl]);

  const [pos, setPos] = useState(() => measurePos());

  useIsomorphicLayoutEffect(() => {
    if (!open) return;
    const sync = () => setPos(measurePos());
    sync();
    if (typeof window === "undefined") return;
    window.addEventListener("resize", sync);
    return () => window.removeEventListener("resize", sync);
  }, [open, measurePos]);

  useEffect(() => {
    if (!open) return;
    overlayStore.set((p) => ({ open: p.open + 1 }));
    return () => overlayStore.set((p) => ({ open: Math.max(0, p.open - 1) }));
  }, [open]);

  useEffect(() => {
    if (!open || typeof window === "undefined") return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (popoverRef.current?.contains(target)) return;
      if (anchorEl && anchorEl.contains(target)) return;
      onClose();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [anchorEl, onClose, open]);

  const hostDiagList = useMemo(() => {
    const hosts: Device[] = Object.values(devicesMap)
      .filter((d) => d.kind === "host")
      .sort((a, b) => Number(b.online) - Number(a.online) || (a.name || a.id).localeCompare(b.name || b.id));
    return hosts.map((device) =>
      buildHostConnectionDiagnosis({
        device,
        relayLink: link,
        relayRttMs,
        directAddr: directMap[device.id],
        directMeta: directMeta[device.id],
        hostProbeRttMs: hostProbeRttMs[device.id],
      }),
    );
  }, [devicesMap, directMap, directMeta, hostProbeRttMs, link, relayRttMs]);

  const handleProbeAll = useCallback(async () => {
    setProbing(true);
    try {
      await Promise.all([
        ...(link === "online" ? [measureRelayRtt(PROBE_TIMEOUT_MS)] : []),
        ...hostDiagList
          .filter((h) => h.reachable)
          .map((h) => measureHostRtt(h.hostId, PROBE_TIMEOUT_MS)),
      ]);
      toast("已完成链路测速");
    } finally {
      setProbing(false);
    }
  }, [hostDiagList, link, toast]);

  const handleReconnectRelay = useCallback(() => {
    pingRelay();
    toast("已发起中继重连检测");
  }, [toast]);

  const handleTryDirect = useCallback(
    (hostId: string, hostName: string) => {
      setTryingDirectId(hostId);
      ensureDirectLinkNow(hostId, true);
      void measureHostRtt(hostId, PROBE_TIMEOUT_MS).finally(() => {
        setTryingDirectId((cur) => (cur === hostId ? null : cur));
      });
      toast(`正在尝试与「${hostName}」建立直连…`);
    },
    [toast],
  );

  if (!open) return null;

  const relayLat = classifyLatency(relayRttMs);
  const relayDotClass =
    link === "online" ? "is-online" : link === "connecting" ? "is-connecting" : "is-offline";
  const relayStatusText =
    link === "online"
      ? typeof relayRttMs === "number"
        ? `${relayRttMs}ms · ${relayLat.label}`
        : "已连接"
      : link === "connecting"
        ? "重连中…"
        : "已断开";

  const style: CSSProperties = {
    position: "fixed",
    zIndex: POPOVER_Z_INDEX,
    left: pos.left,
    bottom: pos.bottom,
    width: pos.width,
    maxHeight: pos.maxHeight,
  };

  const content = (
    <div
      ref={popoverRef}
      className="cqp-popover"
      role="dialog"
      aria-label="连接与设备快览"
      data-testid="connection-quick-popover"
      style={style}
    >
      <div className="cqp-head">
        <div className="cqp-relay-row">
          <span className={`cqp-dot ${relayDotClass}`} aria-hidden="true" />
          <div className="cqp-relay-copy">
            <span className="cqp-relay-name truncate" title={server || ""}>
              {serverLabel(server)}
            </span>
            <span className="cqp-relay-meta mono num">{relayStatusText}</span>
          </div>
          <div className="cqp-head-acts">
            <PocketIconButton
              size="sm"
              tooltip="测速"
              aria-label="测速"
              data-testid="cqp-probe-btn"
              disabled={probing}
              onClick={() => void handleProbeAll()}
            >
              <Activity size={13} className={probing ? "spin" : ""} />
            </PocketIconButton>
            <PocketIconButton
              size="sm"
              tooltip="重连"
              aria-label="重连中继"
              data-testid="cqp-reconnect-btn"
              onClick={handleReconnectRelay}
            >
              <RefreshCw size={13} />
            </PocketIconButton>
            <PocketIconButton size="sm" tooltip="关闭" aria-label="关闭连接快览" onClick={onClose}>
              <X size={13} />
            </PocketIconButton>
          </div>
        </div>
      </div>

      <div className="cqp-list">
        {hostDiagList.length === 0 ? (
          <div className="cqp-empty">暂无已接入电脑</div>
        ) : (
          hostDiagList.map((diag) => {
            const tryingThis = tryingDirectId === diag.hostId;
            return (
              <div
                key={diag.hostId}
                className={`cqp-host-item${diag.reachable ? "" : " is-offline"}`}
                data-testid="cqp-host-row"
                data-host-id={diag.hostId}
                data-via={diag.via}
              >
                <div className="cqp-host-top">
                  <button
                    type="button"
                    className="cqp-host-main"
                    onClick={() => {
                      onClose();
                      if (onSelectHost) onSelectHost(diag.hostId);
                      else openSettingsFrame("machines");
                    }}
                  >
                    <Laptop size={13} aria-hidden="true" />
                    <span className="cqp-host-name truncate">{diag.hostName}</span>
                  </button>
                  <span className={`cqp-route-pill via-${diag.via} mono num`}>
                    {diag.activeRouteLabel}
                    {typeof diag.activeRttMs === "number"
                      ? `${diag.activeRouteLabel.includes("NetBird") ? " · " : " "}${diag.activeRttMs}ms`
                      : ""}
                  </span>
                  {diag.canTryDirect ? (
                    <button
                      type="button"
                      className="cqp-direct-btn"
                      data-testid="cqp-try-direct-btn"
                      disabled={tryingThis}
                      onClick={() => handleTryDirect(diag.hostId, diag.hostName)}
                    >
                      <Wifi size={11} aria-hidden="true" />
                      <span>{tryingThis ? "尝试中" : "尝试直连"}</span>
                    </button>
                  ) : null}
                </div>
                {diag.offlineReason ? (
                  <div className="cqp-host-reason truncate">{diag.offlineReason}</div>
                ) : null}
              </div>
            );
          })
        )}
      </div>

      <div className="cqp-foot">
        <PocketButton
          size="sm"
          variant="ghost"
          data-testid="cqp-add-host-btn"
          onClick={() => {
            onClose();
            openSettingsFrame("machines");
          }}
        >
          <Plus size={12} />
          <span>添加电脑</span>
        </PocketButton>
        <PocketButton
          size="sm"
          variant="ghost"
          data-testid="cqp-open-settings-btn"
          onClick={() => {
            onClose();
            openSettingsFrame("machines");
          }}
        >
          <Settings size={12} />
          <span>连接设置</span>
        </PocketButton>
      </div>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(content, document.body) : content;
});
