/**
 * Pure presentation assistant confirmation & settled-action receipt card extracted from
 * `app/(tabs)/index.tsx` so the main assistant screen remains well under its line-count ratchet
 * without adding any cross-module store/theme imports.
 */
import { useState, type ComponentProps, type ReactNode } from "react";
import { Platform, Pressable, View } from "react-native";
import { Text as PaperText } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import type { AssistantAction, AssistantItem } from "@herdr-pocket/protocol";
import { resolvePlatformTextSelectable } from "../lib/mobileRenderStability";
import { QUICK_EDIT_BUTTON_LABEL, buildQuickEditPrompt } from "../lib/quickEditPrompt";
import { fonts, radius, space, type Palette } from "../theme/tokens";

function Text({ selectable, ...rest }: ComponentProps<typeof PaperText>) {
  return <PaperText {...rest} selectable={resolvePlatformTextSelectable(selectable, Platform.OS)} />;
}

const ACTION_STATE: Record<string, string> = {
  pending: "等你确认",
  running: "正在执行",
  done: "已完成",
  cancelled: "已取消",
  failed: "失败了",
  expired: "已作废",
  outcome_unknown: "结果待确认",
};

const ACTION_ICONS: Record<
  AssistantAction["kind"],
  | "send-outline"
  | "keyboard-outline"
  | "plus-circle-outline"
  | "stop-circle-outline"
  | "close-circle-outline"
  | "view-dashboard-outline"
  | "restore"
  | "tune-variant"
  | "shield-alert-outline"
> = {
  send: "send-outline",
  keys: "keyboard-outline",
  create: "plus-circle-outline",
  interrupt: "stop-circle-outline",
  close: "close-circle-outline",
  herdr: "view-dashboard-outline",
  resume: "restore",
  set_model: "tune-variant",
  safety_boundary: "shield-alert-outline",
};

function stateLine(a: AssistantAction): string {
  if (a.state === "pending" || !a.result) return ACTION_STATE[a.state] ?? "";
  return a.state === "done" ? a.result : `${ACTION_STATE[a.state]} · ${a.result}`;
}

function SaidLine({ said, palette: p }: { said: string; palette: Palette }) {
  const [open, setOpen] = useState(false);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ expanded: open }}
      accessibilityLabel={`你的原话：${said}`}
      accessibilityHint={open ? "点按收起" : "点按展开全文"}
      onPress={() => setOpen((v) => !v)}
      hitSlop={6}
      style={{ flexDirection: "row", alignItems: "flex-start", gap: 6, minHeight: 32, paddingHorizontal: 2, paddingTop: 2 }}
    >
      <MaterialCommunityIcons name="format-quote-open" size={15} color={p.faint} style={{ marginTop: 1 }} />
      <Text numberOfLines={open ? undefined : 1} style={{ flex: 1, color: p.muted, fontSize: 12.5, lineHeight: 18 }}>
        你的原话：{said}
      </Text>
      <MaterialCommunityIcons name={open ? "chevron-up" : "chevron-down"} size={16} color={p.faint} />
    </Pressable>
  );
}

