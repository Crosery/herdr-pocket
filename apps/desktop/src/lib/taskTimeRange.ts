export interface ParsedTaskTimeRange {
  enabled: boolean;
  start: string;
  end: string;
}

const SINGLE_TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const RANGE_TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)\s*[-~～]\s*([01]\d|2[0-3]):([0-5]\d)$/;

export const DEFAULT_RANGE_START = "09:30";
export const DEFAULT_RANGE_END = "10:30";

export const TASK_TIME_PRESETS: ReadonlyArray<{ label: string; value: string }> = [
  { label: "上午 09:30–10:30", value: "09:30-10:30" },
  { label: "下午 14:00–15:00", value: "14:00-15:00" },
  { label: "傍晚 18:00–19:00", value: "18:00-19:00" },
  { label: "晚间 21:00–22:00", value: "21:00-22:00" },
];

export const BASE_TIME_SLOTS: readonly string[] = Array.from({ length: 48 }, (_, idx) => {
  const h = Math.floor(idx / 2);
  const m = (idx % 2) * 30;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
});

export function toMinutes(hhmm: string): number | null {
  const m = SINGLE_TIME_RE.exec(hhmm.trim());
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

export function addMinutesClamped(hhmm: string, deltaMinutes: number): string {
  const mins = toMinutes(hhmm);
  if (mins === null) return DEFAULT_RANGE_END;
  const next = Math.min(23 * 60 + 45, Math.max(0, mins + deltaMinutes));
  const h = Math.floor(next / 60);
  const m = next % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

export function parseTaskTimeRange(raw?: string | null): ParsedTaskTimeRange {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return { enabled: false, start: DEFAULT_RANGE_START, end: "" };
  const range = RANGE_TIME_RE.exec(trimmed);
  if (range) {
    return {
      enabled: true,
      start: `${range[1]}:${range[2]}`,
      end: `${range[3]}:${range[4]}`,
    };
  }
  const single = SINGLE_TIME_RE.exec(trimmed);
  if (single) {
    return {
      enabled: true,
      start: `${single[1]}:${single[2]}`,
      end: "",
    };
  }
  return { enabled: true, start: "", end: "" };
}

export function formatTaskTimeRange(start: string, end: string): string {
  const s = start.trim();
  const e = end.trim();
  if (!s) return "";
  if (!e) return s;
  return `${s}-${e}`;
}

export function computeRangeDurationLabel(start: string, end: string): string | null {
  const sMin = toMinutes(start);
  const eMin = toMinutes(end);
  if (sMin === null || eMin === null) return null;
  const diff = eMin - sMin;
  if (diff <= 0) return "结束需晚于开始";
  const hrs = Math.floor(diff / 60);
  const rem = diff % 60;
  if (hrs > 0 && rem > 0) return `${hrs} 小时 ${rem} 分`;
  if (hrs > 0) return `${hrs} 小时`;
  return `${rem} 分钟`;
}

export function buildStartTimeOptions(currentStart?: string): Array<{ value: string; label: string }> {
  const set = new Set<string>(BASE_TIME_SLOTS);
  const trimmed = (currentStart ?? "").trim();
  if (trimmed && SINGLE_TIME_RE.test(trimmed)) set.add(trimmed);
  return Array.from(set)
    .sort()
    .map((v) => ({ value: v, label: v }));
}

export function buildEndTimeOptions(currentStart?: string, currentEnd?: string): Array<{ value: string; label: string }> {
  const startMins = currentStart ? toMinutes(currentStart) : null;
  const set = new Set<string>();
  for (const slot of BASE_TIME_SLOTS) {
    const sm = toMinutes(slot);
    if (startMins === null || (sm !== null && sm > startMins)) set.add(slot);
  }
  const trimmedEnd = (currentEnd ?? "").trim();
  if (trimmedEnd && SINGLE_TIME_RE.test(trimmedEnd)) set.add(trimmedEnd);
  return [
    { value: "", label: "不设结束（仅准点）" },
    ...Array.from(set)
      .sort()
      .map((v) => ({ value: v, label: v })),
  ];
}
