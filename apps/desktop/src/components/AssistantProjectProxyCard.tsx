/**
 * Inline Attributed Proxy Card rendered inside the Chief Assistant stream.
 * Displays project color badge, Project Manager label, 6-element alignment progress
 * (highlighting mandatory `outOfScope`), and bidirectionally reversible actions.
 */
import { memo, useMemo, useState } from "react";
import {
  AlertCircle,
  ArrowUpRight,
  Briefcase,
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
  PROJECT_BOT_ROLE_LABEL,
  PROJECT_CARD_KIND_LABELS,
  PROJECT_ITEM_STATUS_LABELS,
  validateProjectAlignmentSpec,
  type AdvisorRecommendationTable,
  type ProjectAlignmentSpec,
  type ProjectBotRecord,
  type ProjectItemRecord,
} from "@herdr-pocket/protocol";
import {
  consultProjectAdvisor,
  handSessionToProjectBot,
  parseProjectProxyMarker,
  projectBotStore,
  replyProjectItem,
  requestEnterProjectWorkspace,
} from "../lib/projectBotClient";
import { AdvisorConsultCard } from "./AdvisorConsultCard";
import { PocketBadge, PocketButton, PocketInput, PocketTextarea, fs, useToast } from "./PocketUI";

export interface AssistantProjectProxyCardProps {
  bot: ProjectBotRecord;
  item: ProjectItemRecord;
  activeSessionKey?: string;
  activeAgentKey?: string;
  onEnterProject?: (bot: ProjectBotRecord) => void;
  defaultCollapsed?: boolean;
}