export function MobileAssistantActionCard({
  item,
  palette: p,
  onDecide,
  onError,
  onEditInChat,
  renderAgentLink,
}: {
  item: AssistantItem;
  palette: Palette;
  onDecide: (id: string, decision: "confirm" | "cancel") => Promise<void>;
  onError: (m: string) => void;
  onEditInChat?: (prompt: string) => void;
  renderAgentLink?: (agentKey: string, compact?: boolean) => ReactNode;
}) {
  const a = item.action!;
  const [working, setWorking] = useState<"confirm" | "cancel" | null>(null);
  const [expanded, setExpanded] = useState(false);
  const pending = a.state === "pending";
  async function decide(d: "confirm" | "cancel") {
    setWorking(d);
    try {
      await onDecide(a.id, d);
    } catch (e) {
      onError((e as Error).message);
    } finally {
      setWorking(null);
    }
  }
  const icon = a.state === "outcome_unknown" ? "alert-circle-outline" : (ACTION_ICONS[a.kind] ?? "send-outline");
  const tone = a.state === "failed" || a.state === "outcome_unknown" ? p.error : a.state === "done" ? p.ink : pending ? p.accentText : p.faint;
  const send = a.kind === "send" && !!a.text;
  const who = a.agentName || a.agentTitle;
  const head = send && who ? `发给「${who}」` : a.summary;
  const where = send ? [a.deviceName, a.agentTitle && a.agentTitle !== who ? a.agentTitle : undefined].filter(Boolean).join(" · ") : "";
  if (!pending) {
    const settledHead =
      a.kind === "send" && who
        ? a.state === "done"
          ? `已发给「${who}」`
          : a.state === "cancelled"
            ? `已取消发给「${who}」`
            : a.state === "failed"
              ? `发给「${who}」失败`
              : a.state === "outcome_unknown"
                ? `发给「${who}」结果待确认`
                : `发给「${who}」`
        : a.summary.replace(/\s+/g, " ").trim();
    const statusText = stateLine(a);
    const statusColor = a.state === "failed" || a.state === "outcome_unknown" ? p.error : p.faint;
    return (
      <View style={{ gap: 4, paddingVertical: 2 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, minHeight: 28 }}>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded }}
            accessibilityLabel={`${settledHead}，${statusText}`}
            accessibilityHint={expanded ? "点按收起详情" : "点按展开详情"}
            onPress={() => setExpanded((v) => !v)}
            hitSlop={6}
            style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 6 }}
          >
            <MaterialCommunityIcons name={icon} size={14} color={statusColor} />
            <Text numberOfLines={1} style={{ flexShrink: 1, color: p.muted, fontSize: 12.5, fontFamily: fonts.bodySemi }}>
              {settledHead}
            </Text>
            {statusText ? (
              <>
                <Text style={{ color: p.faint, fontSize: 12 }}>·</Text>
                <Text numberOfLines={1} style={{ color: statusColor, fontSize: 12 }}>
                  {statusText}
                </Text>
              </>
            ) : null}
            <MaterialCommunityIcons name={expanded ? "chevron-up" : "chevron-down"} size={14} color={p.faint} />
          </Pressable>
          {a.agent && renderAgentLink ? renderAgentLink(a.agent, true) : null}
        </View>
        {expanded ? (
          <View style={{ marginLeft: 8, paddingLeft: 10, paddingVertical: 4, borderLeftWidth: 1.5, borderLeftColor: p.divider, gap: 4 }}>
            <Text style={{ color: p.ink, fontSize: 12.5, lineHeight: 18 }}>{a.summary}</Text>
            {where ? <Text style={{ color: p.faint, fontSize: 12 }}>{where}</Text> : null}
            {send ? (
              <Text selectable style={{ color: p.muted, fontSize: 12.5, lineHeight: 19 }}>
                {a.text}
              </Text>
            ) : null}
            {a.said ? <SaidLine said={a.said} palette={p} /> : null}
          </View>
        ) : null}
      </View>
    );
  }
  return (
    <View style={{ padding: space.md, gap: space.sm, borderRadius: radius.md, backgroundColor: p.surface2, borderWidth: 1.5, borderColor: p.accentBorder }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        <MaterialCommunityIcons name={icon} size={18} color={p.ink} />
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={{ fontFamily: fonts.bodyBold, color: p.ink }}>{head}</Text>
          {where ? (
            <Text numberOfLines={1} style={{ color: p.faint, fontSize: 12 }}>
              {where}
            </Text>
          ) : null}
        </View>
      </View>
      {send ? (
        <View style={{ backgroundColor: p.surface, borderWidth: 1, borderColor: p.divider, borderRadius: radius.sm, padding: space.sm }}>
          <Text selectable style={{ color: p.ink, lineHeight: 21 }}>
            {a.text}
          </Text>
        </View>
      ) : null}
      {send && a.said ? <SaidLine said={a.said} palette={p} /> : null}
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
        <Text style={{ flexGrow: 1, flexShrink: 1, minWidth: 120, color: tone, fontSize: 12.5, fontFamily: fonts.bodySemi }}>{stateLine(a)}</Text>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flexShrink: 0, marginLeft: "auto" }}>
          {onEditInChat ? (
            <Pressable
              testID={`mobile-action-edit-in-chat-${a.id}`}
              accessibilityRole="button"
              disabled={!!working}
              onPress={() =>
                onEditInChat(
                  buildQuickEditPrompt({
                    kind: "approval",
                    title: head,
                    summary: a.text || a.summary,
                    agentName: who,
                  }),
                )
              }
              style={({ pressed }) => ({ minHeight: 32, paddingHorizontal: 10, borderRadius: radius.pill, alignItems: "center", justifyContent: "center", backgroundColor: pressed ? p.surface3 : p.surface, borderWidth: 1, borderColor: p.divider, opacity: working ? 0.55 : 1 })}
            >
              <Text style={{ color: p.accentText, fontSize: 12, fontFamily: fonts.bodySemi }}>{QUICK_EDIT_BUTTON_LABEL}</Text>
            </Pressable>
          ) : null}
          <Pressable
            accessibilityRole="button"
            disabled={!!working}
            onPress={() => void decide("cancel")}
            style={({ pressed }) => ({ minHeight: 32, paddingHorizontal: 12, borderRadius: radius.pill, alignItems: "center", justifyContent: "center", backgroundColor: pressed ? p.surface3 : "transparent", opacity: working ? 0.55 : 1 })}
          >
            <Text style={{ color: p.muted, fontSize: 12.5, fontFamily: fonts.bodySemi }}>{working === "cancel" ? "取消中…" : "取消"}</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            disabled={!!working}
            onPress={() => void decide("confirm")}
            style={({ pressed }) => ({ flexDirection: "row", gap: 4, minHeight: 32, paddingHorizontal: 12, borderRadius: radius.pill, alignItems: "center", justifyContent: "center", backgroundColor: pressed ? p.primaryPressed : p.primary, opacity: working ? 0.55 : 1 })}
          >
            <MaterialCommunityIcons name="check" size={14} color={p.onPrimary} />
            <Text style={{ color: p.onPrimary, fontSize: 12.5, fontFamily: fonts.bodyBold }}>{working === "confirm" ? "执行中…" : "确认执行"}</Text>
          </Pressable>
        </View>
      </View>
      {a.agent && renderAgentLink ? renderAgentLink(a.agent, false) : null}
    </View>
  );
}
