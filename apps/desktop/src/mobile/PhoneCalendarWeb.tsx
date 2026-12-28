import { useEffect, useState } from "react";
import { CalendarDays, ChevronLeft, ChevronRight } from "lucide-react";
import { pendingSchedule, sessionPreview } from "../../../mobile/src/lib/sessionAttention";
import { PocketButton, PocketIconButton, PocketModal } from "../components/PocketUI";
import { assistantStore } from "../lib/assistant";
import { botCollaborationStore, loadNeedsYouSnapshot } from "../lib/botCollaborationClient";
import { addDaysToDateKey, formatDateKey, syncTaskBoard, taskBoardStore } from "../lib/taskBoardStore";
import { reviewWebSchedule } from "./useWebSessionInbox";

const LABEL = { todo: "待办", doing: "进行中", review: "待确认", done: "已完成" };

export function PhoneCalendarWeb({ onClose }: { onClose: () => void }) {
  const [day, setDay] = useState(() => formatDateKey());
  const [error, setError] = useState<string | null>(null);
  const tasks = taskBoardStore.use(s => s.tasks);
  const timeline = assistantStore.use(s => s.items);
  const reminders = assistantStore.use(s => s.reminders);
  const overview = botCollaborationStore.use(s => s.needsYou);
  const pending = overview?.items.filter(row => pendingSchedule(row, timeline)) ?? [];
  const scheduled = tasks.filter(task => task.dateKey === day)
    .sort((a, b) => (a.scheduledTime ?? "").localeCompare(b.scheduledTime ?? ""));
  const due = reminders.filter(row => row.dueAt && formatDateKey(row.dueAt) === day);
  const today = formatDateKey();
  useEffect(() => {
    void syncTaskBoard();
    void loadNeedsYouSnapshot();
  }, []);
  return (
    <PocketModal open title="日历" subtitle="日程与定时提醒" className="phone-sheet" onOpenChange={open => { if (!open) onClose(); }}>
      <div className="phone-date">
        <PocketIconButton tooltip="前一天" onClick={() => setDay(addDaysToDateKey(day, -1))}><ChevronLeft size={18} /></PocketIconButton>
        <strong><CalendarDays size={18} />{day}</strong>
        <PocketIconButton tooltip="后一天" onClick={() => setDay(addDaysToDateKey(day, 1))}><ChevronRight size={18} /></PocketIconButton>
      </div>
      <div className="phone-agenda">
        {day !== today ? <PocketButton size="sm" variant="soft" onClick={() => setDay(today)}>回到今天</PocketButton> : null}
        {!scheduled.length && !due.length ? <p className="muted">这一天还没有日程</p> : null}
        {scheduled.map(task => (
          <div className="phone-agenda-item" key={task.id}>
            <small>{task.scheduledTime || "全天"} · {LABEL[task.status]}</small>
            <strong>{sessionPreview(task.title)}</strong>
            {task.goal ? <span>{sessionPreview(task.goal)}</span> : null}
          </div>
        ))}
        {due.map(row => (
          <div className="phone-agenda-item" key={row.id}>
            <small>{new Date(row.dueAt!).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })} · 提醒</small>
            <strong>{sessionPreview(row.text)}</strong>
          </div>
        ))}
        {error ? <span role="alert">{error}</span> : null}
        {pending.length ? <strong>日程待查看 · {pending.length}</strong> : null}
        {pending.map(row => (
          <div className="phone-agenda-item" key={row.id}>
            <strong>{sessionPreview(row.title)}</strong>
            <span>{sessionPreview(row.summary)}</span>
            <PocketButton size="sm" variant="soft" onClick={() => void reviewWebSchedule(row).then(setError)}>已查看</PocketButton>
          </div>
        ))}
      </div>
    </PocketModal>
  );
}
