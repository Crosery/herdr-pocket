/**
 * Mobile Attributed Proxy Card for 30-second in-place Project Manager decisions & read-only Advisor comparison.
 * Strictly receives `palette` from parent and uses pure RN primitives (NEVER imports `../theme/theme` or `./pocket`).
 */
import { memo, useMemo, useState } from "react";
import { Pressable, ScrollView, StyleSheet, TextInput, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import {
  ADVISOR_COLUMN_LABELS,
  ADVISOR_READ_ONLY_BADGE_LABEL,
  ADVISOR_TABLE_COLUMNS,
  PROJECT_ALIGNMENT_FIELD_LABELS,
  PROJECT_ALIGNMENT_REQUIRED_FIELDS,
  PROJECT_BOT_ROLE_LABEL,
  PROJECT_ITEM_STATUS_LABELS,
  validateProjectAlignmentSpec,
  type AdvisorRecommendationTable,
  type ProjectAlignmentSpec,
  type ProjectBotRecord,
  type ProjectItemRecord,
} from "@herdr-pocket/protocol";
import {
  consultMobileProjectAdvisor,
  parseProjectProxyMarker,
  replyMobileProjectItem,
  useMobileProjectBots,
  type MobileProjectBotClientOptions,
} from "../lib/mobileProjectBotClient";
import { fonts, makePalette, radius, space, type Palette } from "../theme/tokens";

const FALLBACK_PALETTE = makePalette(false);

export interface MobileProjectBotProxyCardProps {
  bot: ProjectBotRecord;
  item: ProjectItemRecord;
  palette?: Palette;
  apiOptions?: MobileProjectBotClientOptions;
  onReplySubmit?: (payload: {
    projectId: string;
    itemId: string;
    mode: "accept_all" | "custom_reply";
    text: string;
    alignment: Partial<ProjectAlignmentSpec>;
  }) => Promise<ProjectItemRecord | void>;
  onConsultAdvisor?: (payload: {
    projectId: string;
    itemId: string;
    question: string;
  }) => Promise<AdvisorRecommendationTable | void>;
}

export const MobileProjectBotProxyCard = memo(function MobileProjectBotProxyCard({
  bot,
  item,
  palette,
  apiOptions,
  onReplySubmit,
  onConsultAdvisor,
}: MobileProjectBotProxyCardProps) {
  const p = palette ?? FALLBACK_PALETTE;
  const [collapsed, setCollapsed] = useState(false);
  const [replyOpen, setReplyOpen] = useState(false);
  const [replyText, setReplyText] = useState("");
  const [draftAlignment, setDraftAlignment] = useState<Partial<ProjectAlignmentSpec>>(() => ({ ...item.alignment }));
  const [advisorTable, setAdvisorTable] = useState<AdvisorRecommendationTable | null>(() => item.advisorTable ?? null);
  const [status, setStatus] = useState(item.status);
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const effectiveAlignment = useMemo<Partial<ProjectAlignmentSpec>>(
    () => ({ ...item.alignment, ...draftAlignment }),
    [item.alignment, draftAlignment],
  );
  const validation = useMemo(() => validateProjectAlignmentSpec(effectiveAlignment), [effectiveAlignment]);
  const liveAdvisor = advisorTable ?? item.advisorTable ?? null;

  const submitDecision = async (mode: "accept_all" | "custom_reply") => {
    setErrorMsg(null);
    if (!validation.ok) {
      setReplyOpen(true);
      setErrorMsg(validation.errorMessage || "请先补齐 6 要素与不做范围");
      return;
    }
    setBusy(true);
    try {
      const text = mode === "accept_all" ? "手机端全采纳当前 6 要素对齐，按方案推进。" : replyText.trim() || "已补充并确认边界。";
      if (onReplySubmit) {
        const next = await onReplySubmit({ projectId: bot.projectId, itemId: item.itemId, mode, text, alignment: effectiveAlignment });
        setStatus(next?.status ?? "working");
      } else {
        const res = await replyMobileProjectItem(
          bot.projectId,
          item.itemId,
          { mode, text, alignment: effectiveAlignment, nextStatus: "working" },
          apiOptions,
        );
        setStatus(res.item.status);
      }
      setReplyOpen(false);
      setReplyText("");
    } catch (err) {
      setErrorMsg((err as Error).message || "提交确认失败");
    } finally {
      setBusy(false);
    }
  };

  const handleConsult = async () => {
    setErrorMsg(null);
    setBusy(true);
    try {
      const question = `围绕「${item.title}」对比备选方案`;
      if (onConsultAdvisor) {
        const table = await onConsultAdvisor({ projectId: bot.projectId, itemId: item.itemId, question });
        if (table) setAdvisorTable(table);
      } else {
        const res = await consultMobileProjectAdvisor(
          bot.projectId,
          { itemId: item.itemId, trigger: "pm_tradeoff", explicitUserAsk: true, question, options: ["A. 最小增量闭环", "B. 边界重构升级"] },
          apiOptions,
        );
        setAdvisorTable(res.table);
      }
    } catch (err) {
      setErrorMsg((err as Error).message || "顾问对比失败");
    } finally {
      setBusy(false);
    }
  };

  return (
    <View
      testID="mobile-project-bot-proxy-card"
      style={{
        borderRadius: radius.md,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: p.divider,
        borderLeftWidth: 4,
        borderLeftColor: bot.color,
        backgroundColor: p.surface,
        padding: space.md,
        gap: space.sm,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.xs }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1, flexWrap: "wrap" }}>
          <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: bot.color }} />
          <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13.5, color: p.ink }}>{bot.name}</Text>
          <View style={{ paddingHorizontal: 7, paddingVertical: 2, borderRadius: radius.pill, backgroundColor: p.surface2 }}>
            <Text style={{ fontSize: 11, fontFamily: fonts.bodySemi, color: p.primary }}>{PROJECT_BOT_ROLE_LABEL}</Text>
          </View>
          <View style={{ paddingHorizontal: 7, paddingVertical: 2, borderRadius: radius.pill, backgroundColor: p.surface2 }}>
            <Text style={{ fontSize: 11, color: p.muted }}>{PROJECT_ITEM_STATUS_LABELS[status]}</Text>
          </View>
        </View>
        <Pressable
          testID="mobile-proxy-collapse-btn"
          accessibilityRole="button"
          onPress={() => setCollapsed((v) => !v)}
          style={{ paddingHorizontal: 6, paddingVertical: 4 }}
        >
          <MaterialCommunityIcons name={collapsed ? "chevron-down" : "chevron-up"} size={16} color={p.muted} />
        </Pressable>
      </View>

      <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: p.ink }}>{item.title}</Text>
      {item.summary ? <Text style={{ fontSize: 12.5, color: p.muted, lineHeight: 18 }}>{item.summary}</Text> : null}

      {!collapsed ? (
        <View style={{ gap: space.sm }}>
          <View style={{ borderRadius: radius.sm, backgroundColor: p.surface2, padding: space.sm, gap: 4 }}>
            <Text style={{ fontSize: 11.5, fontFamily: fonts.bodySemi, color: p.ink }}>
              6 要素对齐：{validation.completedCount}/{validation.totalCount}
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
              disabled={busy}
              onPress={() => void submitDecision("accept_all")}
              style={({ pressed }) => ({
                paddingHorizontal: 12,
                paddingVertical: 7,
                borderRadius: radius.pill,
                backgroundColor: p.primary,
                opacity: pressed || busy ? 0.72 : 1,
              })}
            >
              <Text style={{ fontSize: 12.5, fontFamily: fonts.bodyBold, color: p.onPrimary }}>
                {status === "working" ? "已采纳执行中" : "全采纳"}
              </Text>
            </Pressable>

            <Pressable
              testID="mobile-proxy-custom-btn"
              accessibilityRole="button"
              disabled={busy}
              onPress={() => setReplyOpen((v) => !v)}
              style={({ pressed }) => ({
                paddingHorizontal: 11,
                paddingVertical: 7,
                borderRadius: radius.pill,
                backgroundColor: pressed ? p.surface3 : p.surface2,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: p.divider,
              })}
            >
              <Text style={{ fontSize: 12.5, fontFamily: fonts.bodySemi, color: p.ink }}>
                {replyOpen ? "收起回复" : "自定义回复"}
              </Text>
            </Pressable>

            {bot.advisorEnabled ? (
              <Pressable
                testID="mobile-proxy-advisor-btn"
                accessibilityRole="button"
                disabled={busy}
                onPress={() => void handleConsult()}
                style={({ pressed }) => ({
                  paddingHorizontal: 11,
                  paddingVertical: 7,
                  borderRadius: radius.pill,
                  backgroundColor: pressed ? p.surface3 : p.surface2,
                  borderWidth: StyleSheet.hairlineWidth,
                  borderColor: p.divider,
                })}
              >
                <Text style={{ fontSize: 12.5, fontFamily: fonts.bodySemi, color: p.ink }}>请顾问对比</Text>
              </Pressable>
            ) : null}
          </View>

          {replyOpen ? (
            <View testID="mobile-proxy-reply-form" style={{ gap: 6, padding: space.sm, borderRadius: radius.sm, backgroundColor: p.surface2 }}>
              <Text style={{ fontSize: 11.5, fontFamily: fonts.bodySemi, color: p.primary }}>不做范围（必填）</Text>
              <TextInput
                testID="mobile-proxy-outofscope-input"
                value={draftAlignment.outOfScope ?? ""}
                onChangeText={(v) => setDraftAlignment((prev) => ({ ...prev, outOfScope: v }))}
                placeholder="明确写清本次不做的边界"
                placeholderTextColor={p.faint}
                style={{ borderWidth: StyleSheet.hairlineWidth, borderColor: p.divider, borderRadius: radius.xs, padding: 8, color: p.ink, backgroundColor: p.surface }}
              />
              <TextInput
                testID="mobile-proxy-reply-input"
                value={replyText}
                onChangeText={setReplyText}
                placeholder="补充拍板意见（禁止「随便 / 看着办 / 都行」）"
                placeholderTextColor={p.faint}
                style={{ borderWidth: StyleSheet.hairlineWidth, borderColor: p.divider, borderRadius: radius.xs, padding: 8, color: p.ink, backgroundColor: p.surface }}
              />
              <Pressable
                testID="mobile-proxy-submit-reply-btn"
                accessibilityRole="button"
                disabled={busy}
                onPress={() => void submitDecision("custom_reply")}
                style={{ alignSelf: "flex-end", paddingHorizontal: 12, paddingVertical: 6, borderRadius: radius.pill, backgroundColor: p.primary }}
              >
                <Text style={{ fontSize: 12, fontFamily: fonts.bodyBold, color: p.onPrimary }}>提交回复</Text>
              </Pressable>
            </View>
          ) : null}

          {liveAdvisor ? (
            <View testID="mobile-advisor-consult-card" style={{ borderRadius: radius.sm, borderWidth: StyleSheet.hairlineWidth, borderColor: p.divider, backgroundColor: p.surface2, padding: space.sm, gap: 6 }}>
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 4 }}>
                <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: p.ink }}>方案选型对比</Text>
                <Text testID="mobile-advisor-readonly-badge" style={{ fontSize: 10.5, fontFamily: fonts.bodySemi, color: p.primary }}>
                  {liveAdvisor.badgeLabel || ADVISOR_READ_ONLY_BADGE_LABEL}
                </Text>
              </View>
              <Text style={{ fontSize: 12, fontFamily: fonts.bodySemi, color: p.ink }}>倾向建议：{liveAdvisor.preferredOption}</Text>
              <Text style={{ fontSize: 11.5, color: p.muted }}>{liveAdvisor.plainLanguageSummary}</Text>
              <ScrollView horizontal showsHorizontalScrollIndicator>
                <View style={{ minWidth: 520, gap: 4 }}>
                  <View style={{ flexDirection: "row", borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: p.divider, paddingBottom: 4 }}>
                    {ADVISOR_TABLE_COLUMNS.map((col) => (
                      <Text key={col} style={{ width: 108, fontSize: 11, fontFamily: fonts.bodyBold, color: p.muted, paddingRight: 6 }}>
                        {ADVISOR_COLUMN_LABELS[col]}
                      </Text>
                    ))}
                  </View>
                  {liveAdvisor.rows.map((row, idx) => (
                    <View key={`${row.option}-${idx}`} style={{ flexDirection: "row", paddingVertical: 3 }}>
                      {ADVISOR_TABLE_COLUMNS.map((col) => (
                        <Text key={col} style={{ width: 108, fontSize: 11, color: p.ink, paddingRight: 6 }}>
                          {row[col]}
                        </Text>
                      ))}
                    </View>
                  ))}
                </View>
              </ScrollView>
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
});

/** Thin inline resolver for `pbproxy:` routing receipts mounted inside mobile assistant bubbles. */
export const MobileInlineProjectProxyReceipt = memo(function MobileInlineProjectProxyReceipt({
  incidentKey,
  palette,
}: {
  incidentKey?: string;
  palette: Palette;
}) {
  const marker = parseProjectProxyMarker(incidentKey);
  const overview = useMobileProjectBots((s) => s.overview);
  const itemsByProject = useMobileProjectBots((s) => s.itemsByProject);
  if (!marker) return null;
  const entry = overview?.projects.find((e) => e.bot.projectId === marker.projectId);
  const item =
    (itemsByProject[marker.projectId] ?? []).find((x) => x.itemId === marker.itemId) ??
    (entry?.latestNeedsYouItem?.itemId === marker.itemId ? entry.latestNeedsYouItem : undefined);
  if (!entry || !item) return null;
  return <MobileProjectBotProxyCard bot={entry.bot} item={item} palette={palette} />;
});
