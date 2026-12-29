import { useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Activity, Check, Search, Smartphone, Users } from "lucide-react";
import { PocketButton, PocketInput, PocketModal } from "./PocketUI";
import type { AssistantPhoneIdentityOption } from "../lib/assistantPhoneTypes";
import { resolveAssistantParty } from "../lib/assistantStageState";
import { assetUrl } from "../lib/bridge";
import { getBotAvatarOption } from "../lib/botAvatars";

interface PartyRailProps {
  assistants: readonly AssistantPhoneIdentityOption[];
  activeAssistantId: string;
  onSelect: (id: string) => void;
  unreadById: Readonly<Record<string, number>>;
  liveAssistantId?: string;
  activeAvatarSrc?: string;
}

type Member = ReturnType<typeof resolveAssistantParty>["members"][number];

function PartyPortrait({ assistant, src }: { assistant: AssistantPhoneIdentityOption; src?: string }) {
  const fallback = assetUrl(getBotAvatarOption(assistant.id === "main" ? "xiaoyang-color" : "bunny-pm").fallbackAsset);
  const source = src || assistant.avatarSrc || fallback;
  const [failed, setFailed] = useState<string>();
  return <img className="asst-party-portrait" alt="" src={source === failed ? fallback : source}
    onError={() => setFailed(source)} draggable={false} data-plate={assistant.avatarPlate} />;
}

function Badge({ count, primary = false }: { count: number; primary?: boolean }) {
  if (!count) return null;
  return <span className="asst-party-count num" aria-hidden="true"
    data-testid={primary ? "assistant-phone-ear-badge" : "assistant-party-badge"}>{count > 99 ? "99+" : count}</span>;
}

function navigate(event: KeyboardEvent<HTMLElement>) {
  const { key, target, currentTarget } = event;
  if (event.nativeEvent.isComposing || event.altKey || event.metaKey || event.ctrlKey) return;
  if (!(target instanceof HTMLElement)) return;
  const input = target instanceof HTMLInputElement;
  const direction = key === "ArrowDown" ? 1 : key === "ArrowUp" ? -1 : 0;
  if (!direction && !(input ? key === "Enter" : key === "Home" || key === "End")) return;
  const items = [...currentTarget.querySelectorAll<HTMLButtonElement>("button[data-party-item]")];
  if (!items.length) return;
  event.preventDefault();
  event.stopPropagation();
  if (input && key === "Enter") return items[0]?.click();
  const index = items.findIndex(el => el.contains(target));
  const next = input || !direction ? (direction === -1 || key === "End" ? items.length - 1 : 0)
    : (index + direction + items.length) % items.length;
  items[next]?.focus();
}

