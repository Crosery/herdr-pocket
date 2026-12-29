import { MessageCircle, RadioTower, Users } from "lucide-react";
import { openPhone, type PhoneRoute } from "../lib/phoneNavigation";
import { PocketButton } from "./PocketUI";

const tabs = [
  ["messages", "消息", MessageCircle],
  ["partners", "伙伴", Users],
  ["sources", "来源", RadioTower],
] as const;

export function PhoneNavigationBar({
  route,
  partners,
  unread,
}: {
  route: PhoneRoute;
  partners: boolean;
  unread: number;
}) {
  return (
    <nav className="ap-navigation" aria-label="手机栏目">
      {tabs.map(([id, title, Icon]) =>
        id === "partners" && !partners ? null : (
          <PocketButton
            variant="ghost"
            key={id}
            type="button"
            data-testid={"assistant-phone-tab-" + id}
            aria-current={route === id ? "page" : undefined}
            onClick={() => openPhone(id)}
          >
            <Icon size={16} strokeWidth={route === id ? 2.3 : 1.8} aria-hidden />
            <span>{title}</span>
            {id === "messages" && id !== route && unread > 0 && (
              <span className="ap-nav-count">{unread > 99 ? "99+" : unread}</span>
            )}
          </PocketButton>
        ),
      )}
    </nav>
  );
}
