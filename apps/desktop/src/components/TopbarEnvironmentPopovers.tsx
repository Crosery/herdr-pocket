/**
 * Ultra-minimal top-right environment micro-controls for the pure assistant stage:
 * - `TopbarBrowserButton`: Globe icon + active indicator -> anchored lightweight browser popover.
 * - `TopbarDevicesButton`: Laptop + online/total pill -> anchored lightweight devices popover.
 * - `TopbarQuickMoreMenu`: Compact 4-item global environment switches (Quiet/DND, Auto-Resume, Theme, Guide).
 *
 * All popovers are anchored cleanly inside viewport bounds, reversible via outside-click or Esc,
 * and never occlude the center conversation or bottom composer.
 */
import { memo, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUpRight,
  Globe,
  Laptop,
  Monitor,
  Moon,
  MoreHorizontal,
  PictureInPicture2,
  RefreshCw,
  Sparkles,
  Sun,
  Trash2,
} from "lucide-react";
import type { PortalItem } from "@herdr-pocket/protocol";
import { autoResumeStore, setDefaultAutoResumeEnabled } from "../lib/autoResume";
import { deleteBrowserSpace, useBrowserSpaces } from "../lib/browserSpaces";
import { useLocalHostDeviceId } from "../lib/fonts";
import { liveStore, settingsStore, updateSettings, type ThemeChoice } from "../lib/store";
import { openSettingsFrame } from "../shell/shellStore";
import { createDeviceChecks } from "./CompanionUtilityRows";
import { PocketButton, PocketIconButton, PocketSwitch, PocketTooltip } from "./PocketUI";
import "../styles/topbar-env-popovers.css";

function useDismissPopover(
  open: boolean,
  setOpen: (v: boolean) => void,
  wrapRef: React.RefObject<HTMLDivElement | null>,
) {
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (ev: PointerEvent) => {
      const target = ev.target as Node | null;
      if (target && !wrapRef.current?.contains(target)) setOpen(false);
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        setOpen(false);
        wrapRef.current?.querySelector<HTMLButtonElement>("button")?.focus({ preventScroll: true });
      }
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open, setOpen, wrapRef]);
}

export interface TopbarBrowserButtonProps {
  portals: readonly PortalItem[];
  tuckedLabel?: string | null;
  tuckedUrgent?: boolean;
  onRestoreTucked?: () => void;
  onOpenPortalInline: (item: PortalItem) => void;
  onOpenBrowserHub: () => void;
}

export const TopbarBrowserButton = memo(function TopbarBrowserButton({
  portals,
  tuckedLabel,
  tuckedUrgent,
  onRestoreTucked,
  onOpenPortalInline,
  onOpenBrowserHub,
}: TopbarBrowserButtonProps) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const bState = useBrowserSpaces();
  useDismissPopover(open, setOpen, wrapRef);

  const spaces = bState.spaces;
  const activeCount = portals.length + spaces.length;
  const hasActive = activeCount > 0 || Boolean(tuckedLabel);

  const handleClearIdleSpaces = () => {
    for (const sp of spaces) {
      if (sp.tabs.length <= 1 && (!sp.tabs[0]?.url || sp.tabs[0].url === "about:blank")) {
        deleteBrowserSpace(sp.id);
      }
    }
  };

  return (
    <div className="tbe-anchor" ref={wrapRef}>
      <PocketTooltip label="助理浏览器">
        <PocketButton
          variant="ghost"
          size="sm"
          className={`tbe-icon-pill${open ? " is-open" : ""}${tuckedUrgent ? " is-urgent" : ""}`}
          data-testid="topbar-browser-btn"
          aria-label={hasActive ? `助理浏览器，${activeCount} 个活跃页面` : "助理浏览器"}
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          <Globe size={15} strokeWidth={1.85} aria-hidden="true" />
          {hasActive ? <span className="tbe-live-dot" aria-hidden="true" /> : null}
          {activeCount > 0 ? <span className="tbe-count mono">{activeCount}</span> : null}
        </PocketButton>
      </PocketTooltip>

      {open ? (
        <section
          className="tbe-popover"
          role="dialog"
          aria-label="助理浏览器"
          data-testid="topbar-browser-popover"
        >
          <header className="tbe-pop-head">
            <span className="tbe-pop-title">
              <Globe size={14} aria-hidden="true" />
              <strong>助理浏览器</strong>
            </span>
            <PocketButton
              size="sm"
              variant="soft"
              data-testid="topbar-browser-hub-btn"
              onClick={() => {
                setOpen(false);
                onOpenBrowserHub();
              }}
            >
              <span>浏览器中心</span>
              <ArrowUpRight size={12} />
            </PocketButton>
          </header>

          {tuckedLabel && onRestoreTucked ? (
            <div className="tbe-pop-banner">
              <PictureInPicture2 size={14} aria-hidden="true" />
              <span className="truncate">{tuckedLabel}</span>
              <PocketButton
                size="sm"
                variant="soft"
                data-testid="topbar-browser-restore-pip-btn"
                onClick={() => {
                  setOpen(false);
                  onRestoreTucked();
                }}
              >
                恢复浮窗
              </PocketButton>
            </div>
          ) : null}

          <div className="tbe-pop-list">
            {portals.map((item) => (
              <button
                key={`${item.hostId}:${item.id}`}
                type="button"
                className="tbe-pop-row"
                onClick={() => {
                  setOpen(false);
                  onOpenPortalInline(item);
                }}
              >
                <span className="tbe-pop-row-ic is-active">
                  <Globe size={13} />
                </span>
                <span className="tbe-pop-row-body">
                  <strong className="truncate">{item.title || "AI 浏览器会话"}</strong>
                  <small className="truncate">
                    {(item.computerUse?.ownership ?? item.aiBrowserOwnership) === "agentHandoff"
                      ? "等待你接管操作"
                      : "实时浏览中 · 点击展开"}
                  </small>
                </span>
              </button>
            ))}

            {spaces.map((sp) => (
              <button
                key={sp.id}
                type="button"
                className="tbe-pop-row"
                onClick={() => {
                  setOpen(false);
                  onOpenBrowserHub();
                }}
              >
                <span className="tbe-pop-row-ic">
                  <Monitor size={13} />
                </span>
                <span className="tbe-pop-row-body">
                  <strong className="truncate">{sp.name || "浏览器空间"}</strong>
                  <small className="truncate">{sp.tabs.length} 个标签页</small>
                </span>
              </button>
            ))}

            {portals.length === 0 && spaces.length === 0 ? (
              <div className="tbe-pop-empty">
                当前没有活跃浏览页面，需要时小羊会自动为你打开。
              </div>
            ) : null}
          </div>

          {spaces.length > 0 ? (
            <footer className="tbe-pop-foot">
              <PocketButton
                size="sm"
                variant="ghost"
                data-testid="topbar-browser-clear-idle-btn"
                onClick={handleClearIdleSpaces}
              >
                <Trash2 size={12} />
                <span>清理空白标签</span>
              </PocketButton>
            </footer>
          ) : null}
        </section>
      ) : null}
    </div>
  );
});

