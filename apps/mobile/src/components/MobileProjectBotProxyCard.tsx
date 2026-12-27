/**
 * Mobile Attributed Proxy Card, On-Demand `pbproxy:` Hydrator, and Compact Collapsible Overview Bar.
 * Strictly receives `palette` from parent and uses pure RN primitives (NEVER imports `../theme/theme` or `./pocket`).
 */
import { memo, useEffect, useMemo, useRef, useState } from "react";
import * as RN from "react-native";
import { Pressable, ScrollView, StyleSheet, TextInput, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import {
  ADVISOR_COLUMN_LABELS, ADVISOR_READ_ONLY_BADGE_LABEL, ADVISOR_TABLE_COLUMNS,
  PROJECT_ALIGNMENT_FIELD_LABELS, PROJECT_ALIGNMENT_REQUIRED_FIELDS, PROJECT_BOT_DEFAULT_COLORS,
  PROJECT_BOT_ROLE_LABEL, PROJECT_CARD_KIND_LABELS, PROJECT_ITEM_STATUS_LABELS,
  isPseudoConfirmationText, validateProjectAlignmentSpec,
  type AdvisorOptionRow, type AdvisorRecommendationTable, type AssistantItem,
  type ProjectAlignmentSpec, type ProjectBotRecord, type ProjectItemRecord,
} from "@herdr-pocket/protocol";
import {
  consultMobileProjectAdvisor, fetchMobileProjectItem, handSessionToMobileProjectBot,
  loadMobileProjectBotOverview, parseProjectProxyMarker, replyMobileProjectItem,
  useMobileProjectBots, type MobileProjectBotClientOptions,
} from "../lib/mobileProjectBotClient";
import { fonts, makePalette, radius, space, type Palette } from "../theme/tokens";

const FALLBACK_PALETTE = makePalette(false);
const HANDOVER_PREFIX_RE = /^(?:接管(?:会话)?[：:]\s*)+/;
const MOBILE_OVERVIEW_LIST_MAX_HEIGHT = 290;

function pickNonEmptyAlignment(
  raw: Partial<ProjectAlignmentSpec> | null | undefined,
): Partial<ProjectAlignmentSpec> | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const out: Partial<ProjectAlignmentSpec> = {};
  let hasAny = false;
  for (const [key, val] of Object.entries(raw)) {
    if (typeof val === "string" && val.trim().length > 0) {
      (out as Record<string, string>)[key] = val;
      hasAny = true;
    }
  }
  return hasAny ? out : undefined;
}

export function mergeMobileAdvisorAdoptionIntoDraft(currentReplyText: string, optionLabel: string): string {
  const opt = optionLabel.trim();
  if (!opt) return currentReplyText;
  const line = `采纳顾问倾向方案：${opt}`;
  const trimmed = currentReplyText.trim();
  if (!trimmed || isPseudoConfirmationText(trimmed)) return line;
  const lines = currentReplyText
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (lines.includes(line)) return currentReplyText;
  return `${currentReplyText.replace(/\s+$/, "")}\n${line}`;
}

export interface MobileProjectBotProxyCardProps {
  bot: ProjectBotRecord;
  item: ProjectItemRecord;
  palette?: Palette;
  apiOptions?: MobileProjectBotClientOptions;
  onReplySubmit?: (payload: {
    projectId: string; itemId: string; mode: "accept_all" | "custom_reply";
    text: string; alignment: Partial<ProjectAlignmentSpec>;
  }) => Promise<ProjectItemRecord | void>;
  onConsultAdvisor?: (payload: {
    projectId: string; itemId: string; question: string;
  }) => Promise<AdvisorRecommendationTable | void>;
  onHandToBot?: (payload: {
    projectId: string; itemId: string; sourceSessionKey: string;
  }) => Promise<ProjectItemRecord | void>;
  onEnterProject?: (bot: ProjectBotRecord) => void;
}

