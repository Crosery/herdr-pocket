const SWITCH_EFFORT_LABELS: Record<string, string> = {
  off: "关闭",
  none: "关闭",
  disabled: "关闭",
  minimal: "极简",
  min: "极简",
  low: "低",
  medium: "中",
  med: "中",
  high: "高",
  xhigh: "超高",
  max: "最大",
  ultra: "极致",
  persistent: "持续模式",
  auto: "自动",
  default: "默认",
  enabled: "默认",
  normal: "标准",
  fast: "快速",
  smart: "深度",
  rush: "极速",
};

/** Shared by the compact composer, picker and switch history. */
export function formatEffortLabel(level?: string, compact = false): string {
  if (!level) return "思考等级";
  const key = level.trim().toLowerCase();
  if (compact && key === "persistent") return "持续";
  return Object.hasOwn(SWITCH_EFFORT_LABELS, key) ? SWITCH_EFFORT_LABELS[key]! : level;
}
