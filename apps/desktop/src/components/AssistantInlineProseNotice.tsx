import { memo, useCallback, useMemo, useState } from "react";
import { ArrowUpRight, Check, ChevronDown, CornerDownLeft, X } from "lucide-react";
import {
  channelDisplayLabel,
  isOpaqueProtocolSender,
  resolveNoticeVisualTone,
  stripLeadingDuplicateAnchorPrefix,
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
  formatFriendlyInlineTarget,
  formatInlineAnchorLabel,
  formatOriginMicroIndicator,
  formatOriginSourceBadge,
  isInlineProseNotice,
  parseInlineMarkdownRuns,
  sanitizeInlineDisplayText,
  splitProseWithAnchors,
  type ProseSegment,
} from "../lib/assistantInlineProse";
import type { AckIncidentResult } from "../lib/assistant";
import { RichMarkdown } from "../lib/markdown";

export {
  anchorStatusLabel,
  formatDeliveredChannelsLabel,
  formatFriendlyInlineTarget,
  formatInlineAnchorLabel,
  formatOriginMicroIndicator,
  formatOriginSourceBadge,
  isInlineProseNotice,
  parseInlineMarkdownRuns,
  sanitizeInlineDisplayText,
  splitProseWithAnchors,
  type ProseSegment,
};

const InlineMarkdownText = memo(function InlineMarkdownText({ text }: { text: string }) {
  const runs = useMemo(() => parseInlineMarkdownRuns(text), [text]);
  return (
    <>
      {runs.map((run, idx) => {
        if (run.kind === "bold") return <strong key={idx}>{run.text}</strong>;
        if (run.kind === "italic") return <em key={idx}>{run.text}</em>;
        if (run.kind === "code") {
          return (
            <code key={idx} className="asst-inline-code">
              {run.text}
            </code>
          );
        }
        if (run.kind === "link" && run.href) {
          return (
            <a
              key={idx}
              className="asst-inline-link"
              href={run.href}
              target="_blank"
              rel="noopener noreferrer"
            >
              {run.text}
            </a>
          );
        }
        return <span key={idx}>{run.text}</span>;
      })}
    </>
  );
});

function isActionExecutable(
  act: AssistantInlineAction,
  opts: {
    hasAck: boolean;
    hasPrefill: boolean;
  },
): boolean {
  switch (act.kind) {
    case "ack":
      return opts.hasAck;
    case "open_agent":
      return Boolean(act.targetId);
    case "open_task":
      return true;
    case "confirm_action":
    case "reply_channel":
      return opts.hasPrefill;
    default:
      return false;
  }
}

function partitionNaturalInlineActions(
  actions: readonly AssistantInlineAction[] | undefined,
  opts: {
    acknowledged: boolean;
    hasAckHandler: boolean;
    fallbackIncidentKey?: string;
    hasPrefill: boolean;
    coveredAgentIds: ReadonlySet<string>;
    coveredTaskIds: ReadonlySet<string>;
  },
): {
  ackAction: AssistantInlineAction | null;
  secondaryActions: AssistantInlineAction[];
} {
  if (!actions?.length) return { ackAction: null, secondaryActions: [] };
  let ackAction: AssistantInlineAction | null = null;
  const secondaryActions: AssistantInlineAction[] = [];
  for (const act of actions) {
    const hasAck = opts.hasAckHandler && Boolean(act.targetId || opts.fallbackIncidentKey);
    if (!isActionExecutable(act, { hasAck, hasPrefill: opts.hasPrefill })) continue;
    if (act.kind === "ack") {
      if (!opts.acknowledged && !ackAction) ackAction = act;
      continue;
    }
    // Silence redundant navigation buttons already covered by clickable inline anchors or notice target.
    if (act.kind === "open_agent" && act.targetId && opts.coveredAgentIds.has(act.targetId)) continue;
    if (act.kind === "open_task" && act.targetId && opts.coveredTaskIds.has(act.targetId)) continue;
    secondaryActions.push(act);
  }
  return { ackAction, secondaryActions };
}

