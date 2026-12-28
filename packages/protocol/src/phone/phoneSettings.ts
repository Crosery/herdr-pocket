/** Stable destinations shared by the native and compact web layouts. */
export const PHONE_GROUPS = [
  { title: "电脑与连接", rows: ["hosts", "pair", "diagnostics"] },
  { title: "体验与感知", rows: ["appearance", "alerts", "voice"] },
  { title: "工作区", rows: ["terminal", "chat", "browser", "assistant"] },
  { title: "帮助与关于", rows: ["labs", "support", "about"] },
] as const;
export type PhoneSetting = typeof PHONE_GROUPS[number]["rows"][number];
export const SETTING_LABELS: Record<PhoneSetting, string> = {
  hosts: "电脑管理", pair: "配对设备", diagnostics: "服务状态",
  appearance: "外观", alerts: "通知", voice: "语音",
  terminal: "终端", chat: "对话", browser: "浏览器", assistant: "助理与团队",
  labs: "实验选项", support: "故障排查", about: "关于与更新",
};
export type SettingSummary = Partial<Record<PhoneSetting, string>>;

/** Omission, rather than a disabled or empty action, is the capability boundary. */
export function phoneGroups(values: SettingSummary) {
  return PHONE_GROUPS.map(group => ({
    title: group.title,
    rows: group.rows.filter(key => typeof values[key] === "string"),
  })).filter(group => group.rows.length > 0);
}
