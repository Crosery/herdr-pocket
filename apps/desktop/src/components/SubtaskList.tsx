import { memo, useId, useMemo, useRef, useState } from "react";
import { Check, ChevronRight, CircleAlert, GitFork, PanelRightOpen } from "lucide-react";
import { type SubSession } from "@herdr-pocket/protocol";
import { subLabel, statusText, subtaskSummary, uniqueSubtasks } from "../lib/subtaskPresentation";
import { PocketButton, PocketIconButton } from "./PocketUI";
import "../styles/subtask-list.css";

interface Props {
  sessions: readonly SubSession[];
  onOpenSub: (session: SubSession) => void;
  onOpenSubAside?: (session: SubSession) => void;
}

function SubtaskRow({ sub, onOpenSub, onOpenSubAside, sharedStatus }: Omit<Props, "sessions"> & { sub: SubSession; sharedStatus?: boolean }) {
  const label = subLabel(sub);
  return (
    <div className="subtask-row" data-state={sub.status}>
      <PocketButton variant="ghost" size="sm" className="subtask-open"
        aria-label={"打开子任务 " + label + "，" + statusText(sub.status)}
        title={label} onClick={() => onOpenSub(sub)}>
        <span className="subtask-mark" aria-hidden="true">
          {sub.status === "done" ? <Check size={14} /> : sub.status === "failed"
            ? <CircleAlert size={14} /> : <span className="subtask-dot" />}
        </span>
        <span className="subtask-name truncate">{label}</span>
        {!sharedStatus && <span className="subtask-state">{statusText(sub.status)}</span>}
        <ChevronRight size={14} aria-hidden="true" />
      </PocketButton>
      {onOpenSubAside ? (
        <PocketIconButton size="sm" className="subtask-aside" tooltip="在侧边栏打开"
          aria-label={"在侧边栏打开 " + label} onClick={() => onOpenSubAside(sub)}>
          <PanelRightOpen size={15} />
        </PocketIconButton>
      ) : null}
    </div>
  );
}

/** One local disclosure for a group; single tasks stay directly actionable.
 * Keep source order even when worker status changes during keyboard navigation. */
export const SubtaskList = memo(function SubtaskList({ sessions, ...actions }: Props) {
  const entries = useMemo(() => uniqueSubtasks(sessions), [sessions]);
  const [open, setOpen] = useState(false);
  const id = useId();
  const header = useRef<HTMLDivElement>(null);
  if (!entries.length) return null;
  if (entries.length === 1) return <div className="subtasks"><SubtaskRow sub={entries[0]!} {...actions} /></div>;
  const states = subtaskSummary(entries);
  const names = entries.map(subLabel);
  return (
    <div className="subtasks" onKeyDown={event => {
      if (!open || event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      header.current?.querySelector("button")?.focus();
    }}>
      <div ref={header}>
        <PocketButton variant="ghost" size="sm" aria-expanded={open} aria-controls={id}
          className="subtask-toggle" onClick={() => setOpen(value => !value)}>
          <GitFork size={15} aria-hidden="true" />
          <span className="subtask-title">{entries.length} 个子任务</span>
          <span className="subtask-counts">
            {states.map(({ state, count, label }) => (
              <span data-state={state} key={state}>
                <span className="subtask-dot" />{states.length > 1 ? count + " " : ""}{label}
              </span>
            ))}
          </span>
          {!open ? <span className="subtask-preview truncate" aria-hidden="true">{names.join("、")}</span> : null}
          <ChevronRight className="subtask-arrow" size={14} aria-hidden="true" />
        </PocketButton>
      </div>
      <div id={id} hidden={!open} className="subtask-rows">
        {open && entries.map(sub => <SubtaskRow key={sub.key} sub={sub} sharedStatus={states.length === 1} {...actions} />)}
      </div>
    </div>
  );
});
