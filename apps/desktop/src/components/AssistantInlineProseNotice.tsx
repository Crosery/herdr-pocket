import { memo, useCallback, useMemo, useState } from "react";
import { ArrowUpRight, Check, ChevronDown, ChevronRight, X } from "lucide-react";
import {
  channelDisplayLabel,
  verdictToAnchorStatus,
  type AssistantCollapsibleDetail,
  type AssistantInlineAction,
  type AssistantInlineAnchor,
  type AssistantOrigin,
  type Notice,
} from "@herdr-pocket/protocol";
import {
  anchorStatusLabel,
  formatDeliveredChannelsLabel,
  formatOriginSourceBadge,
  isInlineProseNotice,
  splitProseWithAnchors,
  type ProseSegment,
} from "../lib/assistantInlineProse";
import { RichMarkdown } from "../lib/markdown";

export {
  anchorStatusLabel,
  formatDeliveredChannelsLabel,
  formatOriginSourceBadge,
  isInlineProseNotice,
  splitProseWithAnchors,
  type ProseSegment,
};

function fmtInlineClock(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export const AssistantOriginChip = memo(function AssistantOriginChip({
  origin,
}: {
  origin?: AssistantOrigin;
}) {
  const label = useMemo(() => formatOriginSourceBadge(origin), [origin]);
  if (!label) return null;
  return (
    <span className="asst-origin-tag" data-testid="assistant-origin-tag" data-channel={origin?.channel ?? ""}>
      <span className="asst-origin-tag-dot" aria-hidden="true" />
      <span className="truncate">{label}</span>
    </span>
  );
});

const InlineAnchorButton = memo(function InlineAnchorButton({
  anchor,
  onActivate,
}: {
  anchor: AssistantInlineAnchor;
  onActivate: (anchor: AssistantInlineAnchor) => void;
}) {
  const channelPrefix =
    anchor.channel &&
    anchor.channel !== "app" &&
    anchor.channel !== "system" &&
    !anchor.label.includes(channelDisplayLabel(anchor.channel))
      ? channelDisplayLabel(anchor.channel)
      : null;
  const fullTitle = anchor.detail || `${anchorStatusLabel(anchor.status)} · ${anchor.label}`;
  return (
    <button
      type="button"
      className={`asst-inline-anchor is-${anchor.status}`}
      data-testid="inline-prose-anchor"
      data-anchor-id={anchor.id}
      data-anchor-status={anchor.status}
      data-channel={anchor.channel ?? ""}
      title={fullTitle}
      onClick={() => onActivate(anchor)}
    >
      <span className={`asst-inline-dot is-${anchor.status}`} aria-hidden="true" />
      {channelPrefix ? <span className="asst-inline-anchor-ch">{channelPrefix}</span> : null}
      <span className="asst-inline-anchor-label">{anchor.label}</span>
      <ArrowUpRight size={11} className="asst-inline-anchor-arrow" aria-hidden="true" />
    </button>
  );
});

export const AssistantInlineExtras = memo(function AssistantInlineExtras({
  anchors,
  collapsibleDetails,
  actions,
  incidentKey,
  acknowledged,
  onOpenAgent,
  onOpenTask,
  onOpenFile,
  onAckIncident,
}: {
  anchors?: readonly AssistantInlineAnchor[];
  collapsibleDetails?: readonly AssistantCollapsibleDetail[];
  actions?: readonly AssistantInlineAction[];
  incidentKey?: string;
  acknowledged?: boolean;
  onOpenAgent: (key: string) => void;
  onOpenTask: (taskId?: string) => void;
  onOpenFile?: (target: string) => void;
  onAckIncident?: (incidentKey: string) => Promise<void> | void;
}) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [peekAnchor, setPeekAnchor] = useState<AssistantInlineAnchor | null>(null);
  const [acking, setAcking] = useState(false);

  const activateAnchor = useCallback(
    (anchor: AssistantInlineAnchor) => {
      if (anchor.targetKind === "agent" && anchor.targetId) {
        onOpenAgent(anchor.targetId);
        return;
      }
      if (anchor.targetKind === "task") {
        onOpenTask(anchor.targetId);
        return;
      }
      if (anchor.targetKind === "file" && anchor.targetId && onOpenFile) {
        onOpenFile(anchor.targetId);
        return;
      }
      setPeekAnchor((prev) => (prev?.id === anchor.id ? null : anchor));
    },
    [onOpenAgent, onOpenFile, onOpenTask],
  );

  const handleAction = useCallback(
    async (act: AssistantInlineAction) => {
      if (act.kind === "ack") {
        const key = act.targetId || incidentKey;
        if (!key || !onAckIncident || acking) return;
        setAcking(true);
        try {
          await onAckIncident(key);
        } finally {
          setAcking(false);
        }
        return;
      }
      if (act.kind === "open_agent" && act.targetId) {
        onOpenAgent(act.targetId);
        return;
      }
      if (act.kind === "open_task") {
        onOpenTask(act.targetId);
      }
    },
    [acking, incidentKey, onAckIncident, onOpenAgent, onOpenTask],
  );

  const visibleActions = useMemo(() => {
    if (!actions?.length) return [];
    if (acknowledged) return actions.filter((a) => a.kind !== "ack");
    return actions;
  }, [acknowledged, actions]);

  const hasDetails = Boolean(collapsibleDetails && collapsibleDetails.length > 0);
  const hasAnchors = Boolean(anchors && anchors.length > 0);
  if (!hasAnchors && !hasDetails && visibleActions.length === 0 && !peekAnchor) return null;

  return (
    <div className="asst-inline-extras">
      {hasAnchors ? (
        <div className="asst-inline-anchor-strip">
          {anchors!.map((a) => (
            <InlineAnchorButton key={a.id} anchor={a} onActivate={activateAnchor} />
          ))}
        </div>
      ) : null}

      {peekAnchor ? (
        <div className="asst-inline-peek-box" data-testid="inline-prose-anchor-peek">
          <div className="asst-inline-peek-copy">
            <strong>{peekAnchor.label}</strong>
            <span>{peekAnchor.detail || (peekAnchor.targetId ? `会话标识：${peekAnchor.targetId}` : "已定位原渠道上下文")}</span>
          </div>
          <button
            type="button"
            className="asst-inline-peek-close"
            aria-label="收起来源预览"
            onClick={() => setPeekAnchor(null)}
          >
            <X size={12} />
          </button>
        </div>
      ) : null}

      {hasDetails ? (
        <div className="asst-inline-fold-wrap">
          <button
            type="button"
            className="asst-inline-fold-btn"
            data-testid="inline-prose-fold-toggle"
            aria-expanded={detailsOpen}
            onClick={() => setDetailsOpen((v) => !v)}
          >
            {detailsOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            <span>{detailsOpen ? "收起明细" : `展开明细（${collapsibleDetails!.length} 项）`}</span>
          </button>
          {detailsOpen ? (
            <div className="asst-inline-peek-list" data-testid="inline-prose-detail-list">
              {collapsibleDetails!.map((row) => {
                const clickable =
                  (row.targetKind === "agent" && Boolean(row.targetId)) || row.targetKind === "task";
                return (
                  <div key={row.id} className="asst-inline-peek-row">
                    <span className={`asst-inline-dot is-${row.status ?? "info"}`} aria-hidden="true" />
                    <div className="asst-inline-peek-row-text">
                      <span className="asst-inline-peek-row-label">{row.label}</span>
                      <span className="asst-inline-peek-row-summary">{row.summary}</span>
                    </div>
                    {clickable ? (
                      <button
                        type="button"
                        className="asst-inline-row-jump"
                        onClick={() => {
                          if (row.targetKind === "agent" && row.targetId) onOpenAgent(row.targetId);
                          else if (row.targetKind === "task") onOpenTask(row.targetId);
                        }}
                      >
                        <span>直达</span>
                        <ArrowUpRight size={11} />
                      </button>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ) : null}
        </div>
      ) : null}

      {visibleActions.length > 0 ? (
        <div className="asst-inline-action-row" data-testid="inline-prose-actions">
          {visibleActions.map((act) => (
            <button
              key={act.id}
              type="button"
              disabled={act.kind === "ack" && acking}
              className={`asst-inline-action-btn${act.primary ? " is-primary" : ""}`}
              data-testid={`inline-action-${act.kind}`}
              onClick={() => void handleAction(act)}
            >
              {act.kind === "ack" ? <Check size={12} /> : null}
              <span>{act.label}</span>
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
});

/**
 * Natural human-assistant inline prose notice:
 * - Natural Chinese prose first (no heavy stacked card boxes).
 * - Semantic light status dot (red = urgent, yellow = waiting, green = autonomous done).
 * - Clickable inline channel/task anchors (WeChat / Feishu / QQ / Terminal -> 1-click jump).
 * - Collapsible 1-line multi-task detail disclosure.
 * - Lightweight action buttons ONLY when genuine human confirmation or Ack-Stop is needed.
 */
export const AssistantInlineProseNotice = memo(function AssistantInlineProseNotice({
  notice,
  onOpenAgent,
  onOpenTask,
  onOpenFile,
  onAckIncident,
}: {
  notice: Notice;
  onOpenAgent: (key: string) => void;
  onOpenTask: (taskId?: string) => void;
  onOpenFile?: (target: string) => void;
  onAckIncident?: (incidentKey: string) => Promise<void> | void;
}) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [peekAnchor, setPeekAnchor] = useState<AssistantInlineAnchor | null>(null);
  const [acking, setAcking] = useState(false);

  const leadStatus = useMemo(
    () =>
      verdictToAnchorStatus(notice.verdict, {
        urgent: notice.urgent,
        triageTier: notice.triageTier,
        kind: notice.kind,
      }),
    [notice.kind, notice.triageTier, notice.urgent, notice.verdict],
  );

  const effectiveAnchors = useMemo<AssistantInlineAnchor[]>(() => {
    if (notice.anchors && notice.anchors.length > 0) return notice.anchors;
    const out: AssistantInlineAnchor[] = [];
    if (notice.origin && notice.origin.channel !== "app" && notice.origin.channel !== "system") {
      out.push({
        id: "origin",
        channel: notice.origin.channel,
        label: notice.origin.sender
          ? `${channelDisplayLabel(notice.origin.channel)} · ${notice.origin.sender}`
          : channelDisplayLabel(notice.origin.channel),
        status: leadStatus,
        targetKind: notice.origin.threadId ? "channel_thread" : "none",
        targetId: notice.origin.threadId,
      });
    }
    if (notice.agent) {
      out.push({
        id: "agent",
        channel: "terminal",
        label: notice.title.split("·")[0]?.trim() || notice.agent,
        status: leadStatus,
        targetKind: "agent",
        targetId: notice.agent,
      });
    } else if (notice.taskId) {
      out.push({
        id: "task",
        label: notice.title.split("·")[0]?.trim() || notice.title,
        status: leadStatus,
        targetKind: "task",
        targetId: notice.taskId,
      });
    }
    return out;
  }, [leadStatus, notice.agent, notice.anchors, notice.origin, notice.taskId, notice.title]);

  const { segments, unreferencedAnchors } = useMemo(
    () => splitProseWithAnchors(notice.body || notice.title, effectiveAnchors),
    [effectiveAnchors, notice.body, notice.title],
  );

  const collapsibleRows = useMemo<AssistantCollapsibleDetail[]>(() => {
    if (notice.collapsibleDetails && notice.collapsibleDetails.length > 0) {
      return notice.collapsibleDetails;
    }
    if (!notice.details?.trim()) return [];
    return notice.details
      .split("\n")
      .map((line) => line.replace(/^[-*•]\s+/, "").trim())
      .filter(Boolean)
      .map((line, idx) => ({
        id: `detail_${idx}`,
        label: `要点 ${idx + 1}`,
        status: leadStatus,
        summary: line,
      }));
  }, [leadStatus, notice.collapsibleDetails, notice.details]);

  const humanActions = useMemo<AssistantInlineAction[]>(() => {
    const raw = notice.actions ?? [];
    if (notice.acknowledged) {
      return raw.filter((a) => a.kind !== "ack");
    }
    return raw;
  }, [notice.acknowledged, notice.actions]);

  const activateAnchor = useCallback(
    (anchor: AssistantInlineAnchor) => {
      if (anchor.targetKind === "agent" && anchor.targetId) {
        onOpenAgent(anchor.targetId);
        return;
      }
      if (anchor.targetKind === "task") {
        onOpenTask(anchor.targetId);
        return;
      }
      if (anchor.targetKind === "file" && anchor.targetId && onOpenFile) {
        onOpenFile(anchor.targetId);
        return;
      }
      setPeekAnchor((prev) => (prev?.id === anchor.id ? null : anchor));
    },
    [onOpenAgent, onOpenFile, onOpenTask],
  );

  const handleAction = useCallback(
    async (act: AssistantInlineAction) => {
      if (act.kind === "ack") {
        const key = act.targetId || notice.incidentKey || notice.dedupKey || notice.id;
        if (!key || !onAckIncident || acking) return;
        setAcking(true);
        try {
          await onAckIncident(key);
        } finally {
          setAcking(false);
        }
        return;
      }
      if (act.kind === "open_agent" && act.targetId) {
        onOpenAgent(act.targetId);
        return;
      }
      if (act.kind === "open_task") {
        onOpenTask(act.targetId);
      }
    },
    [acking, notice.dedupKey, notice.id, notice.incidentKey, onAckIncident, onOpenAgent, onOpenTask],
  );

  const deliveredSummary = useMemo(
    () => formatDeliveredChannelsLabel(notice.deliveredChannels ?? notice.origin?.deliveredChannels),
    [notice.deliveredChannels, notice.origin?.deliveredChannels],
  );

  const hasEmbeddedAnchors = segments.some((s) => s.kind === "anchor");

  return (
    <div
      className={`bubble-row assistant is-inline-prose${notice.urgent ? " is-urgent" : ""}${notice.acknowledged ? " is-acked" : ""}`}
      data-testid="assistant-inline-prose-item"
      data-triage-tier={notice.triageTier ?? 1}
      data-anchor-status={leadStatus}
      data-acked={notice.acknowledged ? "1" : "0"}
    >
      <div className="asst-inline-prose-wrap">
        <div className="asst-inline-prose-body">
          <span
            className={`asst-inline-dot asst-inline-lead-dot is-${leadStatus}`}
            title={anchorStatusLabel(leadStatus)}
            aria-label={anchorStatusLabel(leadStatus)}
          />
          {!hasEmbeddedAnchors && unreferencedAnchors.length > 0 ? (
            <>
              {unreferencedAnchors.map((a) => (
                <InlineAnchorButton key={a.id} anchor={a} onActivate={activateAnchor} />
              ))}
              {" "}
            </>
          ) : null}
          {hasEmbeddedAnchors ? (
            segments.map((seg, idx) =>
              seg.kind === "anchor" && seg.anchor ? (
                <InlineAnchorButton key={`${seg.anchor.id}-${idx}`} anchor={seg.anchor} onActivate={activateAnchor} />
              ) : (
                <span key={`txt-${idx}`} className="asst-inline-prose-text">
                  {seg.text}
                </span>
              ),
            )
          ) : (
            <span className="asst-inline-prose-text">
              <RichMarkdown text={notice.body || notice.title} onOpenFile={onOpenFile} />
            </span>
          )}
          {hasEmbeddedAnchors && unreferencedAnchors.length > 0 ? (
            <>
              {" "}
              {unreferencedAnchors.map((a) => (
                <InlineAnchorButton key={a.id} anchor={a} onActivate={activateAnchor} />
              ))}
            </>
          ) : null}
          {collapsibleRows.length > 0 ? (
            <button
              type="button"
              className="asst-inline-fold-btn"
              data-testid="inline-prose-fold-toggle"
              aria-expanded={detailsOpen}
              onClick={() => setDetailsOpen((v) => !v)}
            >
              {detailsOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
              <span>{detailsOpen ? "收起明细" : `展开明细（${collapsibleRows.length} 项）`}</span>
            </button>
          ) : null}
        </div>

        {peekAnchor ? (
          <div className="asst-inline-peek-box" data-testid="inline-prose-anchor-peek">
            <div className="asst-inline-peek-copy">
              <strong>{peekAnchor.label}</strong>
              <span>{peekAnchor.detail || (peekAnchor.targetId ? `原会话：${peekAnchor.targetId}` : "已定位原渠道上下文")}</span>
            </div>
            <button
              type="button"
              className="asst-inline-peek-close"
              aria-label="收起来源预览"
              onClick={() => setPeekAnchor(null)}
            >
              <X size={12} />
            </button>
          </div>
        ) : null}

        {detailsOpen && collapsibleRows.length > 0 ? (
          <div className="asst-inline-peek-list" data-testid="inline-prose-detail-list">
            {collapsibleRows.map((row) => {
              const clickable =
                (row.targetKind === "agent" && Boolean(row.targetId)) || row.targetKind === "task";
              return (
                <div key={row.id} className="asst-inline-peek-row">
                  <span className={`asst-inline-dot is-${row.status ?? leadStatus}`} aria-hidden="true" />
                  <div className="asst-inline-peek-row-text">
                    <span className="asst-inline-peek-row-label">{row.label}</span>
                    <span className="asst-inline-peek-row-summary">{row.summary}</span>
                  </div>
                  {clickable ? (
                    <button
                      type="button"
                      className="asst-inline-row-jump"
                      onClick={() => {
                        if (row.targetKind === "agent" && row.targetId) onOpenAgent(row.targetId);
                        else if (row.targetKind === "task") onOpenTask(row.targetId);
                      }}
                    >
                      <span>直达</span>
                      <ArrowUpRight size={11} />
                    </button>
                  ) : null}
                </div>
              );
            })}
          </div>
        ) : null}

        {humanActions.length > 0 ? (
          <div className="asst-inline-action-row" data-testid="inline-prose-actions">
            {humanActions.map((act) => (
              <button
                key={act.id}
                type="button"
                disabled={act.kind === "ack" && acking}
                className={`asst-inline-action-btn${act.primary ? " is-primary" : ""}`}
                data-testid={`inline-action-${act.kind}`}
                onClick={() => void handleAction(act)}
              >
                {act.kind === "ack" ? <Check size={12} /> : null}
                <span>{act.label}</span>
              </button>
            ))}
          </div>
        ) : null}

        <div className="asst-inline-meta">
          <span className="num">{fmtInlineClock(notice.ts)}</span>
          {deliveredSummary ? <span className="truncate">{deliveredSummary}</span> : null}
          {notice.acknowledged ? (
            <span className="asst-inline-acked-tag" data-testid="inline-prose-acked-tag">
              <Check size={11} />
              <span>已收到，后续提醒已停止</span>
            </span>
          ) : null}
        </div>
      </div>
    </div>
  );
});
