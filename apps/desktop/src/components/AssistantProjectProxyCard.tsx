/**
 * Inline Attributed Proxy Note rendered inside the Chief Assistant stream, history receipts, and side panels.
 * - Editorial memo aesthetic: single quiet surface, zero double header, zero loud side bars, zero nested 6-box grid.
 * - Single active expansion surface at a time (`details` | `reply` | `advisor`) while preserving in-progress drafts.
 * - Strict server-snapshot vs draft separation: browse mode & 1-click `全采纳` only validate/submit the current
 *   server snapshot, never smuggling unsubmitted or canceled edits; dirty drafts require explicit resume or discard.
 * - Cross-item/owner async responses are fenced so late replies never land on a switched item.
 */
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { AlertCircle, ChevronDown, ChevronUp } from "lucide-react";
import {
  PROJECT_ALIGNMENT_FIELD_LABELS,
  PROJECT_BOT_DEFAULT_COLORS,
  PROJECT_CARD_KIND_LABELS,
  PROJECT_ITEM_STATUS_LABELS,
  isPseudoConfirmationText,
  validateProjectAlignmentSpec,
  type AdvisorRecommendationTable,
  type ProjectAlignmentSpec,
  type ProjectBotRecord,
  type ProjectHandoverMessage,
  type ProjectItemRecord,
} from "@herdr-pocket/protocol";
import { assistantStore } from "../lib/assistant";
import {
  consultProjectAdvisor,
  fetchProjectItem,
  handSessionToProjectBot,
  loadProjectBotOverview,
  parseProjectProxyMarker,
  projectBotStore,
  replyProjectItem,
  requestEnterProjectWorkspace,
} from "../lib/projectBotClient";
import {
  buildEffectiveDraftAlignment,
  canAcceptServerSnapshotDirectly,
  isDraftDirty,
  isProxyItemDecisionMutable,
  isProxyResponseStillCurrent,
  mergeAdvisorAdoptionIntoDraft,
  normalizeAlignmentSnapshot,
  resolveProxyDecisionMode,
  splitProxyAlignmentFields,
  toggleProxyPanel,
  updateDraftFieldEdit,
  type ProxyCardActivePanel,
  type ProxyStatSegment,
} from "../lib/proxyCardState";
import { AdvisorConsultCard } from "./AdvisorConsultCard";
import { ProxyCardActionBar } from "./ProxyCardActions";
import { ProxyCardReplyPane } from "./ProxyCardReplyPane";
import { fs, useToast } from "./PocketUI";

const MAX_HANDOVER_CONTEXT_MESSAGES = 12;
const HANDOVER_TITLE_PREFIX_RE = /^(?:接管(?:会话)?[：:]\s*)+/;

export interface ProxyStripHeaderContext {
  isActiveProject: boolean;
  stats: readonly ProxyStatSegment[];
  onManage: () => void;
}

export interface AssistantProjectProxyCardProps {
  bot: ProjectBotRecord;
  item: ProjectItemRecord;
  activeSessionKey?: string;
  activeAgentKey?: string;
  onEnterProject?: (bot: ProjectBotRecord) => void;
  onSettled?: (bot: ProjectBotRecord, item: ProjectItemRecord) => void;
  defaultCollapsed?: boolean;
  /** Unified single-pending strip header (eliminates duplicate project header above the note). */
  stripHeader?: ProxyStripHeaderContext;
  /** Per-card active project attribution metadata when multiple pending cards render in a list. */
  chipMeta?: { isActiveProject: boolean };
}

function buildHandoverMessages(item: ProjectItemRecord): ProjectHandoverMessage[] {
  const thread = assistantStore.get().items;
  const recent = Array.isArray(thread)
    ? thread
        .filter((m) => (m.role === "user" || m.role === "assistant") && typeof m.text === "string" && m.text.trim())
        .slice(-MAX_HANDOVER_CONTEXT_MESSAGES)
        .map((m) => ({
          id: m.id,
          role: m.role === "user" ? ("user" as const) : ("assistant" as const),
          text: m.text,
          ts: m.ts,
        }))
    : [];
  if (recent.length > 0) return recent;
  return [
    { id: `h_u_${item.itemId}`, role: "user", text: item.title || "待接管项目事项", ts: item.createdAt || Date.now() },
    { id: `h_a_${item.itemId}`, role: "assistant", text: item.summary || "已整理初步对齐上下文。", ts: item.updatedAt || Date.now() },
  ];
}

