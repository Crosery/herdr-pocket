import { useRef, useState, type PointerEvent } from "react";
import { Bot, CalendarDays, ListChecks, Users, ChevronDown, ChevronRight, ChevronUp, GripHorizontal, Laptop, LayoutGrid, MessageSquareText, MonitorDown, Settings } from "lucide-react";
import {
  dragSlot, movePhoneTab, normalizePhoneOrder, PHONE_LABELS, PHONE_TABS, phoneBadge,
  phoneSlots, PINNED_SLOTS, type PhoneBadges, type PhoneSlot, type PhoneTab,
} from "@herdr-pocket/protocol";
import { PocketButton, PocketIconButton, PocketModal } from "../components/PocketUI";
import { allAgents, liveStore } from "../lib/store";
import { recordLocalFocusPosition, syncedUiStateStore } from "../lib/uiStateSync";
import type { MobileTabId } from "./mobileNavigationTypes";
import { PhoneCalendarWeb } from "./PhoneCalendarWeb";
import { useWebSessionInbox } from "./useWebSessionInbox";

const KEY = "pocket.phoneTabOrder.v1";
const ICONS = { agents: Bot, assistant: MessageSquareText, devices: Laptop, calendar: CalendarDays, more: LayoutGrid };

function readOrder() {
  try { return normalizePhoneOrder(JSON.parse(localStorage.getItem(KEY) ?? "null")); }
  catch { return [...PHONE_TABS]; }
}

function getHandoff(snapshot?: string) {
  const focus = snapshot ? null : syncedUiStateStore.get().pendingRemoteFocus;
  const key = snapshot ?? (focus?.workbenchMode === "work" && focus.selectedAgentKey);
  const target = key && allAgents(liveStore.get().agents).find(a => a.key === key && !a.isShell && !a.exitedToShell && !a.dormant);
  return target ? target.key : null;
}

function Badge({ n, id }: { n: number; id?: string }) {
  return n > 0 ? <span className="phone-badge num" data-testid={id}>{n > 99 ? "99+" : n}</span> : null;
}

interface StripProps {
  active: MobileTabId;
  order: readonly PhoneTab[];
  counts: PhoneBadges;
  select?: (id: PhoneSlot) => void;
}

function Strip({ active, order, counts, select }: StripProps) {
  const prefix = select ? "mp-exp" : "phone-preview";
  return (
    <div className="phone-strip">
      {phoneSlots(order, active, counts).map(slot => {
        const { id, badge } = slot;
        const Icon = ICONS[id];
        const content = (
          <>
            <span className="phone-slot-icon">
              <Icon size={24} strokeWidth={slot.active ? 2.1 : 1.8} aria-hidden />
              <Badge n={badge} id={`${prefix}-badge-${id}`} />
            </span>
            <span>{PHONE_LABELS[id]}</span>
          </>
        );
        const cls = `phone-slot${slot.active ? " is-active" : ""}`;
        return select ? (
          <button
            key={id} className={cls} type="button" data-tour={`mp-tab-${id}`}
            data-testid={`${prefix}-tab-${id}`} aria-current={slot.active ? "page" : undefined}
            aria-label={badge ? `${PHONE_LABELS[id]}，${badge} 条待处理` : PHONE_LABELS[id]}
            aria-haspopup={id === "more" || id === "calendar" ? "dialog" : undefined}
            onClick={() => select(id)}
          >{content}</button>
        ) : <div key={id} className={cls} data-testid={`${prefix}-tab-${id}`}>{content}</div>;
      })}
    </div>
  );
}

interface Gesture {
  pointerId: number;
  from: number;
  startY: number;
  step: number;
  to: number;
}

interface MoreActions {
  openTasksCount?: number;
  partners?: { unread: number; open: () => void };
}

