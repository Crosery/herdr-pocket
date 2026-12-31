import { useState } from "react";
import { updateAssistantSettings } from "../lib/assistant";
import { Activity, BookHeart, ContactRound, MessageCircle, SlidersHorizontal, Users } from "lucide-react";
import { launchPhoneSection, openPhone, type PhoneRoute } from "../lib/phoneNavigation";
import { PocketButton, useToast } from "./PocketUI";

const ALL_TABS = [
  ["messages", "消息", MessageCircle],
  ["partners", "伙伴", Users],
  ["journal", "动态", Activity],
  ["memo", "记忆", BookHeart],
  ["settings", "设置", SlidersHorizontal],
] as const;

export function PhoneNavigationBar({
  route,
  unread,
  partners = true,
}: {
  route: PhoneRoute;
  unread: number;
  partners?: boolean;
}) {
  const current =
    route === "contacts"
      ? "partners"
      : route === "sources" || route === "dress"
        ? "settings"
        : route;
  const visibleTabs = partners ? ALL_TABS : ALL_TABS.filter(([id]) => id !== "partners");
  return (
    <nav className="ap-navigation ap-os-dock" aria-label="手机栏目" data-testid="assistant-phone-dock-nav">
      {visibleTabs.map(([id, title, Icon]) => (
        <PocketButton
          variant="ghost"
          key={id}
          type="button"
          data-testid={`assistant-phone-tab-${id}`}
          aria-current={current === id ? "page" : undefined}
          onClick={() => openPhone(id)}
        >
          <Icon size={17} strokeWidth={current === id ? 2.25 : 1.75} aria-hidden />
          <span>{title}</span>
          {id === "messages" && id !== current && unread > 0 && (
            <span className="ap-nav-count">{unread > 99 ? "99+" : unread}</span>
          )}
        </PocketButton>
      ))}
    </nav>
  );
}

/** A directory is not a grant: the owner opts in, specialists don't inherit the account. */
export function PhonePartnerStart({ main }: { main: boolean }) {
  const [pending, setPending] = useState(false);
  const toast = useToast();
  const enable = async () => {
    if (pending) return;
    if (!main) return launchPhoneSection("partners", "main");
    setPending(true);
    try {
      const next = await updateAssistantSettings({ teaHouseEnabled: true });
      if (next.teaHouseEnabled !== true) toast("未能开启伙伴，请稍后重试", true);
    } catch {
      toast("暂时无法连接，请重试", true);
    } finally {
      setPending(false);
    }
  };
  return (
    <div className="ap-empty" data-testid="phone-partner-start">
      <ContactRound size={25} aria-hidden />
      <strong>{main ? "添加伙伴" : "这部手机未绑定伙伴"}</strong>
      <p>
        {main
          ? "用名片或二维码添加好友，单独聊天或组建端到端加密群聊。"
          : "切换到主助理的手机查看，不会共享账号。"}
      </p>
      <PocketButton variant="soft" disabled={pending} onClick={() => void enable()}>
        {main ? (pending ? "正在开启…" : "开启伙伴") : "切到主助理的手机"}
      </PocketButton>
    </div>
  );
}

/** Partners & Collaboration Squad live inside the unified 伙伴 tab. */
export function PhoneDirectorySwitch({ partners }: { partners: boolean }) {
  return (
    <nav className="ap-inbox-filter" aria-label="好友群聊与协作小队" data-testid="phone-partner-directory-switch">
      <PocketButton
        variant="ghost"
        aria-pressed={partners}
        data-testid="phone-directory-partners"
        onClick={() => openPhone("partners")}
      >
        好友与群聊
      </PocketButton>
      <PocketButton
        variant="ghost"
        aria-pressed={!partners}
        data-testid="assistant-phone-tab-contacts"
        onClick={() => openPhone("contacts")}
      >
        协作小队
      </PocketButton>
    </nav>
  );
}