function fmtInlineClock(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export const AssistantOriginChip = memo(function AssistantOriginChip({
  origin,
  role,
}: {
  origin?: AssistantOrigin;
  role?: "user" | "assistant";
}) {
  const label = useMemo(() => formatOriginMicroIndicator(origin, role), [origin, role]);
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
  const displayLabel = formatInlineAnchorLabel(anchor.label, anchor.channel, anchor.targetKind);
  const channelPrefix =
    anchor.channel &&
    anchor.channel !== "app" &&
    anchor.channel !== "system" &&
    anchor.channel !== "terminal" &&
    anchor.channel !== "agent" &&
    !displayLabel.includes(channelDisplayLabel(anchor.channel))
      ? channelDisplayLabel(anchor.channel)
      : null;
  const fullTitle = anchor.detail
    ? sanitizeInlineDisplayText(anchor.detail)
    : `${anchorStatusLabel(anchor.status)} · ${displayLabel}`;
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
      <span className="asst-inline-anchor-label">{displayLabel}</span>
      <ArrowUpRight size={11} className="asst-inline-anchor-arrow" aria-hidden="true" />
    </button>
  );
});

const InlineActionButtons = memo(function InlineActionButtons({
  actions,
  acking,
  onTrigger,
}: {
  actions: readonly AssistantInlineAction[];
  acking: boolean;
  onTrigger: (act: AssistantInlineAction) => void;
}) {
  if (actions.length === 0) return null;
  return (
    <div className="asst-inline-action-row" data-testid="inline-prose-actions">
      {actions.map((act) => {
        const isNav = act.kind === "open_agent" || act.kind === "open_task";
        const isConfirm = act.kind === "confirm_action";
        const isReply = act.kind === "reply_channel";
        return (
          <button
            key={act.id}
            type="button"
            disabled={act.kind === "ack" && acking}
            className="asst-inline-action-btn"
            data-testid={`inline-action-${act.kind}`}
            onClick={() => onTrigger(act)}
          >
            {isConfirm ? <Check size={11} className="asst-inline-action-icon" aria-hidden="true" /> : null}
            {isReply ? <CornerDownLeft size={11} className="asst-inline-action-icon" aria-hidden="true" /> : null}
            <span>{sanitizeInlineDisplayText(act.label)}</span>
            {isNav ? <ArrowUpRight size={11} className="asst-inline-action-icon" aria-hidden="true" /> : null}
          </button>
        );
      })}
    </div>
  );
});