export const TopbarDevicesButton = memo(function TopbarDevicesButton() {
  const [open, setOpen] = useState(false);
  const [revision, setRevision] = useState(0);
  const [statuses, setStatuses] = useState(
    new Map<string, { desktop: string; browser: string }>(),
  );
  const wrapRef = useRef<HTMLDivElement>(null);
  useDismissPopover(open, setOpen, wrapRef);

  const devices = liveStore.use((s) => s.devices);
  const linkOnline = liveStore.use((s) => s.link === "online");
  const server = settingsStore.use((s) => s.server);
  const viewerId = settingsStore.use((s) => s.deviceId);
  const localId = useLocalHostDeviceId();

  const checks = useMemo(() => createDeviceChecks(), [server, viewerId, linkOnline]);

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

  const onlineCount = useMemo(
    () => (linkOnline ? hosts.filter((h) => h.online).length : 0),
    [hosts, linkOnline],
  );

  useEffect(() => {
    if (!open || !linkOnline) return;
    let disposed = false;
    const onlineIds = hosts.filter((h) => h.online).map((h) => h.id);
    for (const id of onlineIds) {
      void checks.read(id).then((res) => {
        if (!disposed) setStatuses((prev) => new Map(prev).set(id, res));
      });
    }
    return () => {
      disposed = true;
    };
  }, [open, linkOnline, hosts, checks, revision]);

  const badgeText = hosts.length > 0 ? `${onlineCount}/${hosts.length}` : "0";

  return (
    <div className="tbe-anchor" ref={wrapRef}>
      <PocketTooltip label={`在线设备 ${badgeText}`}>
        <PocketButton
          variant="ghost"
          size="sm"
          className={`tbe-device-pill${open ? " is-open" : ""}`}
          data-testid="topbar-devices-btn"
          aria-label={`在线设备 ${badgeText}`}
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          <Laptop size={14} strokeWidth={1.85} aria-hidden="true" />
          <span
            className={`tbe-status-dot${onlineCount > 0 ? " is-online" : ""}`}
            aria-hidden="true"
          />
          <span className="mono">{badgeText}</span>
        </PocketButton>
      </PocketTooltip>

      {open ? (
        <section
          className="tbe-popover"
          role="dialog"
          aria-label="已配对设备"
          data-testid="topbar-devices-popover"
        >
          <header className="tbe-pop-head">
            <span className="tbe-pop-title">
              <Laptop size={14} aria-hidden="true" />
              <strong>已配对设备</strong>
            </span>
            <span className="tbe-pop-sub mono">
              {linkOnline ? `${onlineCount}/${hosts.length} 在线` : "未连接"}
            </span>
          </header>

          <div className="tbe-pop-list">
            {hosts.length === 0 ? (
              <div className="tbe-pop-empty">尚未配对电脑设备，可在设备管理中快速接入。</div>
            ) : (
              hosts.map((host) => {
                const st = statuses.get(host.id);
                const ready = linkOnline && host.online;
                return (
                  <div key={host.id} className="tbe-device-row" data-device-id={host.id}>
                    <span className={`tbe-status-dot${ready ? " is-online" : ""}`} aria-hidden="true" />
                    <div className="tbe-pop-row-body">
                      <span className="tbe-device-name-row">
                        <strong className="truncate">{host.name}</strong>
                        {host.id === localId ? <span className="tbe-mini-tag">此电脑</span> : null}
                      </span>
                      <small className="truncate">
                        {!linkOnline
                          ? "未连上中继"
                          : !host.online
                            ? "离线"
                            : !st
                              ? "在线 · 正在检查能力…"
                              : `在线 · 桌面${st.desktop} · 浏览器${st.browser}`}
                      </small>
                    </div>
                    {ready ? (
                      <PocketIconButton
                        size="sm"
                        tooltip="重新检查"
                        onClick={() => {
                          checks.invalidate(host.id);
                          setRevision((n) => n + 1);
                        }}
                      >
                        <RefreshCw size={12} />
                      </PocketIconButton>
                    ) : null}
                  </div>
                );
              })
            )}
          </div>

          <footer className="tbe-pop-foot">
            <PocketButton
              size="sm"
              variant="soft"
              className="tbe-full-btn"
              data-testid="topbar-devices-manage-btn"
              onClick={() => {
                setOpen(false);
                openSettingsFrame("machines");
              }}
            >
              <span>管理全部设备</span>
              <ArrowUpRight size={12} />
            </PocketButton>
          </footer>
        </section>
      ) : null}
    </div>
  );
});

