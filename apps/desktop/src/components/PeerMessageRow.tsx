import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ArrowLeft, ChevronDown, ChevronUp, Bot, X } from "lucide-react";
import { livePeer, peerLabel, resolvePeerAgent, sanitizePlausibleModelId, type PeerRow, type PeerAgentRef } from "@herdr-pocket/protocol";
import { createStore, findAgent, liveStore } from "../lib/store";
import { rpcCall } from "../lib/relay";
import { peerPane } from "../lib/peerPane";
import { focusTabPane, focusedLeafOfTab, openAgentTab, shellStore, tabLeaves } from "../shell/shellStore";
import { ModelBrandIcon } from "./ModelBrandIcon";
import { PocketButton, PocketIconButton, PocketTextarea, useToast } from "./PocketUI";

const useIsomorphicLayoutEffect = typeof document !== "undefined" ? useLayoutEffect : useEffect;

/** Bubbling DOM event notifying the enclosing `.chat-scroll` container BEFORE a peer card expands/collapses. */
export const POCKET_PEER_CARD_TOGGLE_EVENT = "pocket:peer-card-toggle";
export interface PocketPeerCardToggleDetail {
  rowId: string;
  expanding: boolean;
}

/** Comfort margin (px) keeping an expanded HRP card header & body framed cleanly inside `.chat-scroll`. */
const PEER_ANCHOR_TOP_MARGIN_PX = 14;
const PEER_ANCHOR_BOTTOM_MARGIN_PX = 16;
const PEER_ANCHOR_DRIFT_EPSILON_PX = 0.5;

export interface PeerCardAnchorGeometry {
  scrollTop: number;
  beforeOffsetInViewport: number;
  afterOffsetInViewport: number;
  cardHeightAfter: number;
  viewportHeight: number;
  expanding: boolean;
}

/**
 * Pure deterministic scroll anchor calculator for HRP peer card expand/collapse:
 * 1. First cancels any upward/downward top-edge drift so the card header stays pinned at its pre-toggle position.
 * 2. When expanding, if the newly revealed card bottom overflows the scroll viewport, gently nudges scrollTop
 *    only enough to reveal the expanded content WITHOUT ever pushing the card header past `PEER_ANCHOR_TOP_MARGIN_PX`
 *    and WITHOUT yanking to the bottom of the conversation.
 */
export function computePeerCardAnchorScrollTop(g: PeerCardAnchorGeometry): number {
  let nextScrollTop = g.scrollTop;
  let cardTopInViewport = g.afterOffsetInViewport;

  const drift = g.afterOffsetInViewport - g.beforeOffsetInViewport;
  if (Math.abs(drift) > PEER_ANCHOR_DRIFT_EPSILON_PX) {
    nextScrollTop += drift;
    cardTopInViewport -= drift;
  }

  // If the card header is clipped above the viewport top edge (e.g. user scrolled down through
  // a tall expanded card to click 收起, or clicked 展开 on a partially scrolled card), gently pull
  // the card header cleanly into frame at `PEER_ANCHOR_TOP_MARGIN_PX`.
  if (cardTopInViewport < PEER_ANCHOR_TOP_MARGIN_PX - PEER_ANCHOR_DRIFT_EPSILON_PX) {
    const pullUp = PEER_ANCHOR_TOP_MARGIN_PX - cardTopInViewport;
    const appliedPullUp = Math.min(nextScrollTop, pullUp);
    nextScrollTop -= appliedPullUp;
    cardTopInViewport += appliedPullUp;
  }

  if (g.expanding) {
    const cardBottomInViewport = cardTopInViewport + g.cardHeightAfter;
    const overflowBottom = cardBottomInViewport - (g.viewportHeight - PEER_ANCHOR_BOTTOM_MARGIN_PX);
    if (overflowBottom > PEER_ANCHOR_DRIFT_EPSILON_PX) {
      const maxDownKeepingHeader = Math.max(0, cardTopInViewport - PEER_ANCHOR_TOP_MARGIN_PX);
      const gentleDelta = Math.min(overflowBottom, maxDownKeepingHeader);
      if (gentleDelta > PEER_ANCHOR_DRIFT_EPSILON_PX) {
        nextScrollTop += gentleDelta;
      }
    }
  }

  return Math.max(0, nextScrollTop);
}

/** Threshold above which a single peer message offers a collapse toggle (preserving quiet short bubbles). */
const PEER_DISCLOSURE_MIN_CHARS = 90;
/** Default-expanded budget so ordinary HRP handoffs display completely without 2-line truncation. */
const PEER_DEFAULT_EXPAND_MAX_CHARS = 480;
const PEER_DEFAULT_EXPAND_MAX_LINES = 8;

