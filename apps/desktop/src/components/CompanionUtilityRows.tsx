/**
 * Secondary utility bar, same-scale ability rows, on-demand profile editor,
 * notification preference row, and collapsible device summary for `.v3-dot-card`.
 * Extracted out of AssistantInlineWorkspace.tsx to keep right-rail surfaces modular
 * and strictly within file-size limits.
 */
import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Blocks,
  ChevronRight,
  Globe,
  Laptop,
  MoreHorizontal,
  Pencil,
  Users,
} from "lucide-react";
import { OFFICIAL_ASSISTANT_PLUGIN_CATALOG } from "@herdr-pocket/protocol";
import { rpcCall } from "../lib/relay";
import { useLocalHostDeviceId } from "../lib/fonts";
import { liveStore } from "../lib/store";
import { openSettingsFrame } from "../shell/shellStore";
import { AssistantAvatarChooser } from "./AssistantAvatarChooser";
import { PocketButton, PocketIconButton } from "./PocketUI";

// Status reads never open a browser, capture a frame or start a desktop session.
// Cap fan-out to two hosts so a large fleet cannot starve chat traffic.
const PROBE_HOST_CONCURRENCY = 2;

async function readDeviceStatus(id: string) {
  const [desktop, browser] = await Promise.all([
    rpcCall(id, "cu.status", { includeDevices: false }).catch(() => null),
    rpcCall(id, "browser.status", {}).catch(() => null),
  ]);
  return {
    desktop: !desktop
      ? "未知"
      : !desktop.enabled
        ? "未开启"
        : !desktop.supported || !desktop.installed || desktop.desktopReady === false
          ? "未就绪"
          : desktop.desktopReady === true
            ? "就绪"
            : "未知",
    browser: !browser
      ? "未知"
      : !browser.enabled
        ? "未开启"
        : browser.backend === "desktop" || browser.backend === "cdp"
          ? "就绪"
          : "未就绪",
  };
}

// One cache per pairing and online session, retained across drawer switches only.
export function createDeviceChecks(probe = readDeviceStatus) {
  const cache = new Map<string, ReturnType<typeof probe>>();
  return {
    read(id: string) {
      const existing = cache.get(id);
      if (existing) return existing;
      const request = probe(id);
      cache.set(id, request);
      return request;
    },
    invalidate(id: string) {
      cache.delete(id);
    },
    retain(online: ReadonlySet<string>) {
      for (const id of cache.keys()) if (!online.has(id)) cache.delete(id);
    },
  };
}

