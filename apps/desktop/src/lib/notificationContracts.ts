export interface HarmonyBridgeApi {
  platform?: () => string;
  deviceName?: () => string;
  appVersion?: () => string;
  getPref?: (key: string) => string;
  setPref?: (key: string, val: string) => void;
  deletePref?: (key: string) => void;
  notify?: (title: string, body: string) => Promise<string | boolean | void> | string | boolean | void;
  requestNotificationPermission?: () => Promise<boolean> | boolean;
  openExternal?: (url: string) => void;
  requestMicrophone?: () => Promise<boolean> | boolean;
  requestCamera?: () => Promise<boolean> | boolean;
  getSafeArea?: () => string;
  getKeyboardHeight?: () => number;
  consumePendingOpenUrl?: () => string;
  takePendingOpenUrl?: () => string;
}

export interface SystemNotificationOptions {
  subtitle?: string;
  osSound?: "default" | "none";
  soundId?: string;
  volume?: number;
  forceForeground?: boolean;
  /** Bypass duplicate suppression (reserved for manual test notifications). */
  skipDedup?: boolean;
  dedupKey?: string;
}

export interface SystemNotificationResult {
  ok: boolean;
  status: "sent" | "denied" | "unsupported" | "error";
  permission?: "granted" | "denied" | "notDetermined" | "provisional" | "unknown";
  backend?: string;
  /** True when the OS notification or native sound player actually played audio. */
  soundPlayed?: boolean;
  detail?: string;
  deduped?: boolean;
}