export const AssistantProjectProxyCard = memo(function AssistantProjectProxyCard({
  bot,
  item,
  activeSessionKey,
  activeAgentKey,
  onEnterProject,
  onSettled,
  defaultCollapsed = false,
  stripHeader,
  chipMeta,
}: AssistantProjectProxyCardProps) {
  const toast = useToast();
  const targetKey = `${bot?.projectId ?? ""}:${item?.itemId ?? ""}`;
  const serverAlignment = useMemo(() => normalizeAlignmentSnapshot(item?.alignment), [item?.alignment]);

  const [collapsed, setCollapsed] = useState(defaultCollapsed);
  const [activePanel, setActivePanel] = useState<ProxyCardActivePanel>("none");
  const [moreOpen, setMoreOpen] = useState(false);
  const [replyText, setReplyText] = useState("");
  const [draftEdits, setDraftEdits] = useState<Partial<ProjectAlignmentSpec>>({});
  const [advisorTable, setAdvisorTable] = useState<AdvisorRecommendationTable | null>(() => item?.advisorTable ?? null);
  const [writeBusy, setWriteBusy] = useState<"accept" | "reply" | "handover" | null>(null);
  const [advisorBusy, setAdvisorBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [dirtyGuardOpen, setDirtyGuardOpen] = useState(false);
  const [handoverDone, setHandoverDone] = useState(false);

  const actionBarRef = useRef<HTMLDivElement>(null);
  const moreTrayRef = useRef<HTMLDivElement>(null);
  const advisorWrapRef = useRef<HTMLDivElement>(null);
  const activeTargetRef = useRef(targetKey);
  const requestEpochRef = useRef(0);
  const interactionSeqRef = useRef(0);
  const writeBusyRef = useRef<"accept" | "reply" | "handover" | null>(null);
  const prevTargetKeyRef = useRef(targetKey);

  writeBusyRef.current = writeBusy;
  const decisionMode = resolveProxyDecisionMode(item?.status);
  const isDecisionMutable = isProxyItemDecisionMutable(item?.status);
  const isConfirmWritePending = writeBusy === "accept" || writeBusy === "reply";
  const isAnyWriteBusy = writeBusy !== null;

  const hasDirtyDraft = useMemo(
    () => isDraftDirty(serverAlignment, draftEdits, replyText),
    [serverAlignment, draftEdits, replyText],
  );

  // Switching project/item fences all in-flight async calls and clears item-local state cleanly.
  useEffect(() => {
    activeTargetRef.current = targetKey;
    if (prevTargetKeyRef.current !== targetKey) {
      prevTargetKeyRef.current = targetKey;
      requestEpochRef.current += 1;
      interactionSeqRef.current += 1;
      setCollapsed(defaultCollapsed);
      setActivePanel("none");
      setMoreOpen(false);
      setReplyText("");
      setDraftEdits({});
      setAdvisorTable(item?.advisorTable ?? null);
      setWriteBusy(null);
      setAdvisorBusy(false);
      setErrorMsg(null);
      setDirtyGuardOpen(false);
      setHandoverDone(false);
      return;
    }
    if (item?.advisorTable && !advisorTable) {
      setAdvisorTable(item.advisorTable);
    }
  }, [targetKey, defaultCollapsed, item?.advisorTable]);

  const preserveActionBarAnchor = (revealElRef?: { current: HTMLElement | null }) => {
    const bar = actionBarRef.current;
    if (!bar || typeof window === "undefined") return;
    bar.dispatchEvent(new CustomEvent("herdr:preserve-scroll-anchor", { bubbles: true }));
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => {
        const curBar = actionBarRef.current;
        const scroller = curBar?.closest<HTMLElement>(".asst-chat-scroll") ?? null;
        if (!curBar || !scroller) return;
        const scrollerRect = scroller.getBoundingClientRect();
        const barRect = curBar.getBoundingClientRect();
        const safeTop = scrollerRect.top + 48;
        const safeBottom = scrollerRect.bottom - 12;
        if (barRect.top < safeTop) {
          scroller.scrollTop = Math.max(0, scroller.scrollTop - (safeTop - barRect.top));
          return;
        }
        const revealed = revealElRef?.current;
        const targetBottom = revealed ? Math.max(barRect.bottom, revealed.getBoundingClientRect().bottom) : barRect.bottom;
        const overflowBottom = Math.max(0, targetBottom - safeBottom);
        if (overflowBottom > 1) {
          const maxDown = Math.max(0, barRect.top - safeTop);
          const delta = Math.min(maxDown, overflowBottom);
          if (delta > 1) scroller.scrollTop += Math.round(delta);
        }
      });
    });
  };

  // Strict server-snapshot validation for browse mode & 1-click accept (never reads unsubmitted draft).
  const serverValidation = useMemo(() => validateProjectAlignmentSpec(serverAlignment), [serverAlignment]);
  const effectiveDraftAlignment = useMemo(
    () => buildEffectiveDraftAlignment(serverAlignment, draftEdits),
    [serverAlignment, draftEdits],
  );
  const draftValidation = useMemo(
    () => validateProjectAlignmentSpec(effectiveDraftAlignment),
    [effectiveDraftAlignment],
  );
  const { keyFacts, extraFields, missingFields } = useMemo(
    () => splitProxyAlignmentFields(serverAlignment),
    [serverAlignment],
  );
  const liveAdvisorTable = advisorTable ?? item?.advisorTable ?? null;

  if (!bot || !item || !bot.projectId || !item.itemId) return null;

  const badgeColor = bot.color || PROJECT_BOT_DEFAULT_COLORS[0];
  const statusLabel = PROJECT_ITEM_STATUS_LABELS[item.status] ?? "需要你";
  const kindLabel = PROJECT_CARD_KIND_LABELS[item.cardKind] ?? "需求对齐";
  const isCompleteServerSpec = serverValidation.ok;
  const hasAnyFilledField = keyFacts.length > 0 || extraFields.length > 0;

  const discardDraft = () => {
    if (isConfirmWritePending) return;
    interactionSeqRef.current += 1;
    setDraftEdits({});
    setReplyText("");
    setDirtyGuardOpen(false);
    setErrorMsg(null);
    if (activePanel === "reply") setActivePanel("none");
  };

  const resumeEditingDraft = () => {
    if (isConfirmWritePending || !isDecisionMutable) return;
    interactionSeqRef.current += 1;
    setDirtyGuardOpen(false);
    setErrorMsg(null);
    setMoreOpen(false);
    preserveActionBarAnchor();
    setActivePanel("reply");
  };

  const handleAcceptAll = async () => {
    if (isAnyWriteBusy || !isDecisionMutable) return;
    interactionSeqRef.current += 1;
    setErrorMsg(null);
    const check = canAcceptServerSnapshotDirectly(serverAlignment, draftEdits, replyText);
    if (!check.ok) {
      if (check.reason === "dirty_unsubmitted_draft") {
        setDirtyGuardOpen(true);
        setErrorMsg("有未提交的草稿，请先「继续编辑」提交或「放弃草稿」后再一键全采纳");
        return;
      }
      setActivePanel("reply");
      setErrorMsg(serverValidation.errorMessage || "请补齐关键要点与不做范围后再确认");
      return;
    }
    const reqTarget = targetKey;
    const reqEpoch = requestEpochRef.current;
    setMoreOpen(false);
    setWriteBusy("accept");
    try {
      await replyProjectItem(bot.projectId, item.itemId, {
        mode: "accept_all",
        text: "全采纳当前确认要点，按方案推进。",
        alignment: serverAlignment,
        nextStatus: "working",
      });
      if (!isProxyResponseStillCurrent(reqTarget, activeTargetRef.current, reqEpoch, requestEpochRef.current)) return;
      setActivePanel("none");
      setDirtyGuardOpen(false);
      onSettled?.(bot, { ...item, status: "working" });
      toast(`已通知「${bot.name}」协作助理开始执行`);
    } catch (err) {
      if (!isProxyResponseStillCurrent(reqTarget, activeTargetRef.current, reqEpoch, requestEpochRef.current)) return;
      setErrorMsg((err as Error).message || "提交确认失败");
    } finally {
      if (isProxyResponseStillCurrent(reqTarget, activeTargetRef.current, reqEpoch, requestEpochRef.current)) {
        setWriteBusy(null);
      }
    }
  };

  const handleCustomReplySubmit = async () => {
    if (isAnyWriteBusy || !isDecisionMutable) return;
    interactionSeqRef.current += 1;
    setErrorMsg(null);
    const trimmedReply = replyText.trim();
    if (trimmedReply && isPseudoConfirmationText(trimmedReply)) {
      setErrorMsg("不能使用「随便 / 看着办 / 都行 / 你定」等模糊回复确认方案，请明确边界与不做范围");
      return;
    }
    if (!draftValidation.ok) {
      setErrorMsg(draftValidation.errorMessage || "请补齐关键要点与不做范围后再提交");
      return;
    }
    const reqTarget = targetKey;
    const reqEpoch = requestEpochRef.current;
    setMoreOpen(false);
    setWriteBusy("reply");
    try {
      await replyProjectItem(bot.projectId, item.itemId, {
        mode: "custom_reply",
        text: trimmedReply || "已补充并确认方案边界。",
        alignment: effectiveDraftAlignment,
        nextStatus: "working",
      });
      if (!isProxyResponseStillCurrent(reqTarget, activeTargetRef.current, reqEpoch, requestEpochRef.current)) return;
      setDraftEdits({});
      setReplyText("");
      setActivePanel("none");
      setDirtyGuardOpen(false);
      onSettled?.(bot, { ...item, status: "working" });
      toast(`已回传至「${bot.name}」协作助理`);
    } catch (err) {
      if (!isProxyResponseStillCurrent(reqTarget, activeTargetRef.current, reqEpoch, requestEpochRef.current)) return;
      setErrorMsg((err as Error).message || "自定义回复未通过校验");
    } finally {
      if (isProxyResponseStillCurrent(reqTarget, activeTargetRef.current, reqEpoch, requestEpochRef.current)) {
        setWriteBusy(null);
      }
    }
  };

  const handleConsultAdvisor = async () => {
    if (isAnyWriteBusy || advisorBusy) return;
    setErrorMsg(null);
    setDirtyGuardOpen(false);
    setMoreOpen(false);
    if (activePanel === "advisor") {
      interactionSeqRef.current += 1;
      preserveActionBarAnchor();
      setActivePanel("none");
      return;
    }
    if (liveAdvisorTable) {
      interactionSeqRef.current += 1;
      preserveActionBarAnchor(advisorWrapRef);
      setActivePanel("advisor");
      return;
    }
    const reqTarget = targetKey;
    const reqEpoch = requestEpochRef.current;
    const reqInteractionSeq = interactionSeqRef.current;
    setAdvisorBusy(true);
    try {
      const res = await consultProjectAdvisor(bot.projectId, {
        itemId: item.itemId,
        trigger: "pm_tradeoff",
        explicitUserAsk: true,
        question: `围绕「${item.title}」对比实施方案与风险边界`,
        options: ["A. 最小增量闭环", "B. 边界重构统一契约"],
        contextSummary: item.summary,
      });
      if (!isProxyResponseStillCurrent(reqTarget, activeTargetRef.current, reqEpoch, requestEpochRef.current)) return;
      setAdvisorTable(res.table);
      // Only switch panel & adjust scroll if the user has not edited, switched panels, or started a write while loading.
      if (interactionSeqRef.current === reqInteractionSeq && writeBusyRef.current === null) {
        actionBarRef.current?.dispatchEvent(new CustomEvent("herdr:preserve-scroll-anchor", { bubbles: true }));
        setActivePanel("advisor");
        preserveActionBarAnchor(advisorWrapRef);
      }
    } catch (err) {
      if (!isProxyResponseStillCurrent(reqTarget, activeTargetRef.current, reqEpoch, requestEpochRef.current)) return;
      setErrorMsg((err as Error).message || "顾问对比暂不可用");
    } finally {
      if (isProxyResponseStillCurrent(reqTarget, activeTargetRef.current, reqEpoch, requestEpochRef.current)) {
        setAdvisorBusy(false);
      }
    }
  };

  const handleHandToBot = async () => {
    if (isAnyWriteBusy || !isDecisionMutable) return;
    interactionSeqRef.current += 1;
    setErrorMsg(null);
    setMoreOpen(false);
    const reqTarget = targetKey;
    const reqEpoch = requestEpochRef.current;
    setWriteBusy("handover");
    try {
      const cleanBaseTitle = (item.title || "").replace(HANDOVER_TITLE_PREFIX_RE, "").trim();
      const sessionKey =
        activeSessionKey?.trim() ||
        item.sourceSessionKey?.trim() ||
        (activeAgentKey ? `agent:${activeAgentKey}` : `thread:${bot.projectId}:${item.itemId}`);
      const res = await handSessionToProjectBot(bot.projectId, {
        title: cleanBaseTitle || undefined,
        sourceSessionKey: sessionKey,
        sourceAgentKey: activeAgentKey || item.sourceAgentKey,
        alignment: serverAlignment,
        messages: buildHandoverMessages(item),
      });
      if (!isProxyResponseStillCurrent(reqTarget, activeTargetRef.current, reqEpoch, requestEpochRef.current)) return;
      setHandoverDone(true);
      toast(
        res.deduplicated
          ? `已同步最新 ${res.preservedMessageCount} 条上下文给「${bot.name}」项目经理`
          : `已无损移交 ${res.preservedMessageCount} 条上下文给「${bot.name}」项目经理`,
      );
    } catch (err) {
      if (!isProxyResponseStillCurrent(reqTarget, activeTargetRef.current, reqEpoch, requestEpochRef.current)) return;
      setErrorMsg((err as Error).message || "移交项目经理接管失败");
    } finally {
      if (isProxyResponseStillCurrent(reqTarget, activeTargetRef.current, reqEpoch, requestEpochRef.current)) {
        setWriteBusy(null);
      }
    }
  };

  const handleEnter = () => {
    setMoreOpen(false);
    if (onEnterProject) onEnterProject(bot);
    else requestEnterProjectWorkspace(bot);
  };

  const chipActiveFlag = stripHeader
    ? stripHeader.isActiveProject
    : chipMeta
      ? chipMeta.isActiveProject
      : undefined;
  const showHistoricalCollapseToggle = defaultCollapsed;
  const missingLabelsText = missingFields.map((f) => PROJECT_ALIGNMENT_FIELD_LABELS[f]).join("、");
  const missingOutOfScope = missingFields.includes("outOfScope");
  const isAdvisorReading = activePanel === "advisor" && Boolean(liveAdvisorTable);
  const visibleFacts = isAdvisorReading
    ? keyFacts.filter((f) => f.field === "outOfScope")
    : keyFacts;
  const hiddenFactCountInAdvisor = isAdvisorReading
    ? Math.max(0, serverValidation.completedCount - visibleFacts.length)
    : extraFields.length;

  return (
    <section
      data-testid="assistant-project-proxy-card"
      data-project-id={bot.projectId}
      data-item-id={item.itemId}
      data-item-status={item.status}
      data-alignment-complete={isCompleteServerSpec ? "true" : "false"}
      data-active-panel={activePanel}
      data-more-open={moreOpen ? "true" : "false"}
      className="asst-proxy-card"
    >
      <div className="asst-proxy-card-head">
        <div className="asst-proxy-card-meta">
          <span
            className="asst-proxy-origin"
            data-testid={chipActiveFlag !== undefined ? `overview-project-chip-${bot.projectId}` : undefined}
            data-active-project={chipActiveFlag !== undefined ? (chipActiveFlag ? "true" : "false") : undefined}
          >
            <span className="asst-proxy-dot" aria-hidden="true" style={{ background: badgeColor }} />
            <strong className="asst-proxy-origin-name">{bot.name}</strong>
          </span>
          {stripHeader ? (
            <span className="asst-overview-stats" aria-label="协作统计">
              {stripHeader.stats.map((seg) => (
                <span key={seg.kind} className="asst-overview-stat-wrap">
                  <span className="asst-overview-sep" aria-hidden="true">·</span>
                  <span className={`asst-overview-stat${seg.kind === "needs_you" ? " is-attention" : ""}`}>
                    {seg.label}
                  </span>
                </span>
              ))}
            </span>
          ) : (
            <span className="asst-proxy-meta-sub">
              <span className="asst-overview-sep" aria-hidden="true">·</span>
              <span>{item.status === "needs_you" ? statusLabel : `${kindLabel} · ${statusLabel}`}</span>
            </span>
          )}
        </div>
        <div className="asst-proxy-head-right">
          {stripHeader ? (
            <button
              type="button"
              className="asst-proxy-text-act asst-proxy-manage-act"
              data-testid="overview-manage-project-bots-btn"
              onClick={stripHeader.onManage}
            >
              管理
            </button>
          ) : null}
          {showHistoricalCollapseToggle ? (
            <button
              type="button"
              className="asst-proxy-text-act"
              data-testid="proxy-card-collapse-btn"
              aria-expanded={!collapsed}
              disabled={isConfirmWritePending}
              onClick={() => { if (!isConfirmWritePending) setCollapsed((v) => !v); }}
            >
              {collapsed ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronUp size={13} aria-hidden="true" />}
              <span>{collapsed ? "展开" : "收起"}</span>
            </button>
          ) : null}
        </div>
      </div>

      <div className="asst-proxy-card-body-head">
        <h4 className="asst-proxy-question">{item.title}</h4>
        {item.summary && !isAdvisorReading ? <p className="asst-proxy-prose">{item.summary}</p> : null}
      </div>

      {!collapsed ? (
        <>
          {visibleFacts.length > 0 ? (
            <dl className={`asst-proxy-facts${isAdvisorReading ? " is-advisor-focus" : ""}`} data-testid="proxy-key-facts">
              {visibleFacts.map(({ field, value }) => (
                <div
                  key={field}
                  className={`asst-proxy-fact-row${field === "outOfScope" ? " is-out-of-scope" : ""}`}
                >
                  <dt className="asst-proxy-fact-label">{PROJECT_ALIGNMENT_FIELD_LABELS[field]}</dt>
                  <dd className="asst-proxy-fact-value">{value}</dd>
                </div>
              ))}
            </dl>
          ) : null}

          <div
            data-testid="proxy-alignment-box"
            className={`asst-proxy-progress-strip${!isCompleteServerSpec && !hasAnyFilledField ? " is-compact-empty" : ""}`}
          >
            <div className="asst-proxy-progress-row">
              {hiddenFactCountInAdvisor > 0 ? (
                <button
                  type="button"
                  className="asst-proxy-disclosure-btn"
                  data-testid="proxy-details-toggle-btn"
                  aria-expanded={activePanel === "details"}
                  aria-label={`方案确认进度：${serverValidation.completedCount}/${serverValidation.totalCount}，${activePanel === "details" ? `收起其余 ${extraFields.length} 项` : `查看其余 ${hiddenFactCountInAdvisor} 项`}`}
                  disabled={isConfirmWritePending}
                  onClick={() => {
                    if (isConfirmWritePending) return;
                    interactionSeqRef.current += 1;
                    setMoreOpen(false);
                    preserveActionBarAnchor();
                    setActivePanel((cur) => toggleProxyPanel(cur, "details"));
                  }}
                >
                  <span className="asst-proxy-progress-count">
                    方案确认进度：{serverValidation.completedCount}/{serverValidation.totalCount}
                  </span>
                  <span className="asst-proxy-progress-hint">
                    <span className="asst-proxy-hint-full">
                      {activePanel === "details"
                        ? `收起其余 ${extraFields.length} 项`
                        : `查看其余 ${hiddenFactCountInAdvisor} 项`}
                    </span>
                    <span className="asst-proxy-hint-compact" aria-hidden="true">
                      {activePanel === "details"
                        ? `收起 ${extraFields.length} 项`
                        : `其余 ${hiddenFactCountInAdvisor} 项`}
                    </span>
                    {activePanel === "details" ? <ChevronUp size={12.5} aria-hidden="true" /> : <ChevronDown size={12.5} aria-hidden="true" />}
                  </span>
                </button>
              ) : (
                <span className="asst-proxy-progress-count">
                  方案确认进度：{serverValidation.completedCount}/{serverValidation.totalCount}
                </span>
              )}

              {!isCompleteServerSpec ? (
                <span
                  data-testid={!hasAnyFilledField ? "proxy-alignment-compact-summary" : "proxy-alignment-missing-summary"}
                  className="asst-proxy-missing-note"
                >
                  {!hasAnyFilledField
                    ? "需先补齐关键要点与「不做范围（必填边界）」"
                    : missingOutOfScope
                      ? `尚缺 ${missingLabelsText}，含「不做范围（必填边界）」`
                      : `尚缺 ${missingLabelsText}`}
                </span>
              ) : null}
            </div>

            {activePanel === "details" && extraFields.length > 0 ? (
              <dl className="asst-proxy-kv-list" data-testid="proxy-alignment-extra-list">
                {extraFields.map(({ field, value }) => (
                  <div key={field} className="asst-proxy-kv-item">
                    <dt className="asst-proxy-kv-label">{PROJECT_ALIGNMENT_FIELD_LABELS[field]}</dt>
                    <dd className="asst-proxy-kv-value">{value}</dd>
                  </div>
                ))}
              </dl>
            ) : null}
          </div>

          {hasDirtyDraft && activePanel !== "reply" && !dirtyGuardOpen ? (
            <div className="asst-proxy-dirty-bar" data-testid="proxy-dirty-draft-banner" role="status">
              <span className="asst-proxy-dirty-copy">有未提交的草稿</span>
              <div className="asst-proxy-dirty-actions">
                <button type="button" className="asst-proxy-text-act" data-testid="proxy-resume-draft-btn" disabled={isConfirmWritePending} onClick={resumeEditingDraft}>
                  继续编辑
                </button>
                <button type="button" className="asst-proxy-text-act" data-testid="proxy-discard-draft-btn" disabled={isConfirmWritePending} onClick={discardDraft}>
                  放弃草稿
                </button>
              </div>
            </div>
          ) : null}

          {errorMsg ? (
            <div role="alert" data-testid="proxy-card-error" className="asst-proxy-error-line">
              <AlertCircle size={13} aria-hidden="true" style={{ flexShrink: 0 }} />
              <span style={{ flex: 1, minWidth: 0 }}>{errorMsg}</span>
              {dirtyGuardOpen ? (
                <div className="asst-proxy-dirty-actions">
                  <button type="button" className="asst-proxy-text-act" data-testid="proxy-guard-resume-btn" disabled={isConfirmWritePending} onClick={resumeEditingDraft}>
                    继续编辑
                  </button>
                  <button type="button" className="asst-proxy-text-act" data-testid="proxy-guard-discard-btn" disabled={isConfirmWritePending} onClick={discardDraft}>
                    放弃草稿
                  </button>
                </div>
              ) : null}
            </div>
          ) : null}

          <ProxyCardActionBar
            actionBarRef={actionBarRef}
            moreTrayRef={moreTrayRef}
            decisionMode={decisionMode}
            isCompleteServerSpec={isCompleteServerSpec}
            advisorEnabled={Boolean(bot.advisorEnabled)}
            activePanel={activePanel}
            writeBusy={writeBusy}
            advisorBusy={advisorBusy}
            moreOpen={moreOpen}
            handoverDone={handoverDone}
            onAcceptAll={() => void handleAcceptAll()}
            onToggleReply={() => {
              if (isConfirmWritePending || !isDecisionMutable) return;
              interactionSeqRef.current += 1;
              setErrorMsg(null);
              setDirtyGuardOpen(false);
              setMoreOpen(false);
              if (activePanel !== "reply") preserveActionBarAnchor();
              setActivePanel((cur) => toggleProxyPanel(cur, "reply"));
            }}
            onConsultAdvisor={() => void handleConsultAdvisor()}
            onToggleMore={(nextOpen) => {
              if (isAnyWriteBusy) return;
              interactionSeqRef.current += 1;
              preserveActionBarAnchor(nextOpen ? moreTrayRef : undefined);
              setMoreOpen(nextOpen);
            }}
            onHandToBot={() => void handleHandToBot()}
            onEnterProject={handleEnter}
          />

          {activePanel === "reply" && isDecisionMutable ? (
            <ProxyCardReplyPane
              serverAlignment={serverAlignment}
              draftEdits={draftEdits}
              replyText={replyText}
              hasDirtyDraft={hasDirtyDraft}
              writeLocked={isConfirmWritePending}
              onFieldChange={(field, val) => {
                if (isConfirmWritePending) return;
                interactionSeqRef.current += 1;
                setDirtyGuardOpen(false);
                setDraftEdits((prev) => updateDraftFieldEdit(serverAlignment, prev, field, val));
              }}
              onReplyTextChange={(val) => {
                if (isConfirmWritePending) return;
                interactionSeqRef.current += 1;
                setDirtyGuardOpen(false);
                setReplyText(val);
              }}
              onDiscard={discardDraft}
              onHide={() => {
                if (isConfirmWritePending) return;
                interactionSeqRef.current += 1;
                setActivePanel("none");
              }}
              onSubmit={() => void handleCustomReplySubmit()}
            />
          ) : null}

          {activePanel === "advisor" && liveAdvisorTable ? (
            <div ref={advisorWrapRef} className="asst-proxy-advisor-wrap">
              <AdvisorConsultCard
                table={liveAdvisorTable}
                onCollapse={() => {
                  if (isConfirmWritePending) return;
                  interactionSeqRef.current += 1;
                  preserveActionBarAnchor();
                  setActivePanel("none");
                }}
                onAdoptOption={isDecisionMutable ? (opt) => {
                  if (isConfirmWritePending) return;
                  interactionSeqRef.current += 1;
                  preserveActionBarAnchor();
                  setDirtyGuardOpen(false);
                  setReplyText((prev) => mergeAdvisorAdoptionIntoDraft(prev, opt));
                  setActivePanel("reply");
                } : undefined}
              />
            </div>
          ) : null}
        </>
      ) : null}
    </section>
  );
});