export interface TopbarQuickMoreMenuProps {
  onReplayGuide: () => void;
}

const THEME_OPTIONS: ReadonlyArray<readonly [ThemeChoice, string, typeof Sun]> = [
  ["light", "浅色", Sun],
  ["dark", "深色", Moon],
  ["system", "系统", Monitor],
];

export const TopbarQuickMoreMenu = memo(function TopbarQuickMoreMenu({
  onReplayGuide,
}: TopbarQuickMoreMenuProps) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  useDismissPopover(open, setOpen, wrapRef);

  const notifications = settingsStore.use((s) => s.notifications);
  const theme = settingsStore.use((s) => s.theme);
  const autoResumeEnabled = autoResumeStore.use((s) => s.defaultEnabled);

  const quietMode = !notifications;

  return (
    <div className="tbe-anchor" ref={wrapRef}>
      <PocketIconButton
        size="sm"
        tooltip="全局快捷设置"
        data-testid="assistant-more-btn"
        aria-haspopup="dialog"
        aria-expanded={open}
        active={open}
        onClick={() => setOpen((v) => !v)}
      >
        <MoreHorizontal size={16} />
      </PocketIconButton>

      {open ? (
        <section
          className="tbe-popover tbe-more-popover"
          role="dialog"
          aria-label="全局快捷设置"
          data-testid="assistant-more-menu"
        >
          <div className="tbe-switch-row">
            <div className="tbe-switch-copy">
              <strong>静默 / 勿扰模式</strong>
              <small>暂停外发提醒与提示音</small>
            </div>
            <PocketSwitch
              checked={quietMode}
              onCheckedChange={(nextQuiet) =>
                updateSettings({ notifications: !nextQuiet, alertSound: !nextQuiet })
              }
              label="静默与勿扰模式"
            />
          </div>

          <div className="tbe-switch-row">
            <div className="tbe-switch-copy">
              <strong>断流自动续跑</strong>
              <small>临时网络波动时退避续跑</small>
            </div>
            <PocketSwitch
              checked={autoResumeEnabled}
              onCheckedChange={(next) => setDefaultAutoResumeEnabled(next)}
              label="断流自动续跑"
            />
          </div>

          <div className="tbe-theme-block">
            <span className="tbe-theme-label">主题外观</span>
            <div className="tbe-theme-seg" role="group" aria-label="切换主题">
              {THEME_OPTIONS.map(([id, label, Icon]) => (
                <PocketButton
                  key={id}
                  size="sm"
                  variant="ghost"
                  className={theme === id ? "is-active" : ""}
                  aria-pressed={theme === id}
                  data-testid={`topbar-theme-${id}`}
                  onClick={() => updateSettings({ theme: id })}
                >
                  <Icon size={12} aria-hidden="true" />
                  <span>{label}</span>
                </PocketButton>
              ))}
            </div>
          </div>

          <footer className="tbe-pop-foot">
            <PocketButton
              size="sm"
              variant="ghost"
              className="tbe-full-btn"
              data-testid="assistant-onboarding-trigger-btn"
              onClick={() => {
                setOpen(false);
                onReplayGuide();
              }}
            >
              <Sparkles size={13} aria-hidden="true" />
              <span>重新查看使用引导</span>
            </PocketButton>
          </footer>
        </section>
      ) : null}
    </div>
  );
});
