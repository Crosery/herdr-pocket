/**
 * Declarative progressive-disclosure rules and right-hand summary formatters
 * shared by Native (`ExperimentalSettingsScreen`) and H5 / HarmonyOS (`ExperimentalSettingsWeb`).
 *
 * Core invariants:
 * - Exactly 4 clean settings groups plus the promoted top `对话视图 | 终端视图` hero card.
 * - Dependent controls disappear completely when their master toggle is OFF or platform-unsupported.
 * - System-settings guidance appears ONLY when OS permission is actively denied.
 */

export type SettingsPermissionStatus = "granted" | "denied" | "undetermined" | "unknown";

export const SETTINGS_CORE_SECTIONS = [
  { id: "computers", title: "电脑与连接", rows: ["paired_hosts"] },
  { id: "appearance_alerts", title: "外观与提醒", rows: ["appearance_theme", "notifications", "voice_dictation"] },
  { id: "chat_assistant", title: "对话与助理", rows: ["assistant_team", "display_typography", "experimental_ui"] },
  { id: "about_diagnostics", title: "关于与诊断", rows: ["diagnostics", "about_updates"] },
] as const;

export interface SettingsDisclosureInput {
  readonly alertsSupported: boolean;
  readonly alertsEnabled: boolean;
  readonly alertPermissionStatus?: SettingsPermissionStatus;
  readonly voiceSupported: boolean;
  readonly voiceMasterEnabled: boolean;
  readonly voiceMicPermissionStatus?: SettingsPermissionStatus;
  readonly updatesSupported: boolean;
  readonly isDemoMode: boolean;
  readonly isH5Web?: boolean;
  readonly onlineHostCount: number;
  readonly totalHostCount: number;
  readonly directLinkCount: number;
}

export interface SettingsDisclosurePlan {
  readonly showAlertsRow: boolean;
  readonly showAlertSubControls: boolean;
  readonly showAlertSoundControl: boolean;
  readonly showAlertTestAction: boolean;
  readonly showAlertSystemSettingsCta: boolean;
  readonly showVoiceSubControls: boolean;
  readonly showVoiceprintRow: boolean;
  readonly showVoiceSystemSettingsCta: boolean;
  readonly showUpdateChannelToggle: boolean;
  readonly showDirectLinkIndicator: boolean;
  readonly hostsValueLabel: string;
  readonly alertsValueLabel: string | undefined;
  readonly voiceValueLabel: string;
}

export function formatSettingsHostsSummary(input: {
  readonly onlineHostCount: number;
  readonly totalHostCount: number;
  readonly directLinkCount: number;
}): string {
  const online = Math.max(0, Math.trunc(input.onlineHostCount));
  const total = Math.max(0, Math.trunc(input.totalHostCount));
  const direct = Math.max(0, Math.trunc(input.directLinkCount));
  if (total === 0) return "尚未配对";
  const base = total === online ? `${online} 台在线` : `${online}/${total} 在线`;
  return direct > 0 ? `${base} · 已直连` : base;
}

export function formatDefaultViewModeLabel(mode: "chat" | "terminal" | "term"): string {
  return mode === "chat" ? "对话视图" : "终端视图";
}

export function resolveSettingsDisclosure(input: SettingsDisclosureInput): SettingsDisclosurePlan {
  const alertDenied = input.alertPermissionStatus === "denied";
  const micDenied = input.voiceMicPermissionStatus === "denied";

  const showAlertsRow = input.alertsSupported;
  const showAlertSubControls = showAlertsRow && input.alertsEnabled && !alertDenied;
  const showAlertSoundControl = showAlertSubControls;
  const showAlertTestAction = showAlertSubControls;
  const showAlertSystemSettingsCta = showAlertsRow && input.alertsEnabled && alertDenied;

  const showVoiceSubControls = input.voiceSupported && input.voiceMasterEnabled && !micDenied;
  const showVoiceprintRow = showVoiceSubControls;
  const showVoiceSystemSettingsCta = input.voiceSupported && input.voiceMasterEnabled && micDenied;

  const showUpdateChannelToggle = input.updatesSupported && !input.isDemoMode && !input.isH5Web;
  const showDirectLinkIndicator = input.directLinkCount > 0;

  const hostsValueLabel = formatSettingsHostsSummary({
    onlineHostCount: input.onlineHostCount,
    totalHostCount: input.totalHostCount,
    directLinkCount: input.directLinkCount,
  });

  const alertsValueLabel = !showAlertsRow
    ? undefined
    : !input.alertsEnabled
      ? "已关闭"
      : alertDenied
        ? "需系统权限"
        : "已开启";

  const voiceValueLabel = !input.voiceSupported
    ? "通话设置"
    : !input.voiceMasterEnabled
      ? "原声"
      : micDenied
        ? "需系统权限"
        : "已增强";

  return {
    showAlertsRow,
    showAlertSubControls,
    showAlertSoundControl,
    showAlertTestAction,
    showAlertSystemSettingsCta,
    showVoiceSubControls,
    showVoiceprintRow,
    showVoiceSystemSettingsCta,
    showUpdateChannelToggle,
    showDirectLinkIndicator,
    hostsValueLabel,
    alertsValueLabel,
    voiceValueLabel,
  };
}

export function filterVisibleSettingsRows<T extends string>(
  rows: readonly T[],
  visibility: Readonly<Partial<Record<T, boolean>>>,
): T[] {
  return rows.filter((row) => visibility[row] !== false);
}