export const AssistantProjectProxyCard = memo(function AssistantProjectProxyCard({
  bot,
  item,
  activeSessionKey,
  activeAgentKey,
  onEnterProject,
  defaultCollapsed = false,
}: AssistantProjectProxyCardProps) {
  const toast = useToast();
  const [collapsed, setCollapsed] = useState(defaultCollapsed);
  const [replyOpen, setReplyOpen] = useState(false);
  const [replyText, setReplyText] = useState("");
  const [draftAlignment, setDraftAlignment] = useState<Partial<ProjectAlignmentSpec>>(() => ({ ...item.alignment }));
  const [advisorTable, setAdvisorTable] = useState<AdvisorRecommendationTable | null>(() => item.advisorTable ?? null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [handoverDone, setHandoverDone] = useState(false);

  const effectiveAlignment = useMemo<Partial<ProjectAlignmentSpec>>(
    () => ({ ...item.alignment, ...draftAlignment }),
    [item.alignment, draftAlignment],
  );
  const validation = useMemo(() => validateProjectAlignmentSpec(effectiveAlignment), [effectiveAlignment]);
  const liveAdvisorTable = advisorTable ?? item.advisorTable ?? null;

  const handleAcceptAll = async () => {
    setErrorMsg(null);
    if (!validation.ok) {
      setReplyOpen(true);
      setErrorMsg(validation.errorMessage || "请补齐 6 要素与不做范围后再拍板");
      return;
    }
    setBusyAction("accept");
    try {
      await replyProjectItem(bot.projectId, item.itemId, {
        mode: "accept_all",
        text: "全采纳当前 6 要素对齐，按方案推进。",
        alignment: effectiveAlignment,
        nextStatus: "working",
      });
      setReplyOpen(false);
      toast(`已通知「${bot.name}」项目经理开始执行`);
    } catch (err) {
      setErrorMsg((err as Error).message || "提交确认失败");
    } finally {
      setBusyAction(null);
    }
  };

  const handleCustomReplySubmit = async () => {
    setErrorMsg(null);
    setBusyAction("reply");
    try {
      await replyProjectItem(bot.projectId, item.itemId, {
        mode: "custom_reply",
        text: replyText.trim() || "已补充并确认 6 要素边界。",
        alignment: effectiveAlignment,
        nextStatus: "working",
      });
      setReplyText("");
      setReplyOpen(false);
      toast(`已回传至「${bot.name}」项目经理`);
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
      setAdvisorTable(res.table);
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
      const sessionKey = activeSessionKey || item.sourceSessionKey || `session:${bot.projectId}:${item.itemId}`;
      const res = await handSessionToProjectBot(bot.projectId, {
        title: `接管：${item.title}`,
        sourceSessionKey: sessionKey,
        sourceAgentKey: activeAgentKey || item.sourceAgentKey,
        alignment: effectiveAlignment,
        messages: [
          { id: `h_u_${item.itemId}`, role: "user", text: item.title, ts: item.createdAt },
          { id: `h_a_${item.itemId}`, role: "assistant", text: item.summary || "已整理初步对齐上下文。", ts: item.updatedAt },
        ],
      });
      setHandoverDone(true);
      toast(`已无损移交 ${res.preservedMessageCount} 条上下文给「${bot.name}」项目经理`);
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

  return (
    <section
      data-testid="assistant-project-proxy-card"
      data-project-id={bot.projectId}
      data-item-id={item.itemId}
      data-item-status={item.status}
      style={{
        borderRadius: 14,
        border: "1px solid var(--divider)",
        borderLeft: `4px solid ${bot.color}`,
        background: "var(--surface)",
        padding: "12px 14px",
        display: "flex",
        flexDirection: "column",
        gap: 10,
        minWidth: 0,
        maxWidth: "100%",
        boxSizing: "border-box",
      }}
    >
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap", minWidth: 0 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 7, flexWrap: "wrap", minWidth: 0 }}>
          <span
            aria-hidden="true"
            style={{ width: 9, height: 9, borderRadius: 99, background: bot.color, flexShrink: 0 }}
          />
          <strong style={{ fontSize: fs(13), color: "var(--ink)", overflowWrap: "anywhere" }}>{bot.name}</strong>
          <PocketBadge tone="pink">
            <Briefcase size={11} style={{ marginRight: 3, verticalAlign: "-1px" }} />
            <span>{PROJECT_BOT_ROLE_LABEL}</span>
          </PocketBadge>
          <PocketBadge tone={item.status === "needs_you" ? "warn" : item.status === "done" ? "mint" : "neutral"}>
            {PROJECT_ITEM_STATUS_LABELS[item.status]}
          </PocketBadge>
          <span style={{ fontSize: fs(11), color: "var(--faint)" }}>{PROJECT_CARD_KIND_LABELS[item.cardKind]}</span>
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

      <div style={{ display: "flex", flexDirection: "column", gap: 3, minWidth: 0 }}>
        <div style={{ fontSize: fs(13.5), fontWeight: 600, color: "var(--ink)", overflowWrap: "anywhere" }}>{item.title}</div>
        {item.summary ? (
          <div style={{ fontSize: fs(12), color: "var(--muted)", overflowWrap: "anywhere" }}>{item.summary}</div>
        ) : null}
      </div>

      {!collapsed ? (
        <>
          <div
            data-testid="proxy-alignment-box"
            style={{
              borderRadius: 10,
              border: "1px solid var(--divider)",
              background: "var(--surface-2)",
              padding: "9px 10px",
              display: "flex",
              flexDirection: "column",
              gap: 6,
              minWidth: 0,
            }}
          >
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
              <span style={{ fontSize: fs(11.5), fontWeight: 600, color: "var(--ink)" }}>
                6 要素对齐进度：{validation.completedCount}/{validation.totalCount}
              </span>
              <span style={{ fontSize: fs(11), color: validation.ok ? "var(--accent-text)" : "var(--muted)" }}>
                {validation.ok ? "已齐备（含不做范围）" : "需补齐必填要素与不做范围"}
              </span>
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(190px, 1fr))", gap: 6 }}>
              {PROJECT_ALIGNMENT_REQUIRED_FIELDS.map((field) => {
                const value = effectiveAlignment[field]?.trim() || "";
                const isOut = field === "outOfScope";
                return (
                  <div
                    key={field}
                    style={{
                      padding: "6px 8px",
                      borderRadius: 8,
                      background: "var(--surface)",
                      border: isOut ? "1px solid var(--line-pink)" : "1px solid var(--divider)",
                      minWidth: 0,
                    }}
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

          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", minWidth: 0 }}>
            <PocketButton
              size="sm"
              variant="primary"
              data-testid="proxy-accept-all-btn"
              disabled={busyAction !== null}
              onClick={() => void handleAcceptAll()}
            >
              <Check size={12.5} />
              <span>{item.status === "working" ? "已采纳执行中" : "全采纳"}</span>
            </PocketButton>
            <PocketButton
              size="sm"
              variant="soft"
              data-testid="proxy-custom-reply-btn"
              disabled={busyAction !== null}
              onClick={() => setReplyOpen((v) => !v)}
            >
              <Edit3 size={12.5} />
              <span>{replyOpen ? "收起自定义回复" : "自定义回复"}</span>
            </PocketButton>
            {bot.advisorEnabled ? (
              <PocketButton
                size="sm"
                variant="soft"
                data-testid="proxy-consult-advisor-btn"
                disabled={busyAction !== null}
                onClick={() => void handleConsultAdvisor()}
              >
                <Scale size={12.5} />
                <span>{busyAction === "advisor" ? "顾问对比中…" : "请顾问对比"}</span>
              </PocketButton>
            ) : null}
            <PocketButton
              size="sm"
              variant="ghost"
              data-testid="proxy-hand-to-bot-btn"
              disabled={busyAction !== null}
              onClick={() => void handleHandToBot()}
            >
              <Forward size={12.5} />
              <span>{handoverDone ? "已移交接管" : "移交项目经理接管"}</span>
            </PocketButton>
            <PocketButton
              size="sm"
              variant="ghost"
              data-testid="proxy-enter-project-btn"
              onClick={handleEnter}
            >
              <ArrowUpRight size={12.5} />
              <span>进入该项目</span>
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
                  <label key={field} style={{ display: "flex", flexDirection: "column", gap: 3, fontSize: fs(11), color: "var(--muted)" }}>
                    <span>{PROJECT_ALIGNMENT_FIELD_LABELS[field]}</span>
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
                <PocketButton size="sm" variant="primary" disabled={busyAction !== null} onClick={() => void handleCustomReplySubmit()}>
                  <span>提交给项目经理</span>
                </PocketButton>
              </div>
            </div>
          ) : null}

          {liveAdvisorTable ? (
            <AdvisorConsultCard
              table={liveAdvisorTable}
              onAdoptOption={(opt) => {
                setReplyOpen(true);
                setReplyText(`采纳顾问倾向方案：${opt}`);
              }}
            />
          ) : null}
        </>
      ) : null}
    </section>
  );
});

/** Thin inline resolver mounted inside assistant message bubbles for `pbproxy:` routing receipts. */
export const AssistantInlineProjectProxyReceipt = memo(function AssistantInlineProjectProxyReceipt({
  incidentKey,
}: {
  incidentKey?: string;
}) {
  const marker = parseProjectProxyMarker(incidentKey);
  const overview = projectBotStore.use((s) => s.overview);
  const itemsByProject = projectBotStore.use((s) => s.itemsByProject);
  if (!marker) return null;
  const entry = overview?.projects.find((p) => p.bot.projectId === marker.projectId);
  const item =
    (itemsByProject[marker.projectId] ?? []).find((x) => x.itemId === marker.itemId) ??
    (entry?.latestNeedsYouItem?.itemId === marker.itemId ? entry.latestNeedsYouItem : undefined);
  if (!entry || !item) return null;
  return <AssistantProjectProxyCard bot={entry.bot} item={item} />;
});
