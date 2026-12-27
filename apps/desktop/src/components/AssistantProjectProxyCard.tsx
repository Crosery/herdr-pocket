/**
 * Inline Attributed Proxy Card rendered inside the Chief Assistant stream.
 * - Defensively handles partial/malformed payloads with zero crashes.
 * - Pre-validates 6-element alignment & pseudo-confirmations before submission.
 * - Auto-hydrates `pbproxy:<projectId>:<itemId>` receipts on demand so routed & historical cards never vanish.
 */
import { memo, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronUp,
  Edit3,
  Forward,
  Scale,
} from "lucide-react";
import {
  PROJECT_ALIGNMENT_FIELD_LABELS,
  PROJECT_ALIGNMENT_REQUIRED_FIELDS,
  PROJECT_BOT_DEFAULT_COLORS,
  PROJECT_BOT_ROLE_LABEL,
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
import { AdvisorConsultCard } from "./AdvisorConsultCard";
import { PocketButton, PocketInput, PocketTextarea, fs, useToast } from "./PocketUI";

const MAX_HANDOVER_CONTEXT_MESSAGES = 12;
const HANDOVER_TITLE_PREFIX_RE = /^(?:接管(?:会话)?[：:]\s*)+/;

export interface AssistantProjectProxyCardProps {
  bot: ProjectBotRecord;
  item: ProjectItemRecord;
  activeSessionKey?: string;
  activeAgentKey?: string;
  onEnterProject?: (bot: ProjectBotRecord) => void;
  onSettled?: (bot: ProjectBotRecord, item: ProjectItemRecord) => void;
  defaultCollapsed?: boolean;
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
}: AssistantProjectProxyCardProps) {
  const toast = useToast();
  const safeAlignment = item?.alignment && typeof item.alignment === "object" ? item.alignment : {};
  const [collapsed, setCollapsed] = useState(defaultCollapsed);
  const [replyOpen, setReplyOpen] = useState(false);
  const [replyText, setReplyText] = useState("");
  const [draftAlignment, setDraftAlignment] = useState<Partial<ProjectAlignmentSpec>>(() => ({ ...safeAlignment }));
  const [advisorTable, setAdvisorTable] = useState<AdvisorRecommendationTable | null>(() => item?.advisorTable ?? null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [handoverDone, setHandoverDone] = useState(false);
  const actionBarRef = useRef<HTMLDivElement>(null);
  const advisorWrapRef = useRef<HTMLDivElement>(null);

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
        const safeTop = scrollerRect.top + 56;
        if (barRect.top < safeTop) {
          scroller.scrollTop = Math.max(0, scroller.scrollTop - (safeTop - barRect.top));
          return;
        }
        const revealed = revealElRef?.current;
        if (!revealed) return;
        const revRect = revealed.getBoundingClientRect();
        const overflowBottom = Math.max(0, revRect.bottom - (scrollerRect.bottom - 16));
        const maxDown = Math.max(0, barRect.top - safeTop);
        const delta = Math.min(maxDown, overflowBottom);
        if (delta > 1) scroller.scrollTop += Math.round(delta);
      });
    });
  };

  useEffect(() => {
    setDraftAlignment({ ...(item?.alignment && typeof item.alignment === "object" ? item.alignment : {}) });
    setAdvisorTable(item?.advisorTable ?? null);
  }, [item?.itemId]);

  const effectiveAlignment = useMemo<Partial<ProjectAlignmentSpec>>(
    () => ({ ...safeAlignment, ...draftAlignment }),
    [safeAlignment, draftAlignment],
  );
  const validation = useMemo(() => validateProjectAlignmentSpec(effectiveAlignment), [effectiveAlignment]);
  const liveAdvisorTable = advisorTable ?? item?.advisorTable ?? null;

  if (!bot || !item || !bot.projectId || !item.itemId) return null;

  const badgeColor = bot.color || PROJECT_BOT_DEFAULT_COLORS[0];
  const statusLabel = PROJECT_ITEM_STATUS_LABELS[item.status] ?? "需要你";
  const kindLabel = PROJECT_CARD_KIND_LABELS[item.cardKind] ?? "需求对齐";

  const handleAcceptAll = async () => {
    setErrorMsg(null);
    if (!validation.ok) {
      setReplyOpen(true);
      setErrorMsg(validation.errorMessage || "请补齐关键要点与不做范围后再确认");
      return;
    }
    setBusyAction("accept");
    try {
      await replyProjectItem(bot.projectId, item.itemId, {
        mode: "accept_all",
        text: "全采纳当前确认要点，按方案推进。",
        alignment: effectiveAlignment,
        nextStatus: "working",
      });
      setReplyOpen(false);
      onSettled?.(bot, { ...item, status: "working" });
      toast(`已通知「${bot.name}」协作助理开始执行`);
    } catch (err) {
      setErrorMsg((err as Error).message || "提交确认失败");
    } finally {
      setBusyAction(null);
    }
  };

  const handleCustomReplySubmit = async () => {
    setErrorMsg(null);
    const trimmedReply = replyText.trim();
    if (trimmedReply && isPseudoConfirmationText(trimmedReply)) {
      setErrorMsg("不能使用「随便 / 看着办 / 都行 / 你定」等模糊回复确认方案，请明确边界与不做范围");
      return;
    }
    if (!validation.ok) {
      setErrorMsg(validation.errorMessage || "请补齐关键要点与不做范围后再提交");
      return;
    }
    setBusyAction("reply");
    try {
      await replyProjectItem(bot.projectId, item.itemId, {
        mode: "custom_reply",
        text: trimmedReply || "已补充并确认方案边界。",
        alignment: effectiveAlignment,
        nextStatus: "working",
      });
      setReplyText("");
      setReplyOpen(false);
      onSettled?.(bot, { ...item, status: "working" });
      toast(`已回传至「${bot.name}」协作助理`);
    } catch (err) {
      setErrorMsg((err as Error).message || "自定义回复未通过校验");
    } finally {
      setBusyAction(null);
    }
  };

  const handleConsultAdvisor = async () => {
    setErrorMsg(null);
    setBusyAction("advisor");
    try {
      const res = await consultProjectAdvisor(bot.projectId, {
        itemId: item.itemId,
        trigger: "pm_tradeoff",
        explicitUserAsk: true,
        question: `围绕「${item.title}」对比实施方案与风险边界`,
        options: ["A. 最小增量闭环", "B. 边界重构统一契约"],
        contextSummary: item.summary,
      });
      actionBarRef.current?.dispatchEvent(new CustomEvent("herdr:preserve-scroll-anchor", { bubbles: true }));
      setAdvisorTable(res.table);
      preserveActionBarAnchor(advisorWrapRef);
    } catch (err) {
      setErrorMsg((err as Error).message || "顾问对比暂不可用");
    } finally {
      setBusyAction(null);
    }
  };

  const handleHandToBot = async () => {
    setErrorMsg(null);
    setBusyAction("handover");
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
        alignment: effectiveAlignment,
        messages: buildHandoverMessages(item),
      });
      setHandoverDone(true);
      toast(
        res.deduplicated
          ? `已同步最新 ${res.preservedMessageCount} 条上下文给「${bot.name}」项目经理`
          : `已无损移交 ${res.preservedMessageCount} 条上下文给「${bot.name}」项目经理`,
      );
    } catch (err) {
      setErrorMsg((err as Error).message || "移交项目经理接管失败");
    } finally {
      setBusyAction(null);
    }
  };

  const handleEnter = () => {
    if (onEnterProject) onEnterProject(bot);
    else requestEnterProjectWorkspace(bot);
  };

  const isCompleteAlignment = validation.ok;
  const filledFields = PROJECT_ALIGNMENT_REQUIRED_FIELDS.filter((field) => Boolean(effectiveAlignment[field]?.trim()));
  const hasAnyFilledField = filledFields.length > 0;

  return (
    <section
      data-testid="assistant-project-proxy-card"
      data-project-id={bot.projectId}
      data-item-id={item.itemId}
      data-item-status={item.status}
      data-alignment-complete={isCompleteAlignment ? "true" : "false"}
      className="asst-proxy-card"
      style={{
        borderLeft: `3px solid ${badgeColor}`,
      }}
    >
      <div className="asst-proxy-card-head">
        <div className="asst-proxy-card-meta">
          <span aria-hidden="true" style={{ width: 8, height: 8, borderRadius: 99, background: badgeColor, flexShrink: 0 }} />
          <strong style={{ fontSize: fs(13), color: "var(--ink)", overflowWrap: "anywhere" }}>{bot.name}</strong>
          <span className="asst-proxy-meta-sub">{PROJECT_BOT_ROLE_LABEL} · {kindLabel}</span>
          <span
            className={`asst-proxy-status-pill${item.status === "needs_you" ? " is-needs" : item.status === "done" ? " is-done" : ""}`}
          >
            {statusLabel}
          </span>
        </div>
        <PocketButton
          size="sm"
          variant="ghost"
          data-testid="proxy-card-collapse-btn"
          onClick={() => setCollapsed((v) => !v)}
        >
          {collapsed ? <ChevronDown size={13} /> : <ChevronUp size={13} />}
          <span>{collapsed ? "展开详情" : "收起"}</span>
        </PocketButton>
      </div>

      <div className="asst-proxy-card-body-head">
        <div style={{ fontSize: fs(13), fontWeight: 600, color: "var(--ink)", overflowWrap: "anywhere" }}>{item.title}</div>
        {item.summary ? (
          <div style={{ fontSize: fs(12), color: "var(--muted)", overflowWrap: "anywhere" }}>{item.summary}</div>
        ) : null}
      </div>

      {!collapsed ? (
        <>
          <div
            data-testid="proxy-alignment-box"
            className={`asst-proxy-alignment-box${!isCompleteAlignment && !hasAnyFilledField ? " is-compact-empty" : ""}`}
          >
            <div className="asst-proxy-alignment-head">
              <span style={{ fontSize: fs(11.5), fontWeight: 600, color: "var(--ink)" }}>
                方案确认进度：{validation.completedCount}/{validation.totalCount}
              </span>
              <span
                data-testid={!isCompleteAlignment && !hasAnyFilledField ? "proxy-alignment-compact-summary" : undefined}
                style={{ fontSize: fs(11), color: isCompleteAlignment ? "var(--accent-text)" : "var(--muted)" }}
              >
                {isCompleteAlignment
                  ? "要点已齐备（含不做范围）"
                  : !hasAnyFilledField
                    ? "需先补齐关键要点与「不做范围（必填边界）」"
                    : "尚缺剩余要点或「不做范围（必填边界）」"}
              </span>
            </div>
            {isCompleteAlignment || hasAnyFilledField ? (
              <div className="asst-proxy-alignment-grid">
                {(isCompleteAlignment ? PROJECT_ALIGNMENT_REQUIRED_FIELDS : filledFields).map((field) => {
                  const value = effectiveAlignment[field]?.trim() || "";
                  const isOut = field === "outOfScope";
                  return (
                    <div
                      key={field}
                      className={`asst-proxy-alignment-cell${isOut ? " is-out-of-scope" : ""}`}
                    >
                      <div style={{ fontSize: fs(10.5), fontWeight: 600, color: isOut ? "var(--accent-text)" : "var(--muted)" }}>
                        {PROJECT_ALIGNMENT_FIELD_LABELS[field]}
                        {isOut ? "（必填边界）" : ""}
                      </div>
                      <div style={{ fontSize: fs(11.5), color: value ? "var(--ink)" : "var(--faint)", overflowWrap: "anywhere", marginTop: 2 }}>
                        {value || "待补充明确边界"}
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : null}
          </div>

          {errorMsg ? (
            <div
              role="alert"
              data-testid="proxy-card-error"
              style={{
                display: "flex",
                alignItems: "center",
                gap: 6,
                padding: "7px 10px",
                borderRadius: 8,
                border: "1px solid var(--line-pink)",
                background: "var(--accent-soft)",
                color: "var(--accent-text)",
                fontSize: fs(12),
                overflowWrap: "anywhere",
              }}
            >
              <AlertCircle size={13} style={{ flexShrink: 0 }} />
              <span>{errorMsg}</span>
            </div>
          ) : null}

          <div ref={actionBarRef} className="asst-proxy-card-actions">
            {isCompleteAlignment ? (
              <>
                <PocketButton
                  size="sm"
                  variant="primary"
                  data-testid="proxy-accept-all-btn"
                  data-action-mode="accept_all"
                  disabled={busyAction !== null}
                  onClick={() => void handleAcceptAll()}
                >
                  <Check size={12.5} />
                  <span>{item.status === "working" ? "已采纳执行中" : "全采纳"}</span>
                </PocketButton>
                <PocketButton
                  size="sm"
                  variant="ghost"
                  data-testid="proxy-custom-reply-btn"
                  disabled={busyAction !== null}
                  onClick={() => {
                    if (!replyOpen) preserveActionBarAnchor();
                    setReplyOpen((v) => !v);
                  }}
                >
                  <Edit3 size={12.5} />
                  <span>{replyOpen ? "收起自定义回复" : "自定义回复"}</span>
                </PocketButton>
              </>
            ) : (
              <PocketButton
                size="sm"
                variant="primary"
                data-testid="proxy-accept-all-btn"
                data-action-mode="fill_alignment"
                disabled={busyAction !== null}
                onClick={() => {
                  setErrorMsg(null);
                  if (!replyOpen) preserveActionBarAnchor();
                  setReplyOpen((v) => !v);
                }}
              >
                <Edit3 size={12.5} />
                <span>{replyOpen ? "收起补充表单" : "补充要点"}</span>
              </PocketButton>
            )}
            {bot.advisorEnabled ? (
              <PocketButton size="sm" variant="ghost" data-testid="proxy-consult-advisor-btn" disabled={busyAction !== null} onClick={() => void handleConsultAdvisor()}>
                <Scale size={12.5} />
                <span>{busyAction === "advisor" ? "顾问对比中…" : "请顾问对比"}</span>
              </PocketButton>
            ) : null}
            <PocketButton size="sm" variant="ghost" className="asst-proxy-quiet-action" data-testid="proxy-hand-to-bot-btn" disabled={busyAction !== null} onClick={() => void handleHandToBot()}>
              <Forward size={12} />
              <span>{handoverDone ? "已移交接管" : "移交接管"}</span>
            </PocketButton>
            <PocketButton size="sm" variant="ghost" className="asst-proxy-quiet-action" data-testid="proxy-enter-project-btn" onClick={handleEnter}>
              <ArrowUpRight size={12} />
              <span>进入项目</span>
            </PocketButton>
          </div>

          {replyOpen ? (
            <div
              data-testid="proxy-custom-reply-form"
              style={{
                borderRadius: 10,
                border: "1px solid var(--divider)",
                background: "var(--surface-2)",
                padding: 10,
                display: "flex",
                flexDirection: "column",
                gap: 8,
              }}
            >
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(210px, 1fr))", gap: 6 }}>
                {PROJECT_ALIGNMENT_REQUIRED_FIELDS.map((field) => (
                  <label key={field} style={{ display: "flex", flexDirection: "column", gap: 3, fontSize: fs(11), color: field === "outOfScope" ? "var(--accent-text)" : "var(--muted)" }}>
                    <span>
                      {PROJECT_ALIGNMENT_FIELD_LABELS[field]}
                      {field === "outOfScope" ? "（必填边界）" : ""}
                    </span>
                    <PocketInput
                      value={draftAlignment[field] ?? ""}
                      placeholder={`填写明确的${PROJECT_ALIGNMENT_FIELD_LABELS[field]}`}
                      onChange={(e) => setDraftAlignment((prev) => ({ ...prev, [field]: e.target.value }))}
                    />
                  </label>
                ))}
              </div>
              <PocketTextarea
                rows={2}
                value={replyText}
                placeholder="补充拍板说明（禁止只写「随便 / 看着办 / 都行」）"
                onChange={(e) => setReplyText(e.target.value)}
              />
              <div style={{ display: "flex", alignItems: "center", justifyContent: "flex-end", gap: 6 }}>
                <PocketButton size="sm" variant="ghost" onClick={() => setReplyOpen(false)}>取消</PocketButton>
                <PocketButton size="sm" variant="primary" data-testid="proxy-custom-submit-btn" disabled={busyAction !== null} onClick={() => void handleCustomReplySubmit()}>
                  <span>提交给项目经理</span>
                </PocketButton>
              </div>
            </div>
          ) : null}

          {liveAdvisorTable ? (
            <div ref={advisorWrapRef}>
              <AdvisorConsultCard
                table={liveAdvisorTable}
                onAdoptOption={(opt) => {
                  preserveActionBarAnchor();
                  setReplyOpen(true);
                  setReplyText(`采纳顾问倾向方案：${opt}`);
                }}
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
