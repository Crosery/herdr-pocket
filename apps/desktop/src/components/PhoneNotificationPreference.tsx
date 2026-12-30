import { memo, useEffect, useRef, useState } from "react";
import { Bell } from "lucide-react";
import { isHarmony, isTauri } from "../lib/bridge";
import { native, type NotificationStatus } from "../lib/native";
import { refreshNotifyChannel } from "../lib/relay";
import { settingsStore, updateSettings } from "../lib/store";
import { PocketButton, PocketSwitch } from "./PocketUI";

type Permission = NotificationStatus["permission"];

async function notificationPermission(request: boolean): Promise<Permission> {
  try {
    if (isTauri()) return (await native.notificationPermissionStatus())?.permission ?? "unknown";
    if (isHarmony()) {
      const granted = request ? await window.PocketHarmony?.requestNotificationPermission?.() : undefined;
      return granted == null ? "unknown" : granted ? "granted" : "denied";
    }
    if (typeof Notification === "undefined") return "unknown";
    const permission = request && Notification.permission === "default"
      ? await Notification.requestPermission()
      : Notification.permission;
    return permission === "default" ? "notDetermined" : permission;
  } catch {
    return "unknown";
  }
}

function initialBrowserPermission(): Permission {
  if (isTauri() || isHarmony() || typeof Notification === "undefined") return "unknown";
  return Notification.permission === "default" ? "notDetermined" : Notification.permission;
}

/** The switch is the local application preference, not an OS permission receipt. */
export const PhoneNotificationPreference = memo(function PhoneNotificationPreference() {
  const enabled = settingsStore.use(s => s.notifications);
  const [permission, setPermission] = useState<Permission>(initialBrowserPermission);
  const request = useRef<Promise<Permission> | null>(null);
  const title = isTauri() ? "桌面通知" : isHarmony() ? "应用通知" : "浏览器通知";

  useEffect(() => {
    if (typeof window === "undefined") return;
    let current = true;
    const refresh = () => {
      const pending = request.current ?? notificationPermission(false);
      void pending.then(value => {
        if (!current) return;
        request.current = null;
        setPermission(value);
      });
    };
    refresh();
    window.addEventListener("focus", refresh);
    return () => { current = false; window.removeEventListener("focus", refresh); };
  }, [enabled]);

  function toggle(next: boolean) {
    request.current = next ? notificationPermission(true) : null;
    updateSettings({ notifications: next });
    refreshNotifyChannel();
  }

  function requestAuthNow() {
    const p = notificationPermission(true);
    request.current = p;
    void p.then((value) => {
      request.current = null;
      setPermission(value);
      refreshNotifyChannel();
    });
  }

  const canPromptAuth = enabled && permission === "notDetermined" && !isTauri();
  const isBlocked = enabled && permission === "denied";

  return (
    <div
      className={`phone-notifications${isBlocked ? " is-os-blocked" : ""}`}
      data-testid="phone-notification-preference"
      data-permission={permission}
    >
      <Bell size={16} aria-hidden />
      <span>
        <strong>{title}</strong>
        {enabled && permission !== "granted" ? (
          <small role="status">
            {isBlocked
              ? "偏好已开，但系统已拦截（请在通知设置中允许）"
              : permission === "notDetermined"
                ? (isTauri() ? "偏好已开 · 尚未授予系统通知权限" : "偏好已开 · 尚未开启浏览器通知授权")
                : (isTauri() ? "偏好已开 · 实际弹出取决于系统权限" : "偏好已开 · 仅在浏览器已授权时弹出")}
          </small>
        ) : !enabled ? (
          <small>已关闭应用内通知偏好</small>
        ) : null}
      </span>
      {isBlocked ? (
        <span
          data-testid="phone-notify-blocked-badge"
          style={{
            fontSize: 11,
            fontWeight: 600,
            padding: "2px 7px",
            borderRadius: 999,
            border: "1px solid var(--divider)",
            color: "var(--muted)",
            background: "var(--surface2)",
            whiteSpace: "nowrap",
            flexShrink: 0,
          }}
        >
          系统已拦截
        </span>
      ) : null}
      {canPromptAuth ? (
        <PocketButton size="sm" variant="soft" data-testid="phone-notify-authorize-btn" onClick={requestAuthNow}>
          去授权
        </PocketButton>
      ) : null}
      <span style={isBlocked ? { opacity: 0.48 } : undefined}>
        <PocketSwitch
          label={`${title}偏好${isBlocked ? "（当前已被系统拦截）" : ""}`}
          checked={enabled}
          data-testid="phone-desktop-notify-toggle"
          onCheckedChange={toggle}
        />
      </span>
    </div>
  );
});