export const CompanionDeviceSummary = memo(function CompanionDeviceSummary({
  checks,
}: {
  checks: ReturnType<typeof createDeviceChecks>;
}) {
  const devices = liveStore.use((s) => s.devices);
  const online = liveStore.use((s) => s.link === "online");
  const localId = useLocalHostDeviceId();
  const [expandedHost, setExpandedHost] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const [statuses, setStatuses] = useState(
    new Map<string, Awaited<ReturnType<typeof readDeviceStatus>>>(),
  );

  const hosts = useMemo(
    () =>
      Object.values(devices)
        .filter((d) => d.kind === "host")
        .sort(
          (a, b) =>
            Number(b.id === localId) - Number(a.id === localId) ||
            Number(b.online) - Number(a.online),
        ),
    [devices, localId],
  );

  const onlineHostCount = useMemo(
    () => (online ? hosts.filter((h) => h.online).length : 0),
    [hosts, online],
  );

  // Device snapshots also change on heartbeat. Only probe when online membership changes.
  const members = JSON.stringify(
    online ? hosts.filter((h) => h.online).map((h) => h.id).sort() : [],
  );
  useEffect(() => {
    let disposed = false;
    const queue: string[] = JSON.parse(members);
    setStatuses(new Map());
    async function worker() {
      while (!disposed && queue.length) {
        const id = queue.pop()!;
        const result = await checks.read(id);
        if (!disposed) setStatuses((prev) => new Map(prev).set(id, result));
      }
    }
    for (let i = 0; i < PROBE_HOST_CONCURRENCY; i++) void worker();
    return () => {
      disposed = true;
    };
  }, [members, checks, revision]);

  const summaryText = !hosts.length
    ? "暂无设备"
    : !online
      ? `${hosts.length} 台 · 未连接`
      : onlineHostCount > 0
        ? `${onlineHostCount}/${hosts.length} 台在线`
        : `${hosts.length} 台离线`;

  return (
    <details className="v3-dot-device-section v3-dot-device-details" data-testid="dot-device-section">
      <summary className="v3-dot-device-summary" data-testid="dot-device-summary">
        <span className="v3-dot-device-summary-left">
          <Laptop size={14} aria-hidden="true" />
          <span>设备</span>
        </span>
        <span className="v3-dot-device-summary-right">
          <span className="v3-dot-row-count num">{summaryText}</span>
          <ChevronRight size={13} className="v3-dot-device-chevron" aria-hidden="true" />
        </span>
      </summary>
      <div className="v3-dot-devices">
        {!hosts.length ? (
          <div className="v3-dot-device-empty">
            <span className="faint">可在设置中配对电脑</span>
            <PocketButton size="sm" variant="ghost" onClick={() => openSettingsFrame("machines")}>
              前往配对
            </PocketButton>
          </div>
        ) : null}
        {hosts.map((host) => {
          const status = statuses.get(host.id);
          const ready = online && host.online;
          return (
            <div key={host.id} className="v3-dot-device" data-device-id={host.id}>
              <Laptop size={14} aria-hidden="true" />
              <div className="v3-dot-device-info">
                <div>
                  <strong title={host.name}>{host.name}</strong>
                  {host.id === localId ? <span>此电脑</span> : null}
                </div>
                <span>
                  {!online
                    ? "未连接"
                    : !host.online
                      ? "离线"
                      : !status
                        ? "在线 · 检测中…"
                        : `在线 · 桌面${status.desktop} · 浏览器${status.browser}`}
                </span>
              </div>
              <PocketIconButton
                size="sm"
                tooltip={`${host.name} 的更多选项`}
                aria-expanded={expandedHost === host.id}
                onClick={() => setExpandedHost((prev) => (prev === host.id ? null : host.id))}
              >
                <MoreHorizontal size={14} />
              </PocketIconButton>
              {expandedHost === host.id ? (
                <div className="v3-dot-device-actions">
                  <PocketButton size="sm" variant="ghost" onClick={() => openSettingsFrame("machines")}>
                    设备管理
                  </PocketButton>
                  {ready ? (
                    <PocketButton
                      size="sm"
                      variant="ghost"
                      disabled={!status}
                      onClick={() => {
                        checks.invalidate(host.id);
                        setRevision((n) => n + 1);
                      }}
                    >
                      重新检测
                    </PocketButton>
                  ) : null}
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
    </details>
  );
});

export interface CompanionUtilityRowsProps {
  assistantName: string;
  statusText: string;
  busy: boolean;
  teaHouseEnabled: boolean;
  teaUnread: number;
  enabledPluginCount: number;
  quickBarSlot: ReactNode;
  notifySlot: ReactNode;
  checks: ReturnType<typeof createDeviceChecks>;
  onOpenBrowserHub: () => void;
  onOpenTeaHouse: () => void;
  onOpenPlugins: () => void;
}

/**
 * Low-contrast secondary section of `.v3-dot-card`:
 * 1. Borderless quick horizontal utility strip (memory count, subscriptions, connections)
 * 2. Same-scale ability rows strictly ordered: dot-browser-row < dot-teahouse-row < dot-plugins-row
 * 3. Secondary preferences at bottom: on-demand profile editor trigger, desktop notification row, collapsible devices
 */
export const CompanionUtilityRows = memo(function CompanionUtilityRows({
  assistantName,
  statusText,
  busy,
  teaHouseEnabled,
  teaUnread,
  enabledPluginCount,
  quickBarSlot,
  notifySlot,
  checks,
  onOpenBrowserHub,
  onOpenTeaHouse,
  onOpenPlugins,
}: CompanionUtilityRowsProps) {
  const [editingProfile, setEditingProfile] = useState(false);
  const editorHostRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!editingProfile) return;
    const trigger = editorHostRef.current?.querySelector<HTMLButtonElement>(
      '[data-testid="assistant-avatar-trigger"]',
    );
    trigger?.click();
  }, [editingProfile]);

  return (
    <div className="v3-dot-secondary-section" data-testid="dot-utility-section">
      <div className="v3-dot-utility-bar" data-testid="dot-utility-bar">
        {quickBarSlot}
      </div>

      <div className="v3-dot-ability-rows" role="group" aria-label="助理能力">
        <button
          type="button"
          className="v3-dot-ability-row"
          data-testid="dot-browser-row"
          onClick={onOpenBrowserHub}
        >
          <Globe size={15} aria-hidden="true" />
          <span className="v3-dot-ability-label truncate">{assistantName}的浏览器</span>
          <ChevronRight size={14} className="v3-dot-row-chevron" aria-hidden="true" />
        </button>

        {teaHouseEnabled ? (
          <button
            type="button"
            className="v3-dot-ability-row"
            data-testid="dot-teahouse-row"
            onClick={onOpenTeaHouse}
          >
            <Users size={15} aria-hidden="true" />
            <span className="v3-dot-ability-label truncate">伙伴</span>
            {teaUnread > 0 ? <span className="v3-dot-row-count num">{teaUnread}</span> : null}
            <ChevronRight size={14} className="v3-dot-row-chevron" aria-hidden="true" />
          </button>
        ) : null}

        <button
          type="button"
          className="v3-dot-ability-row"
          data-testid="dot-plugins-row"
          onClick={onOpenPlugins}
        >
          <Blocks size={15} aria-hidden="true" />
          <span className="v3-dot-ability-label truncate">助理插件</span>
          <span className="v3-dot-row-count num">
            {enabledPluginCount}/{OFFICIAL_ASSISTANT_PLUGIN_CATALOG.length}
          </span>
          <ChevronRight size={14} className="v3-dot-row-chevron" aria-hidden="true" />
        </button>
      </div>

      <div className="v3-dot-prefs-section">
        <button
          type="button"
          className="v3-dot-ability-row v3-dot-profile-edit-row"
          data-testid="dot-edit-profile-btn"
          aria-expanded={editingProfile}
          onClick={() => setEditingProfile((prev) => !prev)}
        >
          <Pencil size={14} aria-hidden="true" />
          <span className="v3-dot-ability-label truncate">编辑资料</span>
          <span className="v3-dot-row-count truncate">{assistantName}</span>
          <ChevronRight size={14} className="v3-dot-row-chevron" aria-hidden="true" />
        </button>

        {editingProfile ? (
          <div
            ref={editorHostRef}
            className="v3-dot-card-head v3-dot-profile-editor"
            data-testid="dot-profile-editor"
          >
            <AssistantAvatarChooser variant="header" assistantName={assistantName} busy={busy} />
            <div className="v3-dot-card-title">
              <strong title={assistantName}>{assistantName}</strong>
              <span>{statusText}</span>
            </div>
            <PocketButton
              size="sm"
              variant="ghost"
              data-testid="dot-edit-profile-done-btn"
              onClick={() => setEditingProfile(false)}
            >
              完成
            </PocketButton>
          </div>
        ) : null}

        {notifySlot}
      </div>

      <CompanionDeviceSummary checks={checks} />
    </div>
  );
});