/** Auto-hydrating inline resolver for `pbproxy:<projectId>:<itemId>` routing receipts (retains working/done history across reloads). */
export const AssistantInlineProjectProxyReceipt = memo(function AssistantInlineProjectProxyReceipt({
  incidentKey,
}: {
  incidentKey?: string;
}) {
  const marker = parseProjectProxyMarker(incidentKey);
  const overview = projectBotStore.use((s) => s.overview);
  const itemsByProject = projectBotStore.use((s) => s.itemsByProject);
  const [hydrating, setHydrating] = useState(false);

  const projects = Array.isArray(overview?.projects) ? overview.projects : [];
  const entry = marker ? projects.find((p) => p?.bot?.projectId === marker.projectId) : undefined;
  const cachedList = marker && Array.isArray(itemsByProject[marker.projectId]) ? itemsByProject[marker.projectId]! : [];
  const item = marker
    ? cachedList.find((x) => x.itemId === marker.itemId) ??
      (entry?.latestNeedsYouItem?.itemId === marker.itemId ? entry.latestNeedsYouItem : undefined)
    : undefined;

  useEffect(() => {
    if (!marker) return;
    if (entry && item) return;
    let cancelled = false;
    setHydrating(true);
    const jobs: Promise<unknown>[] = [];
    if (!entry) jobs.push(loadProjectBotOverview());
    if (!item) jobs.push(fetchProjectItem(marker.projectId, marker.itemId));
    void Promise.all(jobs).finally(() => {
      if (!cancelled) setHydrating(false);
    });
    return () => { cancelled = true; };
  }, [marker?.projectId, marker?.itemId, Boolean(entry), Boolean(item)]);

  if (!marker) return null;
  if (!entry || !item) {
    return hydrating ? (
      <div data-testid="proxy-receipt-hydrating" style={{ fontSize: fs(11.5), color: "var(--muted)", padding: "6px 2px" }}>
        正在同步项目经理代理卡…
      </div>
    ) : null;
  }
  return <AssistantProjectProxyCard bot={entry.bot} item={item} defaultCollapsed={item.status !== "needs_you"} />;
});