export const MobileProjectBotProxyCard = memo(function MobileProjectBotProxyCard({
  bot, item, palette, apiOptions, onReplySubmit, onConsultAdvisor, onHandToBot, onEnterProject,
}: MobileProjectBotProxyCardProps) {
  const p = palette ?? FALLBACK_PALETTE;
  const safeAlignment = useMemo<Partial<ProjectAlignmentSpec>>(
    () => (item?.alignment && typeof item.alignment === "object" ? item.alignment : {}),
    [item?.alignment],
  );
  const [serverConfirmedAlignment, setServerConfirmedAlignment] = useState<Partial<ProjectAlignmentSpec> | null>(null);
  const [collapsed, setCollapsed] = useState(false);
  const [replyOpen, setReplyOpen] = useState(false);
  const [advisorCollapsed, setAdvisorCollapsed] = useState(false);
  const [replyText, setReplyText] = useState("");
  const [draftAlignment, setDraftAlignment] = useState<Partial<ProjectAlignmentSpec>>(() => ({ ...safeAlignment }));
  const [advisorTable, setAdvisorTable] = useState<AdvisorRecommendationTable | null>(() => item?.advisorTable ?? null);
  const [status, setStatus] = useState(item?.status ?? "needs_you");
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [handoverDone, setHandoverDone] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const submitInFlightRef = useRef(false);
  const handoverInFlightRef = useRef(false);

  useEffect(() => { if (item?.status) setStatus(item.status); }, [item?.status]);
  useEffect(() => {
    setServerConfirmedAlignment(null);
  }, [item?.itemId, item?.alignment]);
  useEffect(() => {
    setDraftAlignment({ ...(item?.alignment && typeof item.alignment === "object" ? item.alignment : {}) });
    setAdvisorTable(item?.advisorTable ?? null);
  }, [item?.itemId]);

  const confirmedAlignment = serverConfirmedAlignment ?? safeAlignment;
  const effectiveAlignment = useMemo<Partial<ProjectAlignmentSpec>>(
    () => ({ ...confirmedAlignment, ...draftAlignment }),
    [confirmedAlignment, draftAlignment],
  );
  const validation = useMemo(() => validateProjectAlignmentSpec(effectiveAlignment), [effectiveAlignment]);
  const liveAdvisor = advisorTable ?? item?.advisorTable ?? null;
  const advisorRows: AdvisorOptionRow[] = Array.isArray(liveAdvisor?.rows)
    ? liveAdvisor.rows.filter((r): r is AdvisorOptionRow => Boolean(r && typeof r === "object"))
    : [];

  if (!bot || !item || !bot.projectId || !item.itemId) return null;

  const accentColor = bot.color || PROJECT_BOT_DEFAULT_COLORS[0];
  const statusLabel = PROJECT_ITEM_STATUS_LABELS[status] ?? "需要你";
  const kindLabel = PROJECT_CARD_KIND_LABELS[item.cardKind] ?? "需求对齐";
  const busy = busyAction !== null;
  const decisionBusy = busyAction === "accept_all" || busyAction === "custom_reply";
  const decisionSettled = status === "working" || status === "done" || status === "canceled";
  const inputsEditable = !decisionBusy && !decisionSettled;
  const acceptLabel =
    status === "working" ? "已采纳执行中" : status === "done" ? "已完成" : status === "canceled" ? "已取消" : "全采纳";
  const hasUnsubmittedDraft =
    replyText.trim().length > 0 ||
    PROJECT_ALIGNMENT_REQUIRED_FIELDS.some(
      (field) => (draftAlignment[field] ?? "").trim() !== (confirmedAlignment[field] ?? "").trim(),
    );

  const discardDraft = () => {
    if (submitInFlightRef.current || decisionBusy) return;
    setReplyText("");
    setDraftAlignment({ ...confirmedAlignment });
    setErrorMsg(null);
    if (decisionSettled) setReplyOpen(false);
  };

  const submitDecision = async (mode: "accept_all" | "custom_reply") => {
    if (submitInFlightRef.current || decisionBusy || decisionSettled) return;
    setErrorMsg(null);
    const trimmedReply = replyText.trim();
    if (mode === "accept_all" && hasUnsubmittedDraft) {
      setReplyOpen(true);
      setErrorMsg("有未提交的回复，请先确认内容");
      return;
    }
    if (mode === "custom_reply" && trimmedReply && isPseudoConfirmationText(trimmedReply)) {
      setErrorMsg("不能使用「随便 / 看着办 / 都行 / 你定」等模糊回复确认需求，请明确边界与不做范围");
      return;
    }
    if (!validation.ok) {
      setReplyOpen(true);
      setErrorMsg(validation.errorMessage || "请先补齐需求要素与不做范围");
      return;
    }
    submitInFlightRef.current = true;
    setBusyAction(mode);
    try {
      const text = mode === "accept_all" ? "手机端全采纳当前方案对齐，按计划推进。" : trimmedReply || "已补充并确认需求边界。";
      if (onReplySubmit) {
        const next = await onReplySubmit({ projectId: bot.projectId, itemId: item.itemId, mode, text, alignment: effectiveAlignment });
        setStatus(next?.status ?? "working");
        if (next?.alignment && typeof next.alignment === "object") {
          setServerConfirmedAlignment({ ...next.alignment });
          setDraftAlignment({ ...next.alignment });
        }
      } else {
        const res = await replyMobileProjectItem(
          bot.projectId, item.itemId, { mode, text, alignment: effectiveAlignment, nextStatus: "working" }, apiOptions,
        );
        setStatus(res.item.status);
        if (res.item.alignment && typeof res.item.alignment === "object") {
          setServerConfirmedAlignment({ ...res.item.alignment });
          setDraftAlignment({ ...res.item.alignment });
        }
      }
      setReplyOpen(false);
      setReplyText("");
    } catch (err) {
      setErrorMsg((err as Error).message || "提交确认失败");
    } finally {
      submitInFlightRef.current = false;
      setBusyAction(null);
    }
  };

  const handleConsult = async () => {
    setErrorMsg(null);
    setBusyAction("advisor");
    try {
      const question = `围绕「${item.title}」对比备选方案`;
      if (onConsultAdvisor) {
        const table = await onConsultAdvisor({ projectId: bot.projectId, itemId: item.itemId, question });
        if (table) { setAdvisorTable(table); setAdvisorCollapsed(false); }
      } else {
        const res = await consultMobileProjectAdvisor(
          bot.projectId,
          { itemId: item.itemId, trigger: "pm_tradeoff", explicitUserAsk: true, question, options: ["A. 最小增量闭环", "B. 边界重构升级"] },
          apiOptions,
        );
        setAdvisorTable(res.table);
        setAdvisorCollapsed(false);
      }
    } catch (err) {
      setErrorMsg((err as Error).message || "顾问对比失败");
    } finally {
      setBusyAction(null);
    }
  };

  const handleHandToBot = async () => {
    if (handoverInFlightRef.current || submitInFlightRef.current || busyAction === "handover" || decisionBusy) return;
    setErrorMsg(null);
    handoverInFlightRef.current = true;
    setBusyAction("handover");
    try {
      const sourceSessionKey = item.sourceSessionKey?.trim() || `mobile-thread:${bot.projectId}:${item.itemId}`;
      if (onHandToBot) {
        await onHandToBot({ projectId: bot.projectId, itemId: item.itemId, sourceSessionKey });
      } else {
        const handoverAlignment = pickNonEmptyAlignment(confirmedAlignment);
        await handSessionToMobileProjectBot(
          bot.projectId,
          {
            title: (item.title || "").replace(HANDOVER_PREFIX_RE, "").trim() || undefined,
            sourceSessionKey,
            ...(handoverAlignment ? { alignment: handoverAlignment } : {}),
            messages: [
              { id: `mh_u_${item.itemId}`, role: "user", text: item.title || "待接管项目事项", ts: item.createdAt || Date.now() },
              { id: `mh_a_${item.itemId}`, role: "assistant", text: item.summary || "已同步手机端上下文。", ts: item.updatedAt || Date.now() },
            ],
          },
          apiOptions,
        );
      }
      setHandoverDone(true);
    } catch (err) {
      setErrorMsg((err as Error).message || "移交项目经理接管失败");
    } finally {
      handoverInFlightRef.current = false;
      setBusyAction(null);
    }
  };

  return (
    <View
      testID="mobile-project-bot-proxy-card"
      style={{
        borderRadius: radius.md, borderWidth: StyleSheet.hairlineWidth, borderColor: p.divider,
        borderLeftWidth: 4, borderLeftColor: accentColor, backgroundColor: p.surface, padding: space.md, gap: space.sm,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.xs }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1, flexWrap: "wrap" }}>
          <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: accentColor }} />
          <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13.5, color: p.ink }}>{bot.name}</Text>
          <View style={{ paddingHorizontal: 7, paddingVertical: 2, borderRadius: radius.pill, backgroundColor: p.surface2 }}>
            <Text style={{ fontSize: 11, fontFamily: fonts.bodySemi, color: p.primary }}>{PROJECT_BOT_ROLE_LABEL}</Text>
          </View>
          <View style={{ paddingHorizontal: 7, paddingVertical: 2, borderRadius: radius.pill, backgroundColor: p.surface2 }}>
            <Text style={{ fontSize: 11, color: p.muted }}>{statusLabel}</Text>
          </View>
          <View testID="mobile-proxy-kind-badge" style={{ paddingHorizontal: 6, paddingVertical: 2, borderRadius: radius.pill, backgroundColor: p.surface2 }}>
            <Text style={{ fontSize: 10.5, color: p.faint }}>{kindLabel}</Text>
          </View>
        </View>
        <Pressable testID="mobile-proxy-collapse-btn" accessibilityRole="button" onPress={() => setCollapsed((v) => !v)} style={{ paddingHorizontal: 6, paddingVertical: 4 }}>
          <MaterialCommunityIcons name={collapsed ? "chevron-down" : "chevron-up"} size={16} color={p.muted} />
        </Pressable>
      </View>

      <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: p.ink }}>{item.title}</Text>
      {item.summary ? <Text style={{ fontSize: 12.5, color: p.muted, lineHeight: 18 }}>{item.summary}</Text> : null}

      {!collapsed ? (
        <View style={{ gap: space.sm }}>
          <View style={{ borderRadius: radius.sm, backgroundColor: p.surface2, padding: space.sm, gap: 4 }}>
            <Text style={{ fontSize: 11.5, fontFamily: fonts.bodySemi, color: p.ink }}>
              需求对齐：{validation.completedCount}/{validation.totalCount}
            </Text>
            {PROJECT_ALIGNMENT_REQUIRED_FIELDS.map((field) => (
              <Text key={field} style={{ fontSize: 11.5, color: field === "outOfScope" ? p.primary : p.muted }}>
                {PROJECT_ALIGNMENT_FIELD_LABELS[field]}：{effectiveAlignment[field]?.trim() || "待明确"}
              </Text>
            ))}
          </View>

          {errorMsg ? (
            <View testID="mobile-proxy-error" style={{ borderRadius: radius.sm, backgroundColor: p.errorContainer, padding: space.sm }}>
              <Text style={{ fontSize: 12, color: p.error }}>{errorMsg}</Text>
            </View>
          ) : null}

          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            <Pressable
              testID="mobile-proxy-accept-btn"
              accessibilityRole="button"
              accessibilityState={{ disabled: busy || decisionSettled }}
              disabled={busy || decisionSettled}
              onPress={() => void submitDecision("accept_all")}
              style={({ pressed }) => ({ paddingHorizontal: 12, paddingVertical: 7, borderRadius: radius.pill, backgroundColor: p.primary, opacity: pressed || busy || decisionSettled ? 0.56 : 1 })}
            >
              <Text style={{ fontSize: 12.5, fontFamily: fonts.bodyBold, color: p.onPrimary }}>
                {acceptLabel}
              </Text>
            </Pressable>

            {!decisionSettled || hasUnsubmittedDraft ? (
              <Pressable
                testID="mobile-proxy-custom-btn"
                accessibilityRole="button"
                disabled={busy}
                onPress={() => setReplyOpen((v) => !v)}
                style={({ pressed }) => ({ paddingHorizontal: 11, paddingVertical: 7, borderRadius: radius.pill, backgroundColor: pressed ? p.surface3 : p.surface2, borderWidth: StyleSheet.hairlineWidth, borderColor: p.divider })}
              >
                <Text style={{ fontSize: 12.5, fontFamily: fonts.bodySemi, color: p.ink }}>
                  {decisionSettled ? (replyOpen ? "收起草稿" : "查看本地草稿") : replyOpen ? "收起回复" : "自定义回复"}
                </Text>
              </Pressable>
            ) : null}

            {bot.advisorEnabled ? (
              <Pressable
                testID="mobile-proxy-advisor-btn"
                accessibilityRole="button"
                disabled={busy}
                onPress={() => void handleConsult()}
                style={({ pressed }) => ({ paddingHorizontal: 11, paddingVertical: 7, borderRadius: radius.pill, backgroundColor: pressed ? p.surface3 : p.surface2, borderWidth: StyleSheet.hairlineWidth, borderColor: p.divider })}
              >
                <Text style={{ fontSize: 12.5, fontFamily: fonts.bodySemi, color: p.ink }}>
                  {busyAction === "advisor" ? "顾问对比中…" : "请顾问对比"}
                </Text>
              </Pressable>
            ) : null}

            <Pressable
              testID="mobile-proxy-handover-btn"
              accessibilityRole="button"
              disabled={busy}
              onPress={() => void handleHandToBot()}
              style={({ pressed }) => ({ paddingHorizontal: 10, paddingVertical: 7, borderRadius: radius.pill, backgroundColor: pressed ? p.surface3 : p.surface2, borderWidth: StyleSheet.hairlineWidth, borderColor: p.divider })}
            >
              <Text style={{ fontSize: 12, fontFamily: fonts.bodySemi, color: p.muted }}>{handoverDone ? "已移交接管" : "移交项目经理接管"}</Text>
            </Pressable>

            {onEnterProject ? (
              <Pressable
                testID="mobile-proxy-enter-btn"
                accessibilityRole="button"
                onPress={() => onEnterProject(bot)}
                style={({ pressed }) => ({ paddingHorizontal: 10, paddingVertical: 7, borderRadius: radius.pill, backgroundColor: pressed ? p.surface3 : p.surface2, borderWidth: StyleSheet.hairlineWidth, borderColor: p.divider })}
              >
                <Text style={{ fontSize: 12, fontFamily: fonts.bodySemi, color: p.ink }}>进入该项目</Text>
              </Pressable>
            ) : null}
          </View>

          {replyOpen && (!decisionSettled || hasUnsubmittedDraft) ? (
            <View testID="mobile-proxy-reply-form" style={{ gap: 6, padding: space.sm, borderRadius: radius.sm, backgroundColor: p.surface2 }}>
              {decisionSettled ? (
                <Text testID="mobile-proxy-settled-draft-note" style={{ fontSize: 11.5, color: p.muted }}>
                  该事项已推进或结束，以下本地草稿仅供复制留存，不可再提交。
                </Text>
              ) : null}
              {PROJECT_ALIGNMENT_REQUIRED_FIELDS.map((field) => (
                <View key={field} style={{ gap: 3 }}>
                  <Text style={{ fontSize: 11.5, fontFamily: fonts.bodySemi, color: field === "outOfScope" ? p.primary : p.muted }}>
                    {PROJECT_ALIGNMENT_FIELD_LABELS[field]}{field === "outOfScope" ? "（必填）" : ""}
                  </Text>
                  <TextInput
                    testID={field === "outOfScope" ? "mobile-proxy-outofscope-input" : `mobile-proxy-field-${field}`}
                    editable={inputsEditable}
                    selectTextOnFocus={decisionSettled}
                    value={draftAlignment[field] ?? ""}
                    onChangeText={(v) => {
                      if (submitInFlightRef.current || decisionBusy || decisionSettled) return;
                      setDraftAlignment((prev) => ({ ...prev, [field]: v }));
                    }}
                    placeholder={`填写明确的${PROJECT_ALIGNMENT_FIELD_LABELS[field]}`}
                    placeholderTextColor={p.faint}
                    style={{ borderWidth: StyleSheet.hairlineWidth, borderColor: p.divider, borderRadius: radius.xs, padding: 8, color: p.ink, backgroundColor: p.surface, opacity: inputsEditable ? 1 : 0.65 }}
                  />
                </View>
              ))}
              <TextInput
                testID="mobile-proxy-reply-input"
                editable={inputsEditable}
                selectTextOnFocus={decisionSettled}
                value={replyText}
                onChangeText={(v) => {
                  if (submitInFlightRef.current || decisionBusy || decisionSettled) return;
                  setReplyText(v);
                }}
                placeholder="补充拍板意见（禁止「随便 / 看着办 / 都行」）"
                placeholderTextColor={p.faint}
                style={{ borderWidth: StyleSheet.hairlineWidth, borderColor: p.divider, borderRadius: radius.xs, padding: 8, color: p.ink, backgroundColor: p.surface, opacity: inputsEditable ? 1 : 0.65 }}
              />
              <View style={{ flexDirection: "row", justifyContent: "flex-end", alignItems: "center", gap: 8 }}>
                {hasUnsubmittedDraft ? (
                  <Pressable
                    testID="mobile-proxy-discard-draft-btn"
                    accessibilityRole="button"
                    accessibilityState={{ disabled: decisionBusy }}
                    disabled={decisionBusy}
                    onPress={discardDraft}
                    style={({ pressed }) => ({ paddingHorizontal: 10, paddingVertical: 6, borderRadius: radius.pill, backgroundColor: pressed ? p.surface3 : p.surface, borderWidth: StyleSheet.hairlineWidth, borderColor: p.divider, opacity: decisionBusy ? 0.56 : 1 })}
                  >
                    <Text style={{ fontSize: 12, fontFamily: fonts.bodySemi, color: p.muted }}>放弃草稿</Text>
                  </Pressable>
                ) : null}
                {!decisionSettled ? (
                  <Pressable
                    testID="mobile-proxy-submit-reply-btn"
                    accessibilityRole="button"
                    accessibilityState={{ disabled: decisionBusy }}
                    disabled={decisionBusy}
                    onPress={() => void submitDecision("custom_reply")}
                    style={{ paddingHorizontal: 12, paddingVertical: 6, borderRadius: radius.pill, backgroundColor: p.primary, opacity: decisionBusy ? 0.56 : 1 }}
                  >
                    <Text style={{ fontSize: 12, fontFamily: fonts.bodyBold, color: p.onPrimary }}>
                      {busyAction === "custom_reply" ? "提交中…" : "提交回复"}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            </View>
          ) : null}

          {liveAdvisor ? (
            <View testID="mobile-advisor-consult-card" style={{ borderRadius: radius.sm, borderWidth: StyleSheet.hairlineWidth, borderColor: p.divider, backgroundColor: p.surface2, padding: space.sm, gap: 6 }}>
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 4 }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                  <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: p.ink }}>方案选型对比</Text>
                  <Text testID="mobile-advisor-readonly-badge" style={{ fontSize: 10.5, fontFamily: fonts.bodySemi, color: p.primary }}>
                    {liveAdvisor.badgeLabel || ADVISOR_READ_ONLY_BADGE_LABEL}
                  </Text>
                </View>
                <Pressable testID="mobile-advisor-collapse-btn" accessibilityRole="button" onPress={() => setAdvisorCollapsed((v) => !v)}>
                  <Text style={{ fontSize: 11, color: p.muted }}>{advisorCollapsed ? "展开对比表" : "收起对比表"}</Text>
                </Pressable>
              </View>
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 6 }}>
                <Text style={{ fontSize: 12, fontFamily: fonts.bodySemi, color: p.ink, flex: 1 }}>
                  倾向建议：{liveAdvisor.preferredOption || advisorRows[0]?.option || "待补充"}
                </Text>
                {liveAdvisor.preferredOption && !decisionSettled ? (
                  <Pressable
                    testID="mobile-advisor-adopt-btn"
                    accessibilityRole="button"
                    disabled={decisionBusy}
                    onPress={() => {
                      if (submitInFlightRef.current || decisionBusy || decisionSettled) return;
                      setReplyOpen(true);
                      setErrorMsg(null);
                      setReplyText((prev) => mergeMobileAdvisorAdoptionIntoDraft(prev, liveAdvisor.preferredOption!));
                    }}
                    style={{ paddingHorizontal: 9, paddingVertical: 4, borderRadius: radius.pill, backgroundColor: p.surface, borderWidth: StyleSheet.hairlineWidth, borderColor: p.primary, opacity: decisionBusy ? 0.56 : 1 }}
                  >
                    <Text style={{ fontSize: 11, fontFamily: fonts.bodySemi, color: p.primary }}>采纳此倾向</Text>
                  </Pressable>
                ) : null}
              </View>
              <Text style={{ fontSize: 11.5, color: p.muted }}>{liveAdvisor.plainLanguageSummary || "仅作只读参考，不改代码不审批。"}</Text>
              {!advisorCollapsed && advisorRows.length > 0 ? (
                <ScrollView horizontal nestedScrollEnabled showsHorizontalScrollIndicator>
                  <View style={{ minWidth: 520, gap: 4 }}>
                    <View style={{ flexDirection: "row", borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: p.divider, paddingBottom: 4 }}>
                      {ADVISOR_TABLE_COLUMNS.map((col) => (
                        <Text key={col} style={{ width: 108, fontSize: 11, fontFamily: fonts.bodyBold, color: p.muted, paddingRight: 6 }}>
                          {ADVISOR_COLUMN_LABELS[col]}
                        </Text>
                      ))}
                    </View>
                    {advisorRows.map((row, idx) => (
                      <View key={`${row.option || "opt"}-${idx}`} style={{ flexDirection: "row", paddingVertical: 3 }}>
                        {ADVISOR_TABLE_COLUMNS.map((col) => (
                          <Text key={col} style={{ width: 108, fontSize: 11, color: p.ink, paddingRight: 6 }}>
                            {typeof row[col] === "string" ? row[col] : ""}
                          </Text>
                        ))}
                      </View>
                    ))}
                  </View>
                </ScrollView>
              ) : null}
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
});

