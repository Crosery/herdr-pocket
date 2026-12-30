import { Fragment, useEffect, useLayoutEffect, useState, type ReactNode, type RefObject } from "react";
import { CircleAlert, CircleHelp, PauseCircle, RefreshCw, SlidersHorizontal } from "lucide-react";
import type { AssistantItem } from "@herdr-pocket/protocol";
import { addDaysToDateKey, formatDateKey } from "../lib/taskBoardStore";
import type { DirectRecovery, DirectTurn } from "./CollabBotDirectStage";
import type { useComposerInput } from "../lib/composerKeys";
import { PocketButton } from "./PocketUI";

// Local midnight isn't necessarily 24 hours away. Recheck after sleep or time-zone changes.
function useLocalToday(enabled: boolean) {
  const [today, setToday] = useState(() => formatDateKey(Date.now()));
  useEffect(() => {
    if (!enabled) return;
    let timer: number;
    const sync = () => {
      window.clearTimeout(timer);
      const now = Date.now();
      setToday(formatDateKey(now));
      const next = new Date(now);
      next.setHours(24, 0, 0, 0);
      timer = window.setTimeout(sync, next.getTime() - now);
    };
    sync();
    window.addEventListener("focus", sync);
    document.addEventListener("visibilitychange", sync);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("focus", sync);
      document.removeEventListener("visibilitychange", sync);
    };
  }, [enabled]);
  return today;
}

const receipts = {
  failed: { title: "回复失败", Icon: CircleAlert },
  stopped: { title: "回复已停止", Icon: PauseCircle },
  unverified: { title: "回复状态待核实", Icon: CircleHelp },
} as const;

function DirectFailureCard({ recovery, time }: { recovery: DirectRecovery; time: string }) {
  const { runStatus, failureReason, reason, canRetry, pending, retry, changeModelAndRetry } = recovery;
  const { title, Icon } = receipts[runStatus];
  const disabled = !canRetry || pending;
  return (
    <section className="asst-direct-failure" aria-label={title} aria-busy={pending}
      data-testid="assistant-direct-failure" data-run-status={runStatus}>
      <div className="asst-direct-failure-head">
        <Icon size={15} aria-hidden="true" />
        <strong>{title}</strong>
        <span className="num">{time}</span>
      </div>
      {failureReason && <p>{failureReason}</p>}
      {reason && reason !== failureReason && <p role="status">{reason}</p>}
      <div className="asst-direct-failure-actions">
        <PocketButton size="sm" variant="soft" disabled={disabled} data-testid="assistant-direct-retry"
          onClick={event => { if (event.detail <= 1) retry(); }}>
          <RefreshCw size={13} aria-hidden="true" />重试
        </PocketButton>
        <PocketButton size="sm" variant="ghost" disabled={disabled} data-testid="assistant-direct-change-model"
          onClick={event => { if (event.detail <= 1) changeModelAndRetry(); }}>
          <SlidersHorizontal size={13} aria-hidden="true" />换模型重试
        </PocketButton>
      </div>
    </section>
  );
}

/** Preserve the incoming order and bubble identity even when paging inserts an older day.
 * Recovery identity comes only from the direct conversation, never the message body. */
export function AssistantConversationRows({ items, recoveries, clock, render }: {
  items: readonly AssistantItem[];
  recoveries?: ReadonlyMap<string, DirectRecovery>;
  clock: (ts: number) => string;
  render: (item: AssistantItem, promptTs?: number) => ReactNode;
}) {
  const starts = new Map<number, string>();
  let lastDay: string | undefined;
  items.forEach(({ ts }, index) => {
    const date = new Date(ts);
    if (!(ts > 0) || !Number.isFinite(date.getTime())) return;
    const key = formatDateKey(date);
    if (key !== lastDay) starts.set(index, key);
    lastDay = key;
  });
  const crossesDays = starts.size > 1;
  const today = useLocalToday(crossesDays);
  const yesterday = addDaysToDateKey(today, -1);
  let promptTs: number | undefined;
  return items.map((item, index) => {
    if (item.role === "user") promptTs = item.ts;
    const key = crossesDays && starts.get(index);
    const recovery = recoveries?.get(item.id);
    return (
      <Fragment key={item.id}>
        {key && <time className="asst-day-divider" data-testid="assistant-day-divider" dateTime={key}>
          {key === today ? "今天" : key === yesterday ? "昨天" : key}
        </time>}
        {recovery ? <DirectFailureCard recovery={recovery} time={clock(item.ts)} /> : render(item, promptTs)}
      </Fragment>
    );
  });
}

// An older server can offer the original question back to this topic, never submit it.
// Read the live textarea too: composition and unsynced input can precede React state.
export function useDirectRetryPrefill(
  register: DirectTurn["setRetryPrefill"] | undefined,
  composer: RefObject<ReturnType<typeof useComposerInput> | null>,
  sendLock: RefObject<boolean>,
  occupied: boolean,
  setDraft: (text: string) => void,
) {
  useLayoutEffect(() => {
    if (!register) return;
    let current = true;
    register(question => {
      const api = composer.current;
      if (!current || occupied || sendLock.current || !question.trim() || !api?.textareaRef.current?.isConnected ||
          api.isImeGuarded({}) || api.readValue()) return false;
      setDraft(question);
      api.applyValue(question);
      return true;
    });
    return () => { current = false; register(null); };
  }, [register, composer, sendLock, occupied, setDraft]);
}
