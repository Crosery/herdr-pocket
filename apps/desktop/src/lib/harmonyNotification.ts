/**
 * Honest HarmonyOS NEXT notification bridge dispatcher.
 * Evaluates real permission & delivery JSON returned by `PocketHarmonyBridge.notify()`,
 * preventing false `"granted"` / `"sent"` reports when OS notifications are denied or unavailable.
 */
import type { HarmonyBridgeApi, SystemNotificationOptions, SystemNotificationResult } from "./notificationContracts";

type HarmonyPerm = NonNullable<SystemNotificationResult["permission"]>;

interface ParsedHarmonyNotifyPayload {
  ok?: unknown;
  status?: unknown;
  permission?: unknown;
  detail?: unknown;
}

function normalizePermission(raw: unknown, fallback: HarmonyPerm): HarmonyPerm {
  if (raw === "granted" || raw === "denied" || raw === "notDetermined" || raw === "provisional" || raw === "unknown") {
    return raw;
  }
  return fallback;
}

/** Dispatches a notification through `window.PocketHarmony.notify` and parses its honest permission/delivery status. */
export async function dispatchHarmonyNotification(
  bridge: HarmonyBridgeApi,
  title: string,
  body: string,
  opts?: SystemNotificationOptions,
): Promise<SystemNotificationResult> {
  if (typeof bridge.notify !== "function") {
    return { ok: false, status: "unsupported", permission: "unknown", backend: "harmony", soundPlayed: false, detail: "鸿蒙壳未暴露通知桥" };
  }
  try {
    const raw = await bridge.notify(title, body);
    if (typeof raw === "string" && raw.trim().startsWith("{")) {
      const parsed = JSON.parse(raw) as ParsedHarmonyNotifyPayload;
      const ok = parsed.ok === true;
      const status: SystemNotificationResult["status"] =
        parsed.status === "sent" || parsed.status === "denied" || parsed.status === "unsupported" || parsed.status === "error"
          ? parsed.status
          : ok
            ? "sent"
            : "error";
      const permission = normalizePermission(parsed.permission, status === "denied" ? "denied" : ok ? "granted" : "unknown");
      return {
        ok,
        status,
        permission,
        backend: "harmony",
        soundPlayed: ok && opts?.osSound === "default",
        ...(typeof parsed.detail === "string" && parsed.detail.trim() ? { detail: parsed.detail.trim() } : {}),
      };
    }
    if (typeof raw === "boolean") {
      return {
        ok: raw,
        status: raw ? "sent" : "denied",
        permission: raw ? "granted" : "denied",
        backend: "harmony",
        soundPlayed: raw && opts?.osSound === "default",
        ...(raw ? {} : { detail: "系统未授予通知权限" }),
      };
    }
    // Legacy Harmony shell returned `undefined` synchronously without permission status; do not fabricate `granted`.
    return {
      ok: true,
      status: "sent",
      permission: "unknown",
      backend: "harmony",
      soundPlayed: opts?.osSound === "default",
    };
  } catch (err) {
    return {
      ok: false,
      status: "error",
      permission: "unknown",
      backend: "harmony",
      soundPlayed: false,
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}