/** Auto-hydrating inline resolver for `pbproxy:<projectId>:<itemId>` routing receipts in mobile chat bubbles. */
export const MobileInlineProjectProxyReceipt = memo(function MobileInlineProjectProxyReceipt({
  incidentKey,
  palette,
  apiOptions,
  onEnterProject,
}: {
  incidentKey?: string;
  palette: Palette;
  apiOptions?: MobileProjectBotClientOptions;
  onEnterProject?: (bot: ProjectBotRecord) => void;
}) {
  const marker = parseProjectProxyMarker(incidentKey);
  const overview = useMobileProjectBots((s) => s.overview);
  const itemsByProject = useMobileProjectBots((s) => s.itemsByProject);
  const projects = Array.isArray(overview?.projects) ? overview.projects : [];
  const entry = marker ? projects.find((e) => e?.bot?.projectId === marker.projectId) : undefined;
  const cached = marker && Array.isArray(itemsByProject[marker.projectId]) ? itemsByProject[marker.projectId]! : [];
  const item = marker
    ? cached.find((x) => x.itemId === marker.itemId) ??
      (entry?.latestNeedsYouItem?.itemId === marker.itemId ? entry.latestNeedsYouItem : undefined)
    : undefined;

  useEffect(() => {
    if (!marker || (entry && item)) return;
    if (!entry) void loadMobileProjectBotOverview(apiOptions);
    if (!item) void fetchMobileProjectItem(marker.projectId, marker.itemId, apiOptions);
  }, [marker?.projectId, marker?.itemId, Boolean(entry), Boolean(item)]);

  if (!marker || !entry || !item) return null;
  return <MobileProjectBotProxyCard bot={entry.bot} item={item} palette={palette} apiOptions={apiOptions} onEnterProject={onEnterProject} />;
});

