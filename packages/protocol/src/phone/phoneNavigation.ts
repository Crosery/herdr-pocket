/** Fixed 4-tab mobile navigation shared across Android, iOS, HarmonyOS, and H5. */
export const PHONE_TABS = ["agents", "assistant", "devices", "settings"] as const;
export type PhoneTab = typeof PHONE_TABS[number];
export type PhoneSlot = PhoneTab;
export const PHONE_LABELS: Record<PhoneSlot, string> = {
  agents: "会话",
  assistant: "助理",
  devices: "设备",
  settings: "设置",
};
// Four fixed equal touch targets (`会话 / 助理 / 设备 / 设置`) — zero hidden "更多" maze.
export const PINNED_SLOTS = 4;

export function normalizePhoneOrder(_input?: unknown): PhoneTab[] {
  return [...PHONE_TABS];
}

export function movePhoneTab(_order: readonly PhoneTab[], _from: number, _to: number): PhoneTab[] {
  return [...PHONE_TABS];
}

/** Fixed 4-tab dock keeps every slot pinned at its canonical position. */
export function dragSlot(from: number, _dy: number, _rowHeight: number, _count: number): number {
  return from;
}

export interface PhoneBadges { agents: number; assistant: number }

export function phoneBadge(tab: PhoneTab, counts: PhoneBadges): number {
  const value = tab === "assistant" || tab === "agents" ? counts[tab] : 0;
  return Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
}

export function phoneSlots(order: readonly PhoneTab[], active: string, counts: PhoneBadges) {
  const normalized = normalizePhoneOrder(order).slice(0, PINNED_SLOTS);
  return normalized.map((id) => ({
    id,
    active: active === id,
    badge: phoneBadge(id, counts),
  }));
}