export function AssistantPartyRail({
  assistants, activeAssistantId, onSelect, unreadById, liveAssistantId, activeAvatarSrc,
}: PartyRailProps) {
  const { members, visible, current, hiddenCount, hiddenUnread } = useMemo(
    () => resolveAssistantParty(assistants, activeAssistantId, unreadById),
    [assistants, activeAssistantId, unreadById],
  );
  const rail = useRef<HTMLElement>(null);
  const [overlaps, setOverlaps] = useState(false);
  useLayoutEffect(() => {
    const node = rail.current;
    const body = node?.closest(".v3-asst-body");
    const chat = body?.querySelector(".asst-stage-lower");
    if (!node || !body || !chat) return;
    // Short parties can live entirely beside the portrait. Reserving their width below it
    // unnecessarily wraps the chat actions, especially at a large text scale.
    const measure = () => setOverlaps(node.getBoundingClientRect().bottom > chat.getBoundingClientRect().top);
    measure();
    const observer = new ResizeObserver(measure);
    for (const el of [node, chat, body, body.querySelector(".asst-avatar-stage")]) if (el) observer.observe(el);
    return () => observer.disconnect();
  }, [visible.length]);
  const [query, setQuery] = useState<string | null>(null);
  const term = query?.trim().toLocaleLowerCase();
  const matches = term ? members.filter(({ assistant: a }) =>
    a.name.toLocaleLowerCase().includes(term) || a.roleLabel.toLocaleLowerCase().includes(term)) : members;
  const firstUnread = visible.find(m => m.unread > 0);
  const label = ({ assistant, unread }: Member) =>
    `打开${assistant.name}的手机${assistant.id === liveAssistantId ? "，处理中" : ""}${unread ? `，${unread} 条未读` : ""}`;
  const more = `全部助理，另有 ${hiddenCount} 位${hiddenUnread ? `，${hiddenUnread} 条未读` : ""}`;
  const choose = (id: string) => {
    setQuery(null);
    onSelect(id);
  };
  if (!current && query === null) return null;
  return (
    <>
      <nav ref={rail} className="asst-party-rail" aria-label="助理小队" data-overlap={overlaps || undefined} data-solo={members.length === 1 ? "1" : undefined}
        data-testid="assistant-party-rail" onKeyDown={navigate}>
        {visible.map(member => {
          const { assistant, unread } = member;
          const active = member === current;
          const live = assistant.id === liveAssistantId;
          return (
            <PocketButton key={assistant.id} variant="ghost" className="asst-party-slot"
              aria-label={label(member)} title={label(member)} aria-current={active || undefined}
              data-party-item={assistant.id} data-live={live ? "1" : undefined}
              data-testid={active ? "assistant-phone-ear" : "assistant-party-member"}
              data-tour={active ? "companion-ear" : undefined} onClick={() => choose(assistant.id)}>
              <PartyPortrait assistant={assistant} src={active ? activeAvatarSrc : undefined} />
              {active && <span className="asst-party-latch" aria-hidden="true" />}
              {live || active ? <span className="asst-party-state" aria-hidden="true">
                {live ? <Activity size={11} strokeWidth={2.5} /> : <Smartphone size={11} strokeWidth={2.5} />}
              </span> : null}
              <Badge count={unread} primary={member === firstUnread} />
            </PocketButton>
          );
        })}
        {hiddenCount > 0 && (
          <PocketButton variant="ghost" className="asst-party-slot asst-party-more num"
            data-party-item="" aria-label={more} title={more} aria-haspopup="dialog" aria-expanded={query !== null}
            data-testid="assistant-party-more" data-badged={hiddenUnread > 0 || undefined} onClick={() => setQuery("")}>
            +{hiddenCount}
            <Badge count={hiddenUnread} primary={!firstUnread} />
          </PocketButton>
        )}
      </nav>
      <PocketModal open={query !== null} onOpenChange={open => setQuery(open ? "" : null)}
        title="全部助理" subtitle="选择助理，打开对应的手机" icon={<Users size={18} />} width={390}
        className="asst-party-picker" onOpenAutoFocus={e => {
          e.preventDefault();
          (e.currentTarget as HTMLElement)?.querySelector("input")?.focus();
        }}>
        <div className="asst-party-roster" onKeyDown={navigate}>
          <label className="asst-party-search">
            <Search size={15} aria-hidden="true" />
            <PocketInput aria-label="搜索助理" placeholder="搜索名字或角色" value={query ?? ""}
              onChange={e => setQuery(e.target.value)} />
          </label>
          <div className="asst-party-results">
            {matches.map(member => {
              const { assistant, unread } = member;
              const active = member === current;
              return (
                <PocketButton key={assistant.id} variant="ghost" className="asst-party-result"
                  data-party-item={assistant.id} aria-current={active || undefined} aria-label={label(member)}
                  onClick={() => choose(assistant.id)}>
                  <PartyPortrait assistant={assistant} src={active ? activeAvatarSrc : undefined} />
                  <span className="asst-party-name">
                    <strong>{assistant.name}</strong>
                    <span>{assistant.roleLabel}{assistant.id === liveAssistantId ? " · 处理中" : ""}</span>
                  </span>
                  <Badge count={unread} />
                  {active && <Check size={15} aria-hidden="true" />}
                </PocketButton>
              );
            })}
            {!matches.length && <p role="status">没有匹配的助理</p>}
          </div>
        </div>
      </PocketModal>
    </>
  );
}
