/** Device-local bottom-bar preferences. Settings and handoff are actions, never sortable tabs. */
export const PHONE_TABS = ["agents", "assistant", "devices", "calendar"] as const;
export type PhoneTab = typeof PHONE_TABS[number];
export type PhoneSlot = PhoneTab | "more";
export const PHONE_LABELS: Record<PhoneSlot, string> = {
  agents: "会话", assistant: "助理", devices: "电脑", calendar: "日历", more: "更多",
};
// Four equal touch targets even on a compact phone; the trailing slot always opens the drawer.
export const PINNED_SLOTS = 3;

export function normalizePhoneOrder(input: unknown): PhoneTab[] {
  const valid = Array.isArray(input) ? input.filter((id): id is PhoneTab => PHONE_TABS.includes(id)) : [];
  return [...new Set([...valid, ...PHONE_TABS])];
}

export function movePhoneTab(order: readonly PhoneTab[], from: number, to: number): PhoneTab[] {
  const next = [...order];
  if (!Number.isInteger(from) || !Number.isInteger(to) || !next[from] || !next[to]) return next;
  const [moving] = next.splice(from, 1);
  next.splice(to, 0, moving!);
  return next;
}

/** Snap to the nearest row center, clamp at ends, and keep the original slot on cancellation. */
export function dragSlot(from: number, dy: number, rowHeight: number, count: number): number {
  if (!Number.isFinite(dy) || !Number.isFinite(rowHeight) || rowHeight <= 0) return from;
  return Math.min(count - 1, Math.max(0, from + Math.round(dy / rowHeight)));
}

export interface PhoneBadges { agents: number; assistant: number }

export function phoneBadge(tab: PhoneTab, counts: PhoneBadges): number {
  const value = tab === "assistant" || tab === "agents" ? counts[tab] : 0;
  return Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
}

export function phoneSlots(order: readonly PhoneTab[], active: string, counts: PhoneBadges) {
  const pinned = order.slice(0, PINNED_SLOTS);
  const hidden = order.slice(PINNED_SLOTS);
  return [
    ...pinned.map(id => ({ id, active: active === id, badge: phoneBadge(id, counts) })),
    {
      id: "more" as const,
      active: hidden.some(id => id === active),
      badge: hidden.reduce((sum, id) => sum + phoneBadge(id, counts), 0),
    },
  ];
}