function shouldDefaultExpandPeer(row: PeerRow): boolean {
  if (row.messages.length !== 1) return false;
  const text = row.messages[0]?.text ?? "";
  if (text.length > PEER_DEFAULT_EXPAND_MAX_CHARS) return false;
  const lineCount = text.split("\n").length;
  return lineCount <= PEER_DEFAULT_EXPAND_MAX_LINES;
}

export const PeerNavigator = createContext<((key: string) => void) | null>(null);
const navigation = createStore<{
  returning?: { row: string; origin: string; draft: string; scroll?: number; open: boolean; reply: boolean };
  jump?: {
    row: string;
    draft: string;
    open: boolean;
    reply: boolean;
    target: PeerAgentRef;
    source: PeerAgentRef;
    tab?: string;
    pane?: string;
    mobile?: boolean;
    scroll?: number;
    focus?: WeakRef<HTMLElement>;
  };
}>({});
let peerJumpNavigationInFlight = false;

function activeAgentKeyInShell(): string | null {
  const s = shellStore.get();
  if (s.workbenchMode !== "work") return null;
  const tab = s.tabs.find((t) => t.id === s.active);
  if (!tab) return null;
  const leaf = focusedLeafOfTab(tab);
  return leaf.content.kind === "agent" ? leaf.content.agentKey : null;
}

shellStore.subscribe(() => {
  if (peerJumpNavigationInFlight) return;
  const curJump = navigation.get().jump;
  if (!curJump || curJump.mobile) return;
  if (activeAgentKeyInShell() !== curJump.target.agent) {
    navigation.set({ jump: undefined });
  }
});

export function PeerReturn({ agentKey }: { agentKey: string }) {
  const mobileOpen = useContext(PeerNavigator);
  const mobileOpenRef = useRef(mobileOpen);
  mobileOpenRef.current = mobileOpen;
  const jump = navigation.use((s) => s.jump);
  const agents = liveStore.use((s) => s.agents);
  useEffect(() => {
    return () => {
      if (mobileOpenRef.current && navigation.get().jump?.target.agent === agentKey) {
        navigation.set({ jump: undefined });
      }
    };
  }, [agentKey]);
  if (
    jump?.target.agent !== agentKey ||
    jump.source.agent === agentKey ||
    !livePeer(jump.target, agents) ||
    !livePeer(jump.source, agents)
  ) {
    return null;
  }
  const name = peerLabel({ sender: jump.source, id: "" }, agents);
  return (
    <div className="peer-return" data-testid="peer-return-bar">
      <PocketButton
        title={`返回 ${name}`}
        variant="ghost"
        size="sm"
        onClick={() => {
          if (!livePeer(jump.source, liveStore.get().agents)) return;
          navigation.set({
            jump: undefined,
            returning: mobileOpen
              ? {
                  origin: jump.source.agent,
                  row: jump.row,
                  draft: jump.draft,
                  open: jump.open,
                  reply: jump.reply,
                  scroll: jump.scroll,
                }
              : undefined,
          });
          const tab = shellStore.get().tabs.find((t) => t.id === jump.tab);
          const leaf =
            tab &&
            tabLeaves(tab).find(
              (l) => l.id === jump.pane && l.content.kind === "agent" && l.content.agentKey === jump.source.agent,
            );
          if (mobileOpen) mobileOpen(jump.source.agent);
          else if (tab && leaf && shellStore.get().active === tab.id) focusTabPane(tab.id, leaf.id);
          else openAgentTab(jump.source.agent, "chat");
          requestAnimationFrame(() => {
            const el = jump.focus?.deref();
            const box = el?.closest(".chat-scroll");
            if (box && jump.scroll !== undefined) box.scrollTop = jump.scroll;
            el?.focus({ preventScroll: true });
          });
        }}
      >
        <ArrowLeft size={14} aria-hidden="true" />
        <span>返回</span>
        <span className="peer-return-name truncate">{name}</span>
      </PocketButton>
      <PocketIconButton size="sm" aria-label="关闭返回提示" onClick={() => navigation.set({ jump: undefined })}>
        <X size={13} />
      </PocketIconButton>
    </div>
  );
}