/** Compact collapsible top overview strip mounted above mobile assistant chat (zero expo-system-ui). */
export const MobileProjectOverviewStrip = memo(function MobileProjectOverviewStrip({
  palette,
  inlineItems,
  padLeft = space.md,
  padRight = space.md,
  onEnterProject,
}: {
  palette: Palette;
  inlineItems?: readonly AssistantItem[];
  padLeft?: number;
  padRight?: number;
  onEnterProject?: (bot: ProjectBotRecord) => void;
}) {
  const overview = useMobileProjectBots((s) => s.overview);
  const [expanded, setExpanded] = useState(false);

  // Auto-collapse expanded project list when the soft keyboard opens so the chat stays readable.
  useEffect(() => {
    const kb = (RN as { Keyboard?: { addListener?: (ev: string, cb: () => void) => { remove?: () => void } } }).Keyboard;
    if (!kb || typeof kb.addListener !== "function") return;
    const onShow = () => setExpanded(false);
    const s1 = kb.addListener("keyboardWillShow", onShow);
    const s2 = kb.addListener("keyboardDidShow", onShow);
    return () => {
      s1?.remove?.();
      s2?.remove?.();
    };
  }, []);

  const inlineIds = useMemo(() => {
    const ids = new Set<string>();
    for (const m of Array.isArray(inlineItems) ? inlineItems : []) {
      const parsed = parseProjectProxyMarker(m?.incidentKey);
      if (parsed) ids.add(parsed.itemId);
    }
    return ids;
  }, [inlineItems]);

  const projects = Array.isArray(overview?.projects) ? overview.projects.filter((e) => Boolean(e?.bot?.projectId)) : [];
  const pendingCards = projects.filter((e) => Boolean(e.latestNeedsYouItem?.itemId) && !inlineIds.has(e.latestNeedsYouItem!.itemId));

  if (projects.length === 0) return null;
  const totals = overview?.totals;

  return (
    <View testID="mobile-project-overview-strip" style={{ paddingLeft: padLeft, paddingRight: padRight, paddingTop: space.xs, gap: space.xs }}>
      <Pressable
        testID="mobile-project-overview-toggle"
        accessibilityRole="button"
        onPress={() => setExpanded((v) => !v)}
        style={{
          flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8,
          paddingHorizontal: space.sm, paddingVertical: 7, borderRadius: radius.sm,
          backgroundColor: palette.surface, borderWidth: StyleSheet.hairlineWidth, borderColor: palette.divider,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1, flexWrap: "wrap" }}>
          <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12, color: palette.ink }}>项目总览</Text>
          <Text style={{ fontSize: 11, color: palette.primary }}>需要你 {totals?.needs_you ?? 0}</Text>
          <Text style={{ fontSize: 11, color: palette.muted }}>工作中 {totals?.working ?? 0}</Text>
          <Text style={{ fontSize: 11, color: palette.muted }}>已完成 {totals?.done ?? 0}</Text>
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
          {pendingCards.length > 0 ? (
            <Text style={{ fontSize: 11, color: palette.primary }}>{expanded ? "收起" : `待拍板 (${pendingCards.length})`}</Text>
          ) : null}
          <MaterialCommunityIcons name={expanded ? "chevron-up" : "chevron-down"} size={15} color={palette.muted} />
        </View>
      </Pressable>
      {expanded && pendingCards.length > 0 ? (
        <ScrollView nestedScrollEnabled style={{ maxHeight: MOBILE_OVERVIEW_LIST_MAX_HEIGHT }} contentContainerStyle={{ gap: space.xs }}>
          {pendingCards.map((entry) => (
            <MobileProjectBotProxyCard
              key={`${entry.bot.projectId}:${entry.latestNeedsYouItem!.itemId}`}
              bot={entry.bot}
              item={entry.latestNeedsYouItem!}
              palette={palette}
              onEnterProject={onEnterProject}
            />
          ))}
        </ScrollView>
      ) : null}
    </View>
  );
});
