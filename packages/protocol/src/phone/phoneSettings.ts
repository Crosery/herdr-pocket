/** Clean 3-group / 7-row mobile settings shared by Android, iOS, HarmonyOS, and H5. */
export const PHONE_GROUPS = [
  { title: "常用", rows: ["hosts", "assistant", "appearance", "alerts"] },
  { title: "工具", rows: ["quotas", "plugins"] },
  { title: "系统", rows: ["about"] },
] as const;
export type PhoneSetting = typeof PHONE_GROUPS[number]["rows"][number];
export const SETTING_LABELS: Record<PhoneSetting, string> = {
  hosts: "电脑与服务器",
  assistant: "助理与模型",
  appearance: "外观与排版",
  alerts: "提醒与语音",
  quotas: "订阅与额度",
  plugins: "扩展能力",
  about: "关于与诊断",
};
export type SettingSummary = Partial<Record<PhoneSetting, string>>;

/** Omission, rather than a disabled or empty action, is the capability boundary. */
export function phoneGroups(values: SettingSummary) {
  return PHONE_GROUPS.map((group) => ({
    title: group.title,
    rows: group.rows.filter((key) => typeof values[key] === "string"),
  })).filter((group) => group.rows.length > 0);
}