export function PeerMessageRow({
  row,
  origin,
  renderBody,
}: {
  row: PeerRow;
  origin?: string;
  renderBody?: (text: string) => ReactNode;
}) {
  const agents = liveStore.use((s) => s.agents);
  const tab = shellStore.use((s) => s.tabs.find((t) => t.id === s.active));
  const { sender } = row.peer;
  const target = resolvePeerAgent(sender, agents, origin);
  const resolvedRef: PeerAgentRef =
    sender.programPid || sender.sessionKey || !target
      ? sender
      : {
          agent: target.key,
          sessionKey: target.sessionKey,
          programPid: target.programPid,
          sessionClearedAt: target.sessionClearedAt,
        };
  const label = peerLabel(row.peer, agents, origin);
  const mobileOpen = useContext(PeerNavigator);
  const pane =
    !mobileOpen && target && origin && !tab?.split?.zoomedPaneId
      ? peerPane(tab?.split?.root, origin, target.key)
      : undefined;
  const saved = navigation.get().returning;
  const restore = saved && saved.origin === origin && saved.row === row.id ? saved : undefined;
  const [open, setOpen] = useState(restore?.open ?? shouldDefaultExpandPeer(row)),
    [reply, setReply] = useState(restore?.reply ?? false),
    [draft, setDraft] = useState(restore?.draft ?? ""),
    [busy, setBusy] = useState(false);
  const body = useRef<HTMLElement>(null);
  const pendingToggleAnchorRef = useRef<{
    scroller: HTMLElement;
    beforeOffsetInViewport: number;
    expanding: boolean;
  } | null>(null);
  useIsomorphicLayoutEffect(() => {
    const pending = pendingToggleAnchorRef.current;
    if (!pending) return;
    pendingToggleAnchorRef.current = null;
    const cardEl = body.current;
    const { scroller, beforeOffsetInViewport, expanding } = pending;
    if (!cardEl || !scroller.isConnected) return;
    const cardRect = cardEl.getBoundingClientRect();
    const scrollerRect = scroller.getBoundingClientRect();
    if (scrollerRect.height <= 0) return;
    const targetScrollTop = computePeerCardAnchorScrollTop({
      scrollTop: scroller.scrollTop,
      beforeOffsetInViewport,
      afterOffsetInViewport: cardRect.top - scrollerRect.top,
      cardHeightAfter: cardRect.height,
      viewportHeight: scrollerRect.height,
      expanding,
    });
    if (Math.abs(targetScrollTop - scroller.scrollTop) > PEER_ANCHOR_DRIFT_EPSILON_PX) {
      scroller.scrollTop = targetScrollTop;
    }
  }, [open]);
  const handleToggleExpand = () => {
    const nextOpen = !open;
    const cardEl = body.current;
    const scroller = cardEl?.closest<HTMLElement>(".chat-scroll") ?? null;
    if (cardEl && scroller) {
      const cardRect = cardEl.getBoundingClientRect();
      const scrollerRect = scroller.getBoundingClientRect();
      pendingToggleAnchorRef.current = {
        scroller,
        beforeOffsetInViewport: cardRect.top - scrollerRect.top,
        expanding: nextOpen,
      };
      // Notify enclosing chat scroll controller SYNCHRONOUSLY before DOM height changes so
      // stick-to-bottom / ResizeObserver / pinned_bottom_drift never yank focus away.
      cardEl.dispatchEvent(
        new CustomEvent<PocketPeerCardToggleDetail>(POCKET_PEER_CARD_TOGGLE_EVENT, {
          bubbles: true,
          detail: { rowId: row.id, expanding: nextOpen },
        }),
      );
    }
    setOpen(nextOpen);
  };
  useEffect(() => {
    if (!restore || navigation.get().returning !== restore) return;
    navigation.set({ returning: undefined });
    const button = body.current?.querySelector<HTMLElement>(".peer-sender");
    const box = body.current?.closest(".chat-scroll");
    requestAnimationFrame(() => {
      if (box && restore.scroll !== undefined) box.scrollTop = restore.scroll;
      button?.focus({ preventScroll: true });
    });
  }, [restore]);
  const sending = useRef(false);
  const toast = useToast();
  const last = row.messages.at(-1)!;
  const expandable =
    row.messages.length > 1 || last.text.length > PEER_DISCLOSURE_MIN_CHARS || last.text.includes("\n");
  const jump = (button: HTMLElement) => {
    const a = origin && findAgent(origin);
    const live = resolvePeerAgent(sender, liveStore.get().agents, origin);
    if (!a || !target || !live) return;
    const source = {
      agent: a.key,
      sessionKey: a.sessionKey,
      programPid: a.programPid,
      sessionClearedAt: a.sessionClearedAt,
    };
    const jumpTarget: PeerAgentRef =
      sender.programPid || sender.sessionKey
        ? sender
        : {
            agent: live.key,
            sessionKey: live.sessionKey,
            programPid: live.programPid,
            sessionClearedAt: live.sessionClearedAt,
          };
    peerJumpNavigationInFlight = true;
    try {
      navigation.set({
        returning: undefined,
        jump: {
          row: row.id,
          draft,
          open,
          reply,
          target: jumpTarget,
          source,
          tab: tab?.id,
          pane: pane?.origin ?? button.closest<HTMLElement>("[data-pane-id]")?.dataset.paneId,
          mobile: Boolean(mobileOpen),
          scroll: button.closest(".chat-scroll")?.scrollTop,
          focus: new WeakRef(button),
        },
      });
      if (mobileOpen) mobileOpen(live.key);
      else if (pane && tab) focusTabPane(tab.id, pane.id);
      else openAgentTab(live.key, "chat");
    } finally {
      peerJumpNavigationInFlight = false;
    }
  };
  async function send() {
    const live = resolvePeerAgent(sender, liveStore.get().agents, origin);
    if (!target || !draft.trim() || sending.current || !live) return;
    sending.current = true;
    setBusy(true);
    try {
      await rpcCall(live.deviceId, "agent.operatorMessage", { target: resolvedRef, text: draft });
      setDraft("");
      setReply(false);
      toast(`已提交给 ${label}`);
    } catch {
      toast("未确认提交，已保留草稿", true);
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }
  const senderHarness = target?.harness;
  const senderModel = target?.model;
  return (
    <section
      ref={body}
      data-chat-pos={row.pos}
      data-turn-row-id={row.id}
      className="peer-row"
      aria-label="协作消息"
    >
      <div className="peer-head">
        <PocketButton
          className="peer-sender"
          variant="ghost"
          size="sm"
          disabled={!origin || !target}
          title={target ? `查看 ${label}（右键可快速回复）` : "原会话已离线或变更"}
          aria-expanded={reply}
          aria-keyshortcuts="Shift+F10"
          onContextMenu={(e) => {
            e.preventDefault();
            e.stopPropagation();
            if (target) setReply(!reply);
          }}
          onKeyDown={(e) => {
            if (e.key !== "ContextMenu" && !(e.shiftKey && e.key === "F10")) return;
            e.preventDefault();
            e.stopPropagation();
            setReply(!reply);
          }}
          onClick={(e) => jump(e.currentTarget)}
        >
          {senderHarness || senderModel ? (
            <ModelBrandIcon provider={senderHarness} model={sanitizePlausibleModelId(senderModel)} size={13} />
          ) : (
            <Bot size={13} aria-hidden="true" />
          )}
          <span className="truncate">{label}</span>
          {pane && <span className="peer-direction">{pane.side}</span>}
        </PocketButton>
        {!target && (
          <span className="peer-direction" title="原会话已离线或变更">
            不可用
          </span>
        )}
      </div>
      {(open ? row.messages : [last]).map((msg) => {
        const isCollapsed = !open && expandable;
        return (
          <div key={msg.id} className={isCollapsed ? "peer-body is-short" : "peer-body"}>
            {renderBody && !isCollapsed ? renderBody(msg.text) : msg.text}
          </div>
        );
      })}
      {expandable && (
        <div className="peer-foot">
          <span className="peer-foot-meta mono">
            {row.messages.length > 1
              ? open
                ? `共 ${row.messages.length} 条协作消息`
                : `还有 ${row.messages.length - 1} 条较早消息`
              : !row.peer.channelLabel || row.peer.channelLabel === "HRP 协作"
                ? row.peer.isReply
                  ? "Atma 协作回复"
                  : "Atma 协作"
                : row.peer.channelLabel === "HRP 协作回复"
                  ? "Atma 协作回复"
                  : row.peer.channelLabel}
          </span>
          <PocketButton
            className="peer-fold"
            variant="ghost"
            size="sm"
            aria-expanded={open}
            onClick={handleToggleExpand}
          >
            {open ? "收起" : row.messages.length > 1 ? `查看全部 ${row.messages.length} 条` : "展开全文"}
            {open ? <ChevronUp size={12} aria-hidden="true" /> : <ChevronDown size={12} aria-hidden="true" />}
          </PocketButton>
        </div>
      )}
      {reply && (
        <div className="peer-reply">
          <PocketTextarea
            aria-label={`回复 ${label}`}
            placeholder={`回复 ${label}`}
            autoFocus
            rows={2}
            value={draft}
            disabled={busy}
            maxLength={4096}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.nativeEvent.isComposing) return;
              if (e.key === "Escape") setReply(false);
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                void send();
              }
            }}
          />
          <PocketButton
            size="sm"
            variant="soft"
            aria-label={`发给 ${label}`}
            disabled={!target || busy || !draft.trim()}
            onClick={() => void send()}
          >
            <span className="truncate">{busy ? "提交中…" : "发送"}</span>
          </PocketButton>
        </div>
      )}
    </section>
  );
}