const InlineDetailCard = memo(function InlineDetailCard({
  rows,
  fallbackStatus,
  onOpenAgent,
  onOpenTask,
}: {
  rows: readonly AssistantCollapsibleDetail[];
  fallbackStatus: AssistantInlineAnchor["status"];
  onOpenAgent: (key: string) => void;
  onOpenTask: (taskId?: string) => void;
}) {
  return (
    <div className="asst-inline-peek-list" data-testid="inline-prose-detail-list">
      {rows.map((row) => {
        const clickable =
          (row.targetKind === "agent" && Boolean(row.targetId)) || row.targetKind === "task";
        return (
          <div key={row.id} className="asst-inline-peek-row">
            <span className={`asst-inline-dot is-${row.status ?? fallbackStatus}`} aria-hidden="true" />
            <div className="asst-inline-peek-row-text">
              <span className="asst-inline-peek-row-label">{sanitizeInlineDisplayText(row.label)}</span>
              <span className="asst-inline-peek-row-summary">{sanitizeInlineDisplayText(row.summary)}</span>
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
                <ArrowUpRight size={11} aria-hidden="true" />
              </button>
            ) : null}
          </div>
        );
      })}
    </div>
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
  onPrefillReply,
}: {
  anchors?: readonly AssistantInlineAnchor[];
  collapsibleDetails?: readonly AssistantCollapsibleDetail[];
  actions?: readonly AssistantInlineAction[];
  incidentKey?: string;
  acknowledged?: boolean;
  onOpenAgent: (key: string) => void;
  onOpenTask: (taskId?: string) => void;
  onOpenFile?: (target: string) => void;
  onAckIncident?: (incidentKey: string) => Promise<AckIncidentResult | void> | void;
  onPrefillReply?: (prompt: string) => void;
}) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [peekAnchor, setPeekAnchor] = useState<AssistantInlineAnchor | null>(null);
  const [acking, setAcking] = useState(false);
  const [ackError, setAckError] = useState<string | null>(null);

  const silentAckOnJump = useCallback(() => {
    if (!incidentKey || acknowledged || !onAckIncident || acking) return;
    void Promise.resolve(onAckIncident(incidentKey)).catch(() => {
      // Background auto-ack on direct navigation is best-effort.
    });
  }, [acknowledged, acking, incidentKey, onAckIncident]);

  const activateAnchor = useCallback(
    (anchor: AssistantInlineAnchor) => {
      if (anchor.targetKind === "agent" && anchor.targetId) {
        silentAckOnJump();
        onOpenAgent(anchor.targetId);
        return;
      }
      if (anchor.targetKind === "task") {
        silentAckOnJump();
        onOpenTask(anchor.targetId);
        return;
      }
      if (anchor.targetKind === "file" && anchor.targetId && onOpenFile) {
        silentAckOnJump();
        onOpenFile(anchor.targetId);
        return;
      }
      setPeekAnchor((prev) => (prev?.id === anchor.id ? null : anchor));
    },
    [onOpenAgent, onOpenFile, onOpenTask, silentAckOnJump],
  );

  const handleAction = useCallback(
    async (act: AssistantInlineAction) => {
      if (act.kind === "ack") {
        const key = act.targetId || incidentKey;
        if (!key || !onAckIncident || acking) return;
        setAcking(true);
        setAckError(null);
        try {
          const res = await onAckIncident(key);
          if (res && res.ok === false) {
            setAckError(res.error || "确认失败，请点击重试");
          }
        } catch (err) {
          setAckError(err instanceof Error ? err.message : "确认失败，请点击重试");
        } finally {
          setAcking(false);
        }
        return;
      }
      if (act.kind === "open_agent" && act.targetId) {
        silentAckOnJump();
        onOpenAgent(act.targetId);
        return;
      }
      if (act.kind === "open_task") {
        silentAckOnJump();
        onOpenTask(act.targetId);
        return;
      }
      if (act.kind === "confirm_action" && onPrefillReply) {
        onPrefillReply(`确认执行：${act.label}`);
        return;
      }
      if (act.kind === "reply_channel" && onPrefillReply) {
        const ch = act.channel ? channelDisplayLabel(act.channel) : "原渠道";
        onPrefillReply(`帮我回复${ch}：`);
      }
    },
    [acking, incidentKey, onAckIncident, onOpenAgent, onOpenTask, onPrefillReply, silentAckOnJump],
  );

  const { ackAction, secondaryActions } = useMemo(() => {
    const coveredAgentIds = new Set<string>();
    const coveredTaskIds = new Set<string>();
    for (const a of anchors ?? []) {
      if (a.targetKind === "agent" && a.targetId) coveredAgentIds.add(a.targetId);
      if (a.targetKind === "task" && a.targetId) coveredTaskIds.add(a.targetId);
    }
    return partitionNaturalInlineActions(actions, {
      acknowledged: Boolean(acknowledged),
      hasAckHandler: Boolean(onAckIncident),
      fallbackIncidentKey: incidentKey,
      hasPrefill: Boolean(onPrefillReply),
      coveredAgentIds,
      coveredTaskIds,
    });
  }, [acknowledged, actions, anchors, incidentKey, onAckIncident, onPrefillReply]);

  const hasDetails = Boolean(collapsibleDetails && collapsibleDetails.length > 0);
  const hasAnchors = Boolean(anchors && anchors.length > 0);
  const hasMetaRow = hasDetails || Boolean(ackAction) || Boolean(acknowledged);
  if (!hasAnchors && !hasMetaRow && secondaryActions.length === 0 && !peekAnchor && !ackError) return null;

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
            <strong>{formatInlineAnchorLabel(peekAnchor.label, peekAnchor.channel, peekAnchor.targetKind)}</strong>
            <span>
              {peekAnchor.detail
                ? sanitizeInlineDisplayText(peekAnchor.detail)
                : formatFriendlyInlineTarget(peekAnchor.targetId, peekAnchor.channel) ?? "已定位原渠道上下文"}
            </span>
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

      {secondaryActions.length > 0 ? (
        <InlineActionButtons actions={secondaryActions} acking={acking} onTrigger={(act) => void handleAction(act)} />
      ) : null}

      {hasMetaRow ? (
        <div className="asst-inline-meta">
          {hasDetails ? (
            <button
              type="button"
              className={`asst-inline-meta-link asst-inline-fold-link${detailsOpen ? " is-open" : ""}`}
              data-testid="inline-prose-fold-toggle"
              aria-expanded={detailsOpen}
              onClick={() => setDetailsOpen((v) => !v)}
            >
              <span>{detailsOpen ? "收起" : `${collapsibleDetails!.length} 条参考`}</span>
              <ChevronDown size={11} className="asst-inline-fold-chevron" aria-hidden="true" />
            </button>
          ) : null}
          {hasDetails && (ackAction || acknowledged) ? (
            <span className="asst-inline-meta-sep" aria-hidden="true">·</span>
          ) : null}
          {ackAction && !acknowledged ? (
            <button
              type="button"
              disabled={acking}
              className="asst-inline-meta-link asst-inline-ack-link"
              data-testid="inline-action-ack"
              onClick={() => void handleAction(ackAction)}
            >
              <span>不再提醒</span>
            </button>
          ) : null}
          {acknowledged ? (
            <span className="asst-inline-acked-tag" data-testid="inline-prose-acked-tag">
              <Check size={10} aria-hidden="true" />
              <span>已收到，后续提醒已停止</span>
            </span>
          ) : null}
        </div>
      ) : null}

      {detailsOpen && hasDetails ? (
        <InlineDetailCard
          rows={collapsibleDetails!}
          fallbackStatus="info"
          onOpenAgent={(key) => { silentAckOnJump(); onOpenAgent(key); }}
          onOpenTask={(id) => { silentAckOnJump(); onOpenTask(id); }}
        />
      ) : null}

      {ackError ? (
        <div className="asst-inline-ack-error" role="alert" data-testid="inline-prose-ack-error">
          {ackError}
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
  onPrefillReply,
}: {
  notice: Notice;
  onOpenAgent: (key: string) => void;
  onOpenTask: (taskId?: string) => void;
  onOpenFile?: (target: string) => void;
  onAckIncident?: (incidentKey: string) => Promise<AckIncidentResult | void> | void;
  onPrefillReply?: (prompt: string) => void;
}) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [peekAnchor, setPeekAnchor] = useState<AssistantInlineAnchor | null>(null);
  const [acking, setAcking] = useState(false);
  const [ackError, setAckError] = useState<string | null>(null);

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
      const chName = channelDisplayLabel(notice.origin.channel);
      const rawSender = notice.origin.sender ? sanitizeInlineDisplayText(notice.origin.sender).trim() : "";
      const cleanSender = rawSender && !isOpaqueProtocolSender(rawSender) ? rawSender : "";
      const originLabel =
        cleanSender && !cleanSender.includes(chName)
          ? `${chName} · ${cleanSender}`
          : cleanSender || chName;
      out.push({
        id: "origin",
        channel: notice.origin.channel,
        label: originLabel,
        status: leadStatus,
        targetKind: notice.origin.threadId ? "channel_thread" : "none",
        targetId: notice.origin.threadId,
      });
    }
    if (notice.agent) {
      const rawTitleHead = notice.title.split("·")[0]?.trim() || "";
      out.push({
        id: "agent",
        channel: "terminal",
        label: formatInlineAnchorLabel(rawTitleHead || notice.agent, "terminal", "agent") || "Agent 会话",
        status: leadStatus,
        targetKind: "agent",
        targetId: notice.agent,
      });
    } else if (notice.taskId) {
      out.push({
        id: "task",
        label: formatInlineAnchorLabel(notice.title.split("·")[0]?.trim() || notice.title, undefined, "task") || "关联任务",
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

  const { ackAction, secondaryActions } = useMemo(() => {
    const coveredAgentIds = new Set<string>();
    const coveredTaskIds = new Set<string>();
    for (const a of effectiveAnchors) {
      if (a.targetKind === "agent" && a.targetId) coveredAgentIds.add(a.targetId);
      if (a.targetKind === "task" && a.targetId) coveredTaskIds.add(a.targetId);
    }
    if (notice.agent) coveredAgentIds.add(notice.agent);
    if (notice.taskId) coveredTaskIds.add(notice.taskId);
    return partitionNaturalInlineActions(notice.actions, {
      acknowledged: Boolean(notice.acknowledged),
      hasAckHandler: Boolean(onAckIncident),
      fallbackIncidentKey: notice.incidentKey || notice.dedupKey || notice.id,
      hasPrefill: Boolean(onPrefillReply),
      coveredAgentIds,
      coveredTaskIds,
    });
  }, [
    effectiveAnchors,
    notice.acknowledged,
    notice.actions,
    notice.agent,
    notice.dedupKey,
    notice.id,
    notice.incidentKey,
    notice.taskId,
    onAckIncident,
    onPrefillReply,
  ]);

  const silentAckOnJump = useCallback(() => {
    const key = notice.incidentKey || notice.dedupKey;
    if (!key || notice.acknowledged || !onAckIncident || acking) return;
    void Promise.resolve(onAckIncident(key)).catch(() => {
      // Background auto-ack on direct navigation is best-effort.
    });
  }, [acking, notice.acknowledged, notice.dedupKey, notice.incidentKey, onAckIncident]);

  const activateAnchor = useCallback(
    (anchor: AssistantInlineAnchor) => {
      if (anchor.targetKind === "agent" && anchor.targetId) {
        silentAckOnJump();
        onOpenAgent(anchor.targetId);
        return;
      }
      if (anchor.targetKind === "task") {
        silentAckOnJump();
        onOpenTask(anchor.targetId);
        return;
      }
      if (anchor.targetKind === "file" && anchor.targetId && onOpenFile) {
        silentAckOnJump();
        onOpenFile(anchor.targetId);
        return;
      }
      setPeekAnchor((prev) => (prev?.id === anchor.id ? null : anchor));
    },
    [onOpenAgent, onOpenFile, onOpenTask, silentAckOnJump],
  );

  const handleAction = useCallback(
    async (act: AssistantInlineAction) => {
      if (act.kind === "ack") {
        const key = act.targetId || notice.incidentKey || notice.dedupKey || notice.id;
        if (!key || !onAckIncident || acking) return;
        setAcking(true);
        setAckError(null);
        try {
          const res = await onAckIncident(key);
          if (res && res.ok === false) {
            setAckError(res.error || "确认失败，请点击重试");
          }
        } catch (err) {
          setAckError(err instanceof Error ? err.message : "确认失败，请点击重试");
        } finally {
          setAcking(false);
        }
        return;
      }
      if (act.kind === "open_agent" && act.targetId) {
        silentAckOnJump();
        onOpenAgent(act.targetId);
        return;
      }
      if (act.kind === "open_task") {
        silentAckOnJump();
        onOpenTask(act.targetId);
        return;
      }
      if (act.kind === "confirm_action" && onPrefillReply) {
        onPrefillReply(`确认执行：${act.label}`);
        return;
      }
      if (act.kind === "reply_channel" && onPrefillReply) {
        const ch = act.channel ? channelDisplayLabel(act.channel) : "原渠道";
        onPrefillReply(`帮我回复${ch}：`);
      }
    },
    [acking, notice.dedupKey, notice.id, notice.incidentKey, onAckIncident, onOpenAgent, onOpenTask, onPrefillReply, silentAckOnJump],
  );

  const deliveredSummary = useMemo(
    () => formatDeliveredChannelsLabel(notice.deliveredChannels ?? notice.origin?.deliveredChannels),
    [notice.deliveredChannels, notice.origin?.deliveredChannels],
  );

  const noticeTone = useMemo(() => resolveNoticeVisualTone(notice), [notice]);
  const hasEmbeddedAnchors = segments.some((s) => s.kind === "anchor");
  const firstNonEmptySeg = segments.find((s) => s.kind === "anchor" || Boolean(s.text?.trim()));
  const startsImmediatelyWithAnchor =
    (!hasEmbeddedAnchors && unreferencedAnchors.length > 0) ||
    (hasEmbeddedAnchors && firstNonEmptySeg?.kind === "anchor");
  const strippedPlainText = useMemo(
    () => segments.filter((s) => s.kind === "text").map((s) => s.text ?? "").join(""),
    [segments],
  );
  const displayPlainText = useMemo(() => {
    const sanitized = sanitizeInlineDisplayText(strippedPlainText || notice.title);
    if (hasEmbeddedAnchors || unreferencedAnchors.length === 0) return sanitized;
    const lead = unreferencedAnchors[0]!;
    return stripLeadingDuplicateAnchorPrefix(sanitized, formatInlineAnchorLabel(lead.label, lead.channel, lead.targetKind));
  }, [hasEmbeddedAnchors, notice.title, strippedPlainText, unreferencedAnchors]);

  return (
    <div
      className={`bubble-row assistant is-inline-prose${notice.urgent ? " is-urgent" : ""}${notice.acknowledged ? " is-acked" : ""}`}
      data-testid="assistant-inline-prose-item"
      data-triage-tier={notice.triageTier ?? 1}
      data-notice-tone={noticeTone}
      data-anchor-status={leadStatus}
      data-acked={notice.acknowledged ? "1" : "0"}
    >
      <div className="asst-inline-prose-wrap">
        <div className="asst-inline-prose-body">
          {!startsImmediatelyWithAnchor ? (
            <span
              className={`asst-inline-dot asst-inline-lead-dot is-${leadStatus}`}
              title={anchorStatusLabel(leadStatus)}
              aria-label={anchorStatusLabel(leadStatus)}
            />
          ) : null}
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
                  <InlineMarkdownText text={sanitizeInlineDisplayText(seg.text ?? "")} />
                </span>
              ),
            )
          ) : (
            <span className="asst-inline-prose-text">
              <RichMarkdown text={displayPlainText} onOpenFile={onOpenFile} />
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
        </div>

        {peekAnchor ? (
          <div className="asst-inline-peek-box" data-testid="inline-prose-anchor-peek">
            <div className="asst-inline-peek-copy">
              <strong>{formatInlineAnchorLabel(peekAnchor.label, peekAnchor.channel, peekAnchor.targetKind)}</strong>
              <span>
                {peekAnchor.detail
                  ? sanitizeInlineDisplayText(peekAnchor.detail)
                  : formatFriendlyInlineTarget(peekAnchor.targetId, peekAnchor.channel) ?? "已定位原渠道上下文"}
              </span>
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

        {secondaryActions.length > 0 ? (
          <InlineActionButtons actions={secondaryActions} acking={acking} onTrigger={(act) => void handleAction(act)} />
        ) : null}

        <div className="asst-inline-meta">
          <span
            className="asst-inline-meta-time num"
            data-testid="inline-prose-meta-time"
            title={deliveredSummary ?? undefined}
          >
            {fmtInlineClock(notice.ts)}
          </span>
          {collapsibleRows.length > 0 ? (
            <>
              <span className="asst-inline-meta-sep" aria-hidden="true">·</span>
              <button
                type="button"
                className={`asst-inline-meta-link asst-inline-fold-link${detailsOpen ? " is-open" : ""}`}
                data-testid="inline-prose-fold-toggle"
                aria-expanded={detailsOpen}
                onClick={() => setDetailsOpen((v) => !v)}
              >
                <span>{detailsOpen ? "收起" : `${collapsibleRows.length} 条参考`}</span>
                <ChevronDown size={11} className="asst-inline-fold-chevron" aria-hidden="true" />
              </button>
            </>
          ) : null}
          {ackAction && !notice.acknowledged ? (
            <>
              <span className="asst-inline-meta-sep" aria-hidden="true">·</span>
              <button
                type="button"
                disabled={acking}
                className="asst-inline-meta-link asst-inline-ack-link"
                data-testid="inline-action-ack"
                onClick={() => void handleAction(ackAction)}
              >
                <span>不再提醒</span>
              </button>
            </>
          ) : null}
          {notice.acknowledged ? (
            <>
              <span className="asst-inline-meta-sep" aria-hidden="true">·</span>
              <span className="asst-inline-acked-tag" data-testid="inline-prose-acked-tag">
                <Check size={10} aria-hidden="true" />
                <span>已收到，后续提醒已停止</span>
              </span>
            </>
          ) : null}
        </div>

        {detailsOpen && collapsibleRows.length > 0 ? (
          <InlineDetailCard
            rows={collapsibleRows}
            fallbackStatus={leadStatus}
            onOpenAgent={(key) => { silentAckOnJump(); onOpenAgent(key); }}
            onOpenTask={(id) => { silentAckOnJump(); onOpenTask(id); }}
          />
        ) : null}

        {ackError ? (
          <div className="asst-inline-ack-error" role="alert" data-testid="inline-prose-ack-error">
            {ackError}
          </div>
        ) : null}
      </div>
    </div>
  );
});