function MoreDrawer({ active, order, counts, handoff, save, select, dismiss, openTasksCount, partners }: StripProps & MoreActions & {
  handoff: string | null;
  save: (order: PhoneTab[]) => void;
  select: (id: PhoneTab | "settings" | "handoff" | "tasks") => void;
  dismiss: () => void;
}) {
  const gesture = useRef<Gesture | null>(null);
  const [preview, setPreview] = useState<{ order: PhoneTab[]; from: number } | null>(null);
  const result = preview?.order ?? order;
  const changed = order.some((id, i) => id !== PHONE_TABS[i]);
  function begin(e: PointerEvent<HTMLDivElement>, from: number) {
    if (!e.isPrimary || e.button !== 0 || gesture.current) return;
    const step = e.currentTarget.parentElement?.getBoundingClientRect().height;
    if (!step) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    gesture.current = { pointerId: e.pointerId, from, startY: e.clientY, step, to: from };
    setPreview({ order: [...order], from });
  }
  function drag(e: PointerEvent<HTMLDivElement>) {
    const g = gesture.current;
    if (!g || g.pointerId !== e.pointerId) return;
    const next = dragSlot(g.from, e.clientY - g.startY, g.step, order.length);
    if (next === g.to) return;
    g.to = next;
    setPreview({ order: movePhoneTab(order, g.from, g.to), from: g.from });
  }
  function end(e: PointerEvent<HTMLDivElement>, commit: boolean) {
    const g = gesture.current;
    if (!g || e.pointerId !== g.pointerId) return;
    gesture.current = null;
    setPreview(null);
    if (commit && g.to !== g.from) save(movePhoneTab(order, g.from, g.to));
  }
  return (
    <PocketModal
      open title="更多" subtitle={`前 ${PINNED_SLOTS} 项显示在底栏，拖动右侧手柄调整顺序`}
      className="phone-sheet phone-drawer" onOpenChange={open => { if (!open) dismiss(); }}
    >
      <div className="phone-drawer-scroll">
        <div className="phone-inset">
          {order.map((id, index) => {
            const label = PHONE_LABELS[id];
            const Icon = ICONS[id];
            const slot = result.indexOf(id);
            return (
              <div key={id} className={`phone-reorder-row${preview?.from === index ? " shifted" : ""}`}
                style={{ transform: `translateY(${(slot - index) * 100}%)` }}>
                <button type="button" className="phone-reorder-link" data-testid={`phone-more-${id}`} onClick={() => select(id)}>
                  <Icon size={22} aria-hidden />
                  <span>{label}</span>
                  <Badge n={phoneBadge(id, counts)} />
                  <small>{slot < PINNED_SLOTS ? `底栏 ${slot + 1}` : "更多"}</small>
                </button>
                {([-1, 1] as const).map(dir => (
                  result[slot + dir] ? (
                    <PocketIconButton
                      key={dir} aria-label={`${dir < 0 ? "上移" : "下移"}${label}`}
                      onClick={() => { if (!gesture.current) save(movePhoneTab(order, index, index + dir)); }}
                    >{dir < 0 ? <ChevronUp size={18} /> : <ChevronDown size={18} />}</PocketIconButton>
                  ) : <span key={dir} aria-hidden />
                ))}
                <div
                  className="phone-drag" data-testid={`phone-drag-${id}`}
                  aria-label={`调整${label}顺序`} role="slider" aria-orientation="vertical" tabIndex={0}
                  aria-valuemin={1} aria-valuemax={order.length} aria-valuenow={slot + 1}
                  onKeyDown={e => {
                    if (e.key === "Escape" && gesture.current) {
                      e.preventDefault();
                      gesture.current = null;
                      setPreview(null);
                    }
                    if (gesture.current) return;
                    const dir = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
                    if (dir) { e.preventDefault(); if (order[index + dir]) save(movePhoneTab(order, index, index + dir)); }
                  }}
                  onPointerDown={e => begin(e, index)} onPointerMove={drag}
                  onPointerUp={e => end(e, true)} onPointerCancel={e => end(e, false)}
                  onLostPointerCapture={e => end(e, false)}
                ><GripHorizontal size={20} /></div>
              </div>
            );
          })}
        </div>
        <div className="phone-inset">
          {handoff ? (
            <button type="button" className="phone-setting-row" data-testid="phone-handoff" onClick={() => select("handoff")}>
              <MonitorDown size={21} /><span>接续电脑会话</span><ChevronRight size={18} />
            </button>
          ) : null}
          <button type="button" className="phone-setting-row" data-testid="phone-more-tasks" onClick={() => select("tasks")}>
            <ListChecks size={21} /><span>任务</span>
            {openTasksCount ? <small>{openTasksCount} 项待完成</small> : null}
            <ChevronRight size={18} />
          </button>
          {partners ? (
            <button type="button" className="phone-setting-row" data-testid="phone-more-partners"
              onClick={() => { dismiss(); partners.open(); }}>
              <Users size={21} /><span>伙伴</span>
              {partners.unread > 0 ? <small>{partners.unread} 条未读</small> : null}
              <ChevronRight size={18} />
            </button>
          ) : null}
          <button type="button" className="phone-setting-row" data-testid="phone-more-settings" onClick={() => select("settings")}>
            <Settings size={21} /><span>设置</span><ChevronRight size={18} />
          </button>
        </div>
      </div>
      <div className="between phone-preview-label">
        <span>底栏预览</span>
        {changed ? <PocketButton variant="ghost" size="sm" data-testid="phone-order-reset" onClick={() => save([...PHONE_TABS])}>恢复默认</PocketButton> : null}
      </div>
      <Strip active={active} order={result} counts={counts} />
    </PocketModal>
  );
}

export function PhoneNavigationWeb({ active, unread, onTab, onOpenAgent, onSettings, openTasksCount, partners }: MoreActions & {
  active: MobileTabId;
  unread: number;
  onTab: (id: MobileTabId) => void;
  onOpenAgent: (id: string) => void;
  onSettings: () => void;
}) {
  const { count } = useWebSessionInbox();
  const counts = { agents: count, assistant: unread };
  const [order, setOrder] = useState<PhoneTab[]>(readOrder);
  const [drawer, setDrawer] = useState<{ handoff: string | null } | null>(null);
  const [calendar, setCalendar] = useState(false);
  function save(next: PhoneTab[]) {
    setOrder(next);
    try { localStorage.setItem(KEY, JSON.stringify(next)); } catch { /* Private mode keeps the in-memory order. */ }
  }
  function select(id: PhoneSlot | "handoff" | "settings" | "tasks") {
    if (id === "more") return setDrawer({ handoff: getHandoff() });
    setDrawer(null);
    if (id === "settings") return onSettings();
    if (id === "calendar") return setCalendar(true);
    if (id === "handoff") {
      const key = drawer?.handoff;
      if (key && getHandoff(key) === key) onOpenAgent(key);
      return;
    }
    if (id === "assistant") recordLocalFocusPosition({ workbenchMode: "assistant" });
    if (id === "agents") recordLocalFocusPosition({ workbenchMode: "work" });
    onTab(id);
  }
  return (
    <>
      <nav className="phone-dock" aria-label="主导航" data-testid="experimental-mobile-tabbar">
        <Strip active={active} order={order} counts={counts} select={select} />
      </nav>
      {drawer ? (
        <MoreDrawer
          active={active} order={order} counts={counts} save={save}
          openTasksCount={openTasksCount} partners={partners}
          handoff={drawer.handoff} select={select} dismiss={() => setDrawer(null)}
        />
      ) : null}
      {calendar ? <PhoneCalendarWeb onClose={() => setCalendar(false)} /> : null}
    </>
  );
}
