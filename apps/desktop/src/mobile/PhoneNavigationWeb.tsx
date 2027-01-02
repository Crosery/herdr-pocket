import { Bot, Laptop, MessageSquareText, Settings } from "lucide-react";
import {
  PHONE_LABELS,
  PHONE_TABS,
  phoneSlots,
  type PhoneBadges,
  type PhoneSlot,
} from "@herdr-pocket/protocol";
import { recordLocalFocusPosition } from "../lib/uiStateSync";
import type { MobileTabId } from "./mobileNavigationTypes";
import { useWebSessionInbox } from "./useWebSessionInbox";

const ICONS: Record<PhoneSlot, typeof Bot> = {
  agents: Bot,
  assistant: MessageSquareText,
  devices: Laptop,
  settings: Settings,
};

function Badge({ n, id }: { n: number; id?: string }) {
  return n > 0 ? <span className="phone-badge num" data-testid={id}>{n > 99 ? "99+" : n}</span> : null;
}

/** Fixed 4-tab mobile dock (`会话 / 助理 / 设备 / 设置`) shared across H5 & HarmonyOS. */
export function PhoneNavigationWeb({
  active,
  unread,
  onTab,
  onSettings,
}: {
  active: MobileTabId;
  unread: number;
  onTab: (id: MobileTabId) => void;
  onOpenAgent?: (id: string) => void;
  onSettings: () => void;
  openTasksCount?: number;
  partners?: { unread: number; open: () => void };
}) {
  const { count } = useWebSessionInbox();
  const counts: PhoneBadges = { agents: count, assistant: unread };

  function select(id: PhoneSlot) {
    if (id === "settings") {
      onSettings();
      return;
    }
    if (id === "assistant") recordLocalFocusPosition({ workbenchMode: "assistant" });
    if (id === "agents") recordLocalFocusPosition({ workbenchMode: "work" });
    onTab(id);
  }

  return (
    <nav className="phone-dock" aria-label="主导航" data-testid="experimental-mobile-tabbar" data-glass-dock="1">
      <div className="phone-strip" data-glass-pill="1">
        {phoneSlots(PHONE_TABS, active, counts).map((slot) => {
          const Icon = ICONS[slot.id];
          const label = PHONE_LABELS[slot.id];
          return (
            <button
              key={slot.id}
              type="button"
              className={`phone-slot${slot.active ? " is-active" : ""}`}
              data-tour={`mp-tab-${slot.id}`}
              data-testid={`mp-exp-tab-${slot.id}`}
              aria-current={slot.active ? "page" : undefined}
              aria-label={slot.badge ? `${label}，${slot.badge} 条待处理` : label}
              onClick={() => select(slot.id)}
            >
              <span className="phone-slot-icon">
                <Icon size={22} strokeWidth={slot.active ? 2.15 : 1.8} aria-hidden />
                <Badge n={slot.badge} id={`mp-exp-badge-${slot.id}`} />
              </span>
              <span>{label}</span>
            </button>
          );
        })}
      </div>
    </nav>
  );
}
