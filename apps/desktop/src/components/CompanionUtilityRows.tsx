/**
 * One identity, in-place profile editor, compact tool rows,
 * and collapsible device summary for `.v3-dot-card`.
 * Extracted out of AssistantInlineWorkspace.tsx to keep right-rail surfaces modular
 * and strictly within file-size limits.
 */
import { memo, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  Blocks,
  Check,
  ChevronDown,
  Globe,
  Laptop,
  MoreHorizontal,
  Pencil,
  X,
} from "lucide-react";
import { OFFICIAL_ASSISTANT_PLUGIN_CATALOG } from "@herdr-pocket/protocol";
import { rpcCall } from "../lib/relay";
import { useLocalHostDeviceId } from "../lib/fonts";
import { liveStore } from "../lib/store";
import { openSettingsFrame } from "../shell/shellStore";
import { PROFILE_ICON } from "./RadioCommand";
import { AssistantAvatarChooser } from "./AssistantAvatarChooser";
import { PocketButton, PocketIconButton } from "./PocketUI";
import type { QuickRailVisualStatus } from "../lib/assistantQuickRail";
import "../styles/assistant-quick-rail.css";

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
  const [active, setActive] = useState(false);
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
    active && online ? hosts.filter((h) => h.online).map((h) => h.id).sort() : [],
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
    <details className="v3-dot-device-section v3-dot-device-details" data-testid="dot-device-section"
      onToggle={e => setActive(e.currentTarget.open)}>
      <summary className="v3-dot-device-summary" data-testid="dot-device-summary">
        <span className="v3-dot-device-summary-left">
          <Laptop {...PROFILE_ICON} />
          <span>设备</span>
        </span>
        <span className="v3-dot-device-summary-right">
          <span className="v3-dot-row-count num">{summaryText}</span>
          <ChevronDown {...PROFILE_ICON} className="v3-dot-device-chevron" />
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
              <Laptop {...PROFILE_ICON} />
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
                <MoreHorizontal {...PROFILE_ICON} />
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
  online?: boolean;
  statusKind?: QuickRailVisualStatus;
  roleLabel?: string;
  modelLabel?: string;
  isSpecialist?: boolean;
  enabledPluginCount: number;
  checks: ReturnType<typeof createDeviceChecks>;
  onOpenBrowserHub: () => void;
  onOpenPlugins: () => void;
  onClose?: () => void;
  onEditBotProfile?: () => void;
  onReturnMain?: () => void;
}

export const CompanionUtilityRows = memo(function CompanionUtilityRows({
  assistantName,
  statusText,
  busy,
  online = true,
  statusKind = "idle",
  roleLabel,
  modelLabel,
  isSpecialist = false,
  enabledPluginCount,
  checks,
  onOpenBrowserHub,
  onOpenPlugins,
  onClose,
  onEditBotProfile,
  onReturnMain,
}: CompanionUtilityRowsProps) {
  const [editingProfile, setEditingProfile] = useState(false);
  const identity = useRef<HTMLDivElement>(null);
  const restoreEditFocus = useRef(false);
  const editorHostRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (isSpecialist && editingProfile) setEditingProfile(false);
  }, [isSpecialist, editingProfile]);

  useEffect(() => {
    if (!editingProfile) {
      if (restoreEditFocus.current) identity.current?.querySelector<HTMLButtonElement>(".rc-current-edit")?.focus({ preventScroll: true });
      restoreEditFocus.current = false;
      return;
    }
    const trigger = editorHostRef.current?.querySelector<HTMLButtonElement>(
      '[data-testid="assistant-avatar-trigger"]',
    );
    trigger?.click();
  }, [editingProfile]);

  const dotClass =
    busy || statusKind === "working"
      ? "is-working"
      : statusKind === "error"
        ? "is-error"
        : !online
          ? "is-offline"
          : "is-online";

  return (
    <div className="rc-console" data-testid="dot-utility-section">
      <div className="rc-identity-header" ref={identity} data-testid="dot-current-identity">
        <div className="rc-identity-top">
          {editingProfile && !isSpecialist ? (
            <div className="rc-current-editor" ref={editorHostRef} data-testid="dot-profile-editor">
              <AssistantAvatarChooser variant="header" assistantName={assistantName} busy={busy} />
              <strong className="truncate" title={assistantName}>{assistantName}</strong>
              <PocketIconButton
                size="sm"
                tooltip="完成编辑"
                data-testid="dot-edit-profile-done-btn"
                onClick={() => {
                  restoreEditFocus.current = true;
                  setEditingProfile(false);
                }}
              >
                <Check {...PROFILE_ICON} />
              </PocketIconButton>
            </div>
          ) : (
            <PocketButton
              variant="ghost"
              className="rc-current-edit"
              data-testid="dot-edit-profile-btn"
              aria-label={isSpecialist ? `编辑${assistantName}的能力档案` : `编辑${assistantName}的头像和名称`}
              aria-haspopup="dialog"
              title={isSpecialist ? "编辑能力档案" : "编辑头像和名称"}
              onClick={() => {
                if (isSpecialist && onEditBotProfile) onEditBotProfile();
                else setEditingProfile(true);
              }}
            >
              <span className="rc-current-name">
                <strong title={assistantName}>{assistantName}</strong>
                <Pencil {...PROFILE_ICON} />
              </span>
            </PocketButton>
          )}
          {onClose ? (
            <PocketIconButton
              size="sm"
              aria-label="收起侧栏"
              title="收起侧栏"
              data-testid="dot-card-close-btn"
              onClick={onClose}
            >
              <X size={15} />
            </PocketIconButton>
          ) : null}
        </div>
        {roleLabel && !editingProfile ? (
          <p className="rc-identity-role rc-role-pill" data-testid="dot-current-role" title={roleLabel}>
            {roleLabel}
          </p>
        ) : null}
        {!editingProfile ? (
          <div className="rc-identity-sub" data-testid="dot-current-status">
            <span className={`rc-identity-dot ${dotClass}`} aria-hidden="true" />
            <span className="rc-identity-status-text" title={statusText}>{statusText}</span>
          </div>
        ) : null}
        {isSpecialist && !editingProfile ? (
          <div className="rc-bot-meta-strip" data-testid="dot-specialist-meta">
            <span className="rc-bot-meta-model mono" title={modelLabel || "跟随主助理模型"}>
              {modelLabel || "跟随主助理模型"}
            </span>
            {onReturnMain ? (
              <PocketButton
                size="sm"
                variant="ghost"
                className="rc-bot-return-main"
                data-testid="dot-return-main-btn"
                onClick={onReturnMain}
              >
                <ArrowLeft size={12} />
                <span>主助理</span>
              </PocketButton>
            ) : null}
          </div>
        ) : null}
      </div>
      <div className="rc-abilities" role="group" aria-label="助理能力">
        <PocketButton variant="ghost" className="rc-key rc-browser" data-testid="dot-browser-row"
          onClick={onOpenBrowserHub}>
          <Globe {...PROFILE_ICON} />
          <span className="truncate">助理浏览器</span>
        </PocketButton>
        <PocketButton variant="ghost" className="rc-key rc-plugins" data-testid="dot-plugins-row"
          onClick={onOpenPlugins}>
          <Blocks {...PROFILE_ICON} />
          <span>助理插件</span>
          <span className="mono">{enabledPluginCount}/{OFFICIAL_ASSISTANT_PLUGIN_CATALOG.length}</span>
        </PocketButton>
      </div>
      <CompanionDeviceSummary checks={checks} />
    </div>
  );
});
