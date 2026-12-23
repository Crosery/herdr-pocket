import { memo, useState } from "react";
import { ChevronDown, ChevronUp, History } from "lucide-react";
import type { AssistantItem } from "@herdr-pocket/protocol";
import type { AckIncidentResult } from "../lib/assistant";
import { AssistantInlineProseNotice } from "./AssistantInlineProseNotice";

const SHOW_FOOTER_COLLAPSE_MIN_ITEMS = 4;

/**
 * Bidirectional 1-click collapsible strip for runs of >= 3 consecutive routine Tier-0
 * background notices. Collapses by default to one calm monochrome line and expands
 * inline to full `<AssistantInlineProseNotice />` entries with immediate collapse back.
 */
export const QuietBackgroundNoticeGroup = memo(function QuietBackgroundNoticeGroup({
  items,
  onOpenAgent,
  onOpenTask,
  onOpenFile,
  onAckIncident,
  onPrefillReply,
}: {
  items: readonly AssistantItem[];
  onOpenAgent: (key: string) => void;
  onOpenTask: (taskId?: string) => void;
  onOpenFile?: (target: string, linkedAgentKey?: string) => void;
  onAckIncident?: (incidentKey: string) => Promise<AckIncidentResult | void> | void;
  onPrefillReply?: (prompt: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);

  if (items.length === 0) return null;

  if (!expanded) {
    return (
      <div
        className="bubble-row assistant asst-quiet-group-bar"
        data-testid="quiet-background-notice-group"
        data-expanded="0"
        data-count={items.length}
      >
        <button
          type="button"
          className="asst-quiet-group-toggle"
          data-testid="quiet-background-notice-toggle"
          aria-expanded={false}
          onClick={() => setExpanded(true)}
        >
          <History size={13} className="asst-quiet-group-icon" aria-hidden="true" />
          <span className="asst-quiet-group-label">
            已收起 {items.length} 条后台巡检记录 · 展开查看
          </span>
          <ChevronDown size={13} className="asst-quiet-group-chevron" aria-hidden="true" />
        </button>
      </div>
    );
  }

  return (
    <div
      className="bubble-row assistant asst-quiet-group-expanded"
      data-testid="quiet-background-notice-group"
      data-expanded="1"
      data-count={items.length}
    >
      <button
        type="button"
        className="asst-quiet-group-toggle is-open"
        data-testid="quiet-background-notice-toggle"
        aria-expanded={true}
        onClick={() => setExpanded(false)}
      >
        <History size={13} className="asst-quiet-group-icon" aria-hidden="true" />
        <span className="asst-quiet-group-label">收起 {items.length} 条后台巡检记录</span>
        <ChevronUp size={13} className="asst-quiet-group-chevron" aria-hidden="true" />
      </button>

      <div className="asst-quiet-group-list" data-testid="quiet-background-notice-list">
        {items.map((item) => {
          if (!item.notice) return null;
          const normalizedNotice =
            item.triageTier !== undefined && item.notice.triageTier === undefined
              ? { ...item.notice, triageTier: item.triageTier }
              : item.notice;
          return (
            <AssistantInlineProseNotice
              key={item.id}
              notice={normalizedNotice}
              onOpenAgent={onOpenAgent}
              onOpenTask={onOpenTask}
              onOpenFile={onOpenFile ? (target) => onOpenFile(target, normalizedNotice.agent) : undefined}
              onAckIncident={onAckIncident}
              onPrefillReply={onPrefillReply}
            />
          );
        })}
      </div>

      {items.length >= SHOW_FOOTER_COLLAPSE_MIN_ITEMS ? (
        <button
          type="button"
          className="asst-quiet-group-toggle is-open is-footer"
          data-testid="quiet-background-notice-collapse-footer"
          aria-expanded={true}
          onClick={() => setExpanded(false)}
        >
          <ChevronUp size={13} className="asst-quiet-group-chevron" aria-hidden="true" />
          <span className="asst-quiet-group-label">收起 {items.length} 条后台巡检记录</span>
        </button>
      ) : null}
    </div>
  );
});
