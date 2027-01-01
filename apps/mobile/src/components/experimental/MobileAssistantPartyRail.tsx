/**
 * Clean Native Two-Zone Party Rail, Harmonized Light/Dark Outer Hub Tokens,
 * 4-App Phone Command Strip (`消息 | 伙伴 | 来源 | 装扮`), and Searchable Roster Sheet
 * for the Mobile Assistant Hub.
 *
 * Layout invariants:
 * - Zone 1 (Squad Formation Strip):
 *   - 1 assistant -> refined single companion row (`<name> · 随身手机` + soft status pill + clean open pill).
 *   - 2-5 assistants -> horizontal neutral frosted portrait tiles with subtle active indicator & unread pill.
 *   - 6+ assistants -> strictly caps visible formation at 4 portrait tiles + clean `+N` roster trigger.
 * - Zone 2 (4-App Phone Command Strip): dedicated full-width breathing row (`消息`, `伙伴`, `来源`, `装扮`)
 *   with 1px hairline frosted pills so tapping any shortcut smoothly opens the Companion Smartphone.
 * - Deterministic ordering: active -> pinned -> recent (lastActiveAt desc) -> stable ID asc.
 */
import { memo, useCallback, useEffect, useMemo, useState, type ComponentType, type ReactNode } from "react";
import { Pressable, ScrollView, StyleSheet, TextInput, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { useMobileProjectBots } from "../../lib/mobileProjectBotClient";
import { resolveDistinctAssistantGlyph } from "../../lib/mobilePhoneAvatars";
import * as pocketMotion from "../../theme/pocketMotion";
import { fonts, radius, space, type Palette } from "../../theme/tokens";
import {
  PerforatedTicketHeader,
  TacticalHardFrame,
  TelemetryStamp,
  resolveRadioHudPalette,
  type RadioHudPalette,
} from "./MobileHudChrome";

export type MobilePhoneLaunchTab = "messages" | "partners" | "memo" | "activity" | "sources" | "journal" | "dressup" | "dress";
export type MobileHudStatusBeacon = "live" | "sync" | "waiting" | "urgent" | "idle";

export interface MobilePartyMember {
  id: string;
  name: string;
  role: string;
  project?: string;
  avatarId?: string;
  accentColor?: string;
  isMain?: boolean;
  active?: boolean;
  pinned?: boolean;
  unreadCount: number;
  status: MobileHudStatusBeacon;
  lastActiveAt: number;
}

export interface MobilePartyRailPlan {
  mode: "single" | "rail" | "overflow";
  ordered: MobilePartyMember[];
  visible: MobilePartyMember[];
  overflow: MobilePartyMember[];
  overflowCount: number;
  overflowUnreadCount: number;
  totalCount: number;
}

export interface MobileHudBeaconView {
  kind: MobileHudStatusBeacon;
  code: "OFFLINE" | "ALERT" | "WAIT" | "SYNC" | "LIVE" | "IDLE";
  label: string;
}

export interface MobileHudTokens {
  dark: boolean;
  cardBg: string;
  cardElevated: string;
  chipBg: string;
  chipPressed: string;
  frameBorder: string;
  borderSoft: string;
  hardShadow: string;
  specularInner: string;
  accentInk: string;
  mutedInk: string;
  telemetryBg: string;
  telemetryInk: string;
  acidLime: string;
  acidLimeInk: string;
  signalOrange: string;
  signalOrangeInk: string;
  signalCyan: string;
  signalCyanInk: string;
  amber: string;
  amberSoft: string;
  amberBorder: string;
  sky: string;
  skySoft: string;
  skyBorder: string;
  jade: string;
  jadeSoft: string;
  jadeBorder: string;
  vermilion: string;
  vermilionSoft: string;
  vermilionBorder: string;
  neutral: string;
  neutralSoft: string;
  neutralBorder: string;
}

export const PARTY_RAIL_DIRECT_MAX = 5;
export const PARTY_RAIL_OVERFLOW_CAP = 4;

/** Unified native Atmamis Light/Dark outer Hub tokens aligned with `resolveRadioHudPalette`. */
export function resolveMobileHudTokens(palette: Pick<Palette, "dark">): MobileHudTokens {
  const radio = resolveRadioHudPalette(Boolean(palette.dark));
  return {
    dark: radio.dark,
    cardBg: radio.surface,
    cardElevated: radio.plate,
    chipBg: radio.plate,
    chipPressed: radio.platePressed,
    frameBorder: radio.border,
    borderSoft: radio.borderSoft,
    hardShadow: radio.hardShadow,
    specularInner: radio.specularTop,
    accentInk: radio.ink,
    mutedInk: radio.mutedInk,
    telemetryBg: radio.recessed,
    telemetryInk: radio.telemetryInk,
    acidLime: radio.acidLime,
    acidLimeInk: radio.acidLimeInk,
    signalOrange: radio.signalOrange,
    signalOrangeInk: radio.signalOrangeInk,
    signalCyan: radio.signalCyan,
    signalCyanInk: radio.signalCyanInk,
    amber: radio.amber,
    amberSoft: radio.amberSoft,
    amberBorder: radio.amberBorder,
    sky: radio.signalCyanText,
    skySoft: radio.acidLimeSoft,
    skyBorder: radio.acidLimeBorder,
    jade: radio.signalCyan,
    jadeSoft: radio.signalCyanSoft,
    jadeBorder: radio.signalCyanBorder,
    vermilion: radio.signalOrange,
    vermilionSoft: radio.signalOrangeSoft,
    vermilionBorder: radio.signalOrangeBorder,
    neutral: radio.neutral,
    neutralSoft: radio.neutralSoft,
    neutralBorder: radio.neutralBorder,
  };
}

/** Zero-padded 2-digit monospaced index (`01`, `02`, ...). */
export function formatHudIndex(index: number): string {
  const safe = Number.isFinite(index) && index >= 0 ? Math.trunc(index) + 1 : 1;
  return safe < 10 ? `0${safe}` : String(safe);
}

/** Resolves semantic beacon color from status kind. */
export function resolveBeaconColors(
  status: MobileHudStatusBeacon,
  hud: MobileHudTokens,
): { dot: string; bg: string; border: string } {
  switch (status) {
    case "urgent": return { dot: hud.signalOrange, bg: hud.vermilionSoft, border: hud.vermilionBorder };
    case "waiting": return { dot: hud.amber, bg: hud.amberSoft, border: hud.amberBorder };
    case "sync": return { dot: hud.acidLime, bg: hud.skySoft, border: hud.skyBorder };
    case "live": return { dot: hud.signalCyan, bg: hud.jadeSoft, border: hud.jadeBorder };
    default: return { dot: hud.neutral, bg: hud.neutralSoft, border: hud.neutralBorder };
  }
}

/** Prioritized live status tag (`ALERT` -> `WAIT` -> `SYNC` -> `LIVE` -> `IDLE` / `OFFLINE`). */
export function resolveMobileHudBeacon(input: {
  online: boolean;
  urgent?: boolean;
  waiting?: boolean;
  busy?: boolean;
  workingCount?: number;
}): MobileHudBeaconView {
  if (!input.online) return { kind: "idle", code: "OFFLINE", label: "离线重连" };
  if (input.urgent) return { kind: "urgent", code: "ALERT", label: "待确认" };
  if (input.waiting) return { kind: "waiting", code: "WAIT", label: "待输入" };
  if (input.busy || (input.workingCount ?? 0) > 0) return { kind: "sync", code: "SYNC", label: "协同执行" };
  return { kind: "live", code: "LIVE", label: "在线待命" };
}

function comparePartyMembers(a: MobilePartyMember, b: MobilePartyMember, activeId?: string | null): number {
  const aActive = (activeId ? a.id === activeId : Boolean(a.active)) ? 1 : 0;
  const bActive = (activeId ? b.id === activeId : Boolean(b.active)) ? 1 : 0;
  if (aActive !== bActive) return bActive - aActive;
  const aPinned = a.pinned ? 1 : 0;
  const bPinned = b.pinned ? 1 : 0;
  if (aPinned !== bPinned) return bPinned - aPinned;
  const aTs = Number.isFinite(a.lastActiveAt) ? a.lastActiveAt : 0;
  const bTs = Number.isFinite(b.lastActiveAt) ? b.lastActiveAt : 0;
  if (aTs !== bTs) return bTs - aTs;
  return a.id.localeCompare(b.id);
}

/** Deterministic rail slot planner: active -> pinned -> recent (lastActiveAt desc) -> stable ID asc. */
export function buildMobilePartyRailSlots(
  members: readonly MobilePartyMember[],
  activeId?: string | null,
): MobilePartyRailPlan {
  const deduped: MobilePartyMember[] = [];
  const seen = new Set<string>();
  for (const m of members) {
    if (!m?.id || seen.has(m.id)) continue;
    seen.add(m.id);
    deduped.push({
      ...m,
      unreadCount: Number.isFinite(m.unreadCount) && m.unreadCount > 0 ? Math.trunc(m.unreadCount) : 0,
      lastActiveAt: Number.isFinite(m.lastActiveAt) ? m.lastActiveAt : 0,
    });
  }
  const ordered = [...deduped].sort((a, b) => comparePartyMembers(a, b, activeId));
  const totalCount = ordered.length;
  if (totalCount <= 1) {
    return { mode: "single", ordered, visible: ordered, overflow: [], overflowCount: 0, overflowUnreadCount: 0, totalCount };
  }
  if (totalCount <= PARTY_RAIL_DIRECT_MAX) {
    return { mode: "rail", ordered, visible: ordered, overflow: [], overflowCount: 0, overflowUnreadCount: 0, totalCount };
  }
  const visible = ordered.slice(0, PARTY_RAIL_OVERFLOW_CAP);
  const overflow = ordered.slice(PARTY_RAIL_OVERFLOW_CAP);
  let overflowUnreadCount = 0;
  for (const m of overflow) overflowUnreadCount += m.unreadCount;
  return { mode: "overflow", ordered, visible, overflow, overflowCount: overflow.length, overflowUnreadCount, totalCount };
}

/** Filters the full assistant roster by name, project, role, or ID while preserving deterministic ordering. */
export function filterMobilePartyRoster(
  members: readonly MobilePartyMember[],
  query: string,
  activeId?: string | null,
): MobilePartyMember[] {
  const ordered = buildMobilePartyRailSlots(members, activeId).ordered;
  const q = query.trim().toLowerCase();
  if (!q) return ordered;
  return ordered.filter((m) => `${m.name}\u0000${m.project ?? ""}\u0000${m.role}\u0000${m.id}`.toLowerCase().includes(q));
}

function resolveRoleAccentColor(member: MobilePartyMember, radio: RadioHudPalette, hud: MobileHudTokens): string {
  const raw = member.accentColor?.trim();
  if (raw && /^#[0-9a-fA-F]{6}$/.test(raw)) return raw;
  return member.isMain ? radio.acidLime : resolveBeaconColors(member.status, hud).dot;
}

const HUD_QUICK_ACTIONS: ReadonlyArray<{
  tab: "messages" | "partners" | "sources" | "dressup";
  colorKey: keyof RadioHudPalette["channelPips"];
  icon: "cellphone-message" | "account-multiple-outline" | "rss" | "palette-outline";
  label: string;
  shortLabel: string;
}> = [
  { tab: "messages", colorKey: "messages", icon: "cellphone-message", label: "打开助理手机消息", shortLabel: "消息" },
  { tab: "partners", colorKey: "partners", icon: "account-multiple-outline", label: "查看伙伴名录", shortLabel: "伙伴" },
  { tab: "sources", colorKey: "journal", icon: "rss", label: "查看消息来源", shortLabel: "来源" },
  { tab: "dressup", colorKey: "dressup", icon: "palette-outline", label: "切换手机装扮", shortLabel: "装扮" },
];

type RosterSheetShellProps = { visible: boolean; onDismiss: () => void; title?: string; sub?: string; children: ReactNode };
let cachedRosterSheet: ComponentType<RosterSheetShellProps> | null = null;
let rosterSheetPromise: Promise<ComponentType<RosterSheetShellProps> | null> | null = null;

function loadRosterSheetShell(): Promise<ComponentType<RosterSheetShellProps> | null> {
  if (cachedRosterSheet) return Promise.resolve(cachedRosterSheet);
  if (!rosterSheetPromise) {
    rosterSheetPromise = import("../pocket")
      .then((m) => {
        if (m?.PocketSheet) cachedRosterSheet = m.PocketSheet as ComponentType<RosterSheetShellProps>;
        return cachedRosterSheet;
      })
      .catch(() => null);
  }
  return rosterSheetPromise;
}

function LazyRosterSheet(props: RosterSheetShellProps & { radio: RadioHudPalette }) {
  const [Impl, setImpl] = useState<ComponentType<RosterSheetShellProps> | null>(() => cachedRosterSheet);
  useEffect(() => {
    if (!props.visible || Impl) return;
    let alive = true;
    void loadRosterSheetShell().then((comp) => { if (alive && comp) setImpl(() => comp); });
    return () => { alive = false; };
  }, [props.visible, Impl]);
  if (!props.visible) return null;
  if (Impl) return <Impl visible onDismiss={props.onDismiss} title={props.title} sub={props.sub}>{props.children}</Impl>;
  return (
    <View testID="mobile-party-roster-fallback" style={styles.fallbackOverlay}>
      <Pressable accessibilityRole="button" accessibilityLabel="关闭助理名录" onPress={props.onDismiss} style={{ flex: 1 }} />
      <View style={[styles.fallbackSheet, { backgroundColor: props.radio.plate, borderColor: props.radio.border }]}>
        <View style={styles.fallbackHead}>
          <View style={{ flex: 1, minWidth: 0 }}>
            {props.title ? <Text style={{ fontFamily: fonts.bodyBold, fontSize: 15, color: props.radio.ink }}>{props.title}</Text> : null}
            {props.sub ? <Text style={{ fontSize: 11.5, color: props.radio.mutedInk }}>{props.sub}</Text> : null}
          </View>
          <Pressable accessibilityRole="button" accessibilityLabel="关闭助理名录" onPress={props.onDismiss} style={styles.fallbackClose}>
            <MaterialCommunityIcons name="close" size={18} color={props.radio.ink} />
          </Pressable>
        </View>
        <ScrollView style={{ flexShrink: 1, minHeight: 0 }} keyboardShouldPersistTaps="handled">{props.children}</ScrollView>
      </View>
    </View>
  );
}

export interface MobileAssistantPartyRailProps {
  palette: Palette;
  assistantName: string;
  online: boolean;
  busy: boolean;
  urgentCount: number;
  activeAssistantId?: string;
  renderMainAvatar: (size: number) => ReactNode;
  renderMemberAvatar?: (member: MobilePartyMember, size: number) => ReactNode;
  onOpenPhone: (opts: { assistantId: string; tab?: MobilePhoneLaunchTab }) => void;
  membersOverride?: readonly MobilePartyMember[];
}

function tactilePressScale(pressed: boolean, reducedMotion: boolean, pressedScale = 0.96): number {
  if (typeof pocketMotion.resolveTactilePressScale === "function") {
    return pocketMotion.resolveTactilePressScale(pressed, reducedMotion, pressedScale);
  }
  return pressed && !reducedMotion ? pressedScale : 1;
}

const STATUS_LABEL: Record<MobileHudStatusBeacon, string> = {
  urgent: "待确认",
  waiting: "待输入",
  sync: "执行中",
  live: "在线",
  idle: "待命",
};

export const MobileAssistantPartyRail = memo(function MobileAssistantPartyRail({
  palette: p,
  assistantName,
  online,
  busy,
  urgentCount,
  activeAssistantId = "main",
  renderMainAvatar,
  renderMemberAvatar: renderMemberAvatarProp,
  onOpenPhone,
  membersOverride,
}: MobileAssistantPartyRailProps) {
  const reducedMotion = pocketMotion.useReducedMotionFlag();
  const projectOverview = useMobileProjectBots((s) => s.overview);
  const [rosterOpen, setRosterOpen] = useState(false);
  const [rosterQuery, setRosterQuery] = useState("");
  const radio = useMemo(() => resolveRadioHudPalette(p.dark), [p.dark]);
  const hud = useMemo(() => resolveMobileHudTokens(p), [p]);

  const members = useMemo<MobilePartyMember[]>(() => {
    if (membersOverride) return [...membersOverride];
    const mainStatus: MobileHudStatusBeacon = !online ? "idle" : urgentCount > 0 ? "urgent" : busy ? "sync" : "live";
    const list: MobilePartyMember[] = [{
      id: "main",
      name: assistantName || "小羊",
      role: "主助理",
      project: "全端总控",
      isMain: true,
      active: activeAssistantId === "main",
      pinned: true,
      unreadCount: urgentCount > 0 ? urgentCount : 0,
      status: mainStatus,
      lastActiveAt: Number.MAX_SAFE_INTEGER,
    }];
    for (const entry of projectOverview?.projects ?? []) {
      const bot = entry.bot;
      if (!bot?.projectId) continue;
      const needs = entry.counts.needs_you ?? 0;
      const working = entry.counts.working ?? 0;
      list.push({
        id: bot.projectId,
        name: bot.name || bot.projectId,
        role: bot.soulSummary?.trim() || "专职助理",
        project: bot.repoPath ? bot.repoPath.split(/[\\/]/).filter(Boolean).pop() || bot.projectId : bot.projectId,
        avatarId: bot.avatarId,
        accentColor: bot.color,
        active: activeAssistantId === bot.projectId,
        pinned: false,
        unreadCount: needs,
        status: needs > 0 ? "waiting" : working > 0 ? "sync" : "live",
        lastActiveAt: entry.latestUpdatedAt || bot.updatedAt || 0,
      });
    }
    return list;
  }, [activeAssistantId, assistantName, busy, membersOverride, online, projectOverview, urgentCount]);

  const plan = useMemo(() => buildMobilePartyRailSlots(members, activeAssistantId), [activeAssistantId, members]);
  const filteredRoster = useMemo(
    () => (rosterOpen ? filterMobilePartyRoster(members, rosterQuery, activeAssistantId) : []),
    [activeAssistantId, members, rosterOpen, rosterQuery],
  );

  const handleOpenPhone = useCallback(
    (assistantId: string, tab: MobilePhoneLaunchTab = "messages") => {
      pocketMotion.triggerCommitHaptic?.(reducedMotion);
      onOpenPhone({ assistantId, tab });
    },
    [onOpenPhone, reducedMotion],
  );
  const handleCloseRoster = useCallback(() => { setRosterOpen(false); setRosterQuery(""); }, []);

  const renderMemberAvatar = (member: MobilePartyMember, size: number) => {
    if (member.isMain) return renderMainAvatar(size);
    if (renderMemberAvatarProp) return renderMemberAvatarProp(member, size);
    const accent = resolveRoleAccentColor(member, radio, hud);
    return (
      <Text style={{ fontFamily: fonts.bodyBold, fontSize: Math.max(11, Math.round(size * 0.5)), color: radio.dark ? accent : radio.ink }}>
        {resolveDistinctAssistantGlyph(member.name)}
      </Text>
    );
  };

  const singleMember = plan.visible[0];
  const singleBeacon = singleMember ? resolveBeaconColors(singleMember.status, hud) : resolveBeaconColors("live", hud);
  const activeMember = plan.ordered[0];

  return (
    <>
      <TacticalHardFrame
        testID="mobile-party-hud-bar"
        dark={p.dark}
        surfaceTone="surface"
        borderWidth={1}
        frameRadius={14}
        style={styles.deckOuter}
        contentStyle={styles.deckInner}
      >
        {/* Zone 1: Squad Formation Strip */}
        <View testID="mobile-party-zone-squad" style={styles.squadZone}>
          {plan.mode === "single" && singleMember ? (
            <Pressable
              testID="mobile-party-single-badge"
              accessibilityRole="button"
              accessibilityLabel={`打开${singleMember.name}的随身手机`}
              onPress={() => handleOpenPhone(singleMember.id, "messages")}
              style={({ pressed }) => [
                styles.callsignPlate,
                {
                  backgroundColor: pressed ? radio.platePressed : radio.plate,
                  borderColor: radio.border,
                  transform: [{ scale: tactilePressScale(pressed, reducedMotion, 0.98) }],
                },
              ]}
            >
              <View style={[styles.callsignAvatar, { backgroundColor: radio.recessed, borderColor: radio.border }]}>
                {renderMemberAvatar(singleMember, 26)}
                <View style={[styles.handheldBadge, { backgroundColor: radio.acidLimeSoft, borderColor: radio.plate }]}>
                  <MaterialCommunityIcons name="cellphone" size={9} color={radio.acidLime} />
                </View>
              </View>
              <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
                <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 13.5, color: radio.ink }}>
                  {`${singleMember.name} · 随身手机`}
                </Text>
                <TelemetryStamp palette={radio} unitCode="主助理" statusText={STATUS_LABEL[singleMember.status]} beaconColor={singleBeacon.dot} />
              </View>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0 }}>
                {singleMember.unreadCount > 0 ? (
                  <View testID="mobile-party-unread-main" style={[styles.unreadBadge, { backgroundColor: radio.signalOrange }]}>
                    <Text style={{ fontFamily: fonts.monoBold, fontSize: 10, color: radio.signalOrangeInk }}>
                      {singleMember.unreadCount > 99 ? "99+" : singleMember.unreadCount}
                    </Text>
                  </View>
                ) : null}
                <View style={[styles.openPill, { backgroundColor: radio.acidLimeSoft, borderColor: radio.acidLimeBorder }]}>
                  <MaterialCommunityIcons name="cellphone-wireless" size={13} color={radio.acidLime} />
                  <Text style={{ fontFamily: fonts.bodySemi, fontSize: 11.5, color: radio.acidLime }}>打开手机</Text>
                </View>
              </View>
            </Pressable>
          ) : (
            <View style={{ gap: 7 }}>
              <View style={styles.squadDeckBar}>
                <View style={styles.categoryLabelRow}>
                  <MaterialCommunityIcons name="account-supervisor-outline" size={13} color={radio.mutedInk} />
                  <Text style={{ fontFamily: fonts.bodySemi, fontSize: 11, color: radio.mutedInk }}>
                    {`随行伙伴 · ${plan.totalCount} 位`}
                  </Text>
                </View>
                <TelemetryStamp
                  palette={radio}
                  unitCode="当前"
                  statusText={activeMember?.name || assistantName}
                  beaconColor={radio.signalCyan}
                />
              </View>
              <View testID="mobile-party-rail" style={styles.multiRail}>
                {plan.visible.map((member) => {
                  const isSelected = member.id === activeAssistantId || Boolean(member.active);
                  const beacon = resolveBeaconColors(member.status, hud);
                  return (
                    <Pressable
                      key={member.id}
                      testID={`mobile-party-slot-${member.id}`}
                      accessibilityRole="button"
                      accessibilityLabel={`打开${member.name}的手机${member.unreadCount > 0 ? `，${member.unreadCount} 项未读` : ""}`}
                      onPress={() => handleOpenPhone(member.id, "messages")}
                      style={({ pressed }) => [
                        styles.squadTile,
                        {
                          backgroundColor: pressed ? radio.platePressed : isSelected ? radio.acidLimeSoft : radio.plate,
                          borderColor: isSelected ? radio.acidLimeBorder : radio.border,
                          transform: [{ scale: tactilePressScale(pressed, reducedMotion, 0.97) }],
                        },
                      ]}
                    >
                      {isSelected ? <View pointerEvents="none" style={[styles.activeTopIndicator, { backgroundColor: radio.acidLime }]} /> : null}
                      <View pointerEvents="none" style={[styles.tileStatusDot, { backgroundColor: beacon.dot, borderColor: radio.plate }]} />
                      {renderMemberAvatar(member, 22)}
                      <Text numberOfLines={1} style={{ fontFamily: isSelected ? fonts.bodyBold : fonts.bodySemi, fontSize: 10.5, color: radio.ink, maxWidth: "100%" }}>
                        {member.name}
                      </Text>
                      {member.unreadCount > 0 ? (
                        <View testID={`mobile-party-unread-${member.id}`} style={[styles.tileUnreadBadge, { backgroundColor: radio.signalOrange, borderColor: radio.surface }]}>
                          <Text style={{ fontFamily: fonts.monoBold, fontSize: 9, color: radio.signalOrangeInk }}>
                            {member.unreadCount > 99 ? "99+" : member.unreadCount}
                          </Text>
                        </View>
                      ) : null}
                    </Pressable>
                  );
                })}
                {plan.mode === "overflow" ? (
                  <Pressable
                    testID="mobile-party-overflow-chip"
                    accessibilityRole="button"
                    accessibilityLabel={`展开其余 ${plan.overflowCount} 位助理${plan.overflowUnreadCount > 0 ? `，${plan.overflowUnreadCount} 项未读` : ""}`}
                    onPress={() => { pocketMotion.triggerCommitHaptic?.(reducedMotion); setRosterOpen(true); }}
                    style={({ pressed }) => [
                      styles.overflowTrigger,
                      {
                        backgroundColor: pressed ? radio.platePressed : radio.acidLimeSoft,
                        borderColor: radio.acidLimeBorder,
                        transform: [{ scale: tactilePressScale(pressed, reducedMotion, 0.97) }],
                      },
                    ]}
                  >
                    <MaterialCommunityIcons name="dots-grid" size={14} color={radio.acidLime} />
                    <Text style={{ fontFamily: fonts.monoBold, fontSize: 12, color: radio.acidLime }}>+{plan.overflowCount}</Text>
                    {plan.overflowUnreadCount > 0 ? (
                      <View testID="mobile-party-overflow-unread" style={[styles.overflowUnreadPip, { backgroundColor: radio.signalOrange, borderColor: radio.surface }]} />
                    ) : null}
                  </Pressable>
                ) : null}
              </View>
            </View>
          )}
        </View>

        <View style={[styles.zoneDivider, { backgroundColor: radio.border }]} />

        {/* Zone 2: Dedicated 4-App Phone Command Strip */}
        <View testID="mobile-hud-quick-actions" style={styles.commandStrip}>
          {HUD_QUICK_ACTIONS.map((act) => {
            const pipColor = radio.channelPips[act.colorKey];
            const softBg = radio.channelSoftBgs[act.colorKey];
            return (
              <Pressable
                key={act.tab}
                testID={`mobile-hud-quick-${act.tab}`}
                accessibilityRole="button"
                accessibilityLabel={act.label}
                onPress={() => handleOpenPhone(activeAssistantId || "main", act.tab)}
                style={({ pressed }) => [
                  styles.appLauncher,
                  {
                    backgroundColor: pressed ? radio.platePressed : radio.plate,
                    borderColor: radio.border,
                    transform: [{ scale: tactilePressScale(pressed, reducedMotion, 0.97) }],
                  },
                ]}
              >
                <View style={[styles.appIconBadge, { backgroundColor: softBg }]}>
                  <MaterialCommunityIcons name={act.icon} size={13} color={pipColor} />
                </View>
                <Text numberOfLines={1} style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: radio.ink, flexShrink: 1 }}>
                  {act.shortLabel}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </TacticalHardFrame>

      {rosterOpen ? (
        <LazyRosterSheet
          visible
          radio={radio}
          onDismiss={handleCloseRoster}
          title={`助理名录 (${plan.totalCount})`}
          sub="按当前、置顶、最近活跃与稳定编号排序，点按打开对应随身手机"
        >
          <View testID="mobile-party-roster-sheet" style={{ gap: 10 }}>
            <PerforatedTicketHeader palette={radio} tag={`共 ${plan.totalCount} 位`} title="全部助理" rightMeta={`${filteredRoster.length} 位匹配`} />
            <View style={[styles.searchBox, { backgroundColor: radio.recessed, borderColor: radio.border }]}>
              <MaterialCommunityIcons name="magnify" size={16} color={radio.mutedInk} />
              <TextInput
                testID="mobile-party-roster-search"
                value={rosterQuery}
                onChangeText={setRosterQuery}
                placeholder="按名称、项目或职责筛选…"
                placeholderTextColor={radio.mutedInk}
                style={{ flex: 1, fontFamily: fonts.bodySemi, fontSize: 13, color: radio.ink, paddingVertical: 8 }}
              />
              {rosterQuery ? (
                <Pressable accessibilityRole="button" accessibilityLabel="清空筛选" onPress={() => setRosterQuery("")} hitSlop={8}>
                  <MaterialCommunityIcons name="close-circle" size={15} color={radio.mutedInk} />
                </Pressable>
              ) : null}
            </View>
            {filteredRoster.length === 0 ? (
              <Text style={{ textAlign: "center", fontSize: 12.5, color: radio.mutedInk, paddingVertical: space.lg }}>没有匹配的助理</Text>
            ) : (
              <View style={{ gap: 7 }}>
                {filteredRoster.map((member, idx) => {
                  const beacon = resolveBeaconColors(member.status, hud);
                  const isCurrent = member.id === activeAssistantId;
                  return (
                    <Pressable
                      key={member.id}
                      testID={`mobile-party-roster-row-${member.id}`}
                      accessibilityRole="button"
                      accessibilityLabel={`打开${member.name}的手机`}
                      onPress={() => { handleCloseRoster(); handleOpenPhone(member.id, "messages"); }}
                      style={({ pressed }) => [
                        styles.rosterRow,
                        {
                          backgroundColor: pressed ? radio.platePressed : isCurrent ? radio.acidLimeSoft : radio.plate,
                          borderColor: isCurrent ? radio.acidLimeBorder : radio.border,
                          transform: [{ scale: tactilePressScale(pressed, reducedMotion, 0.98) }],
                        },
                      ]}
                    >
                      <Text style={{ fontFamily: fonts.monoBold, fontSize: 10.5, color: radio.mutedInk, width: 22 }}>{formatHudIndex(idx)}</Text>
                      <View style={[styles.rosterAvatar, { borderColor: radio.border, backgroundColor: radio.recessed }]}>
                        {renderMemberAvatar(member, 26)}
                      </View>
                      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                          <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 13.5, color: radio.ink, flexShrink: 1 }}>{member.name}</Text>
                          {member.project ? (
                            <View style={[styles.projectTag, { backgroundColor: radio.recessed, borderColor: radio.border }]}>
                              <Text numberOfLines={1} style={{ fontFamily: fonts.bodySemi, fontSize: 10, color: radio.mutedInk }}>{member.project}</Text>
                            </View>
                          ) : null}
                        </View>
                        <Text numberOfLines={1} style={{ fontSize: 11.5, color: radio.mutedInk }}>{member.role}</Text>
                      </View>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                        {member.unreadCount > 0 ? (
                          <View style={[styles.unreadBadge, { backgroundColor: radio.signalOrange }]}>
                            <Text style={{ fontFamily: fonts.monoBold, fontSize: 10, color: radio.signalOrangeInk }}>
                              {member.unreadCount > 99 ? "99+" : member.unreadCount}
                            </Text>
                          </View>
                        ) : null}
                        <View style={[styles.rosterStatusDot, { backgroundColor: beacon.dot }]} />
                        <MaterialCommunityIcons name="chevron-right" size={16} color={radio.mutedInk} />
                      </View>
                    </Pressable>
                  );
                })}
              </View>
            )}
          </View>
        </LazyRosterSheet>
      ) : null}
    </>
  );
});

const styles = StyleSheet.create({
  deckOuter: { marginTop: 6 },
  deckInner: { paddingHorizontal: 8, paddingVertical: 8, gap: 8 },
  squadZone: { width: "100%" },
  callsignPlate: { flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 10, paddingVertical: 8, borderRadius: 12, borderWidth: 1 },
  callsignAvatar: { width: 38, height: 38, borderRadius: 19, borderWidth: 1, alignItems: "center", justifyContent: "center", position: "relative", flexShrink: 0 },
  handheldBadge: { position: "absolute", right: -2, bottom: -2, width: 16, height: 16, borderRadius: 8, borderWidth: 1.5, alignItems: "center", justifyContent: "center" },
  openPill: { flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 10, paddingVertical: 5, borderRadius: 999, borderWidth: 1 },
  unreadBadge: { minWidth: 20, paddingHorizontal: 6, paddingVertical: 2, borderRadius: 999, alignItems: "center", justifyContent: "center" },
  squadDeckBar: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
  categoryLabelRow: { flexDirection: "row", alignItems: "center", gap: 4 },
  multiRail: { flexDirection: "row", alignItems: "stretch", gap: 6 },
  squadTile: { flex: 1, minWidth: 0, height: 52, paddingHorizontal: 4, paddingTop: 6, paddingBottom: 5, borderRadius: 11, borderWidth: 1, alignItems: "center", justifyContent: "space-between", position: "relative" },
  activeTopIndicator: { position: "absolute", top: 0, left: 10, right: 10, height: 2.5, borderBottomLeftRadius: 2, borderBottomRightRadius: 2 },
  tileStatusDot: { position: "absolute", left: 5, top: 6, width: 6, height: 6, borderRadius: 3, borderWidth: 1 },
  tileUnreadBadge: { position: "absolute", right: -4, top: -4, minWidth: 17, paddingHorizontal: 4, paddingVertical: 1, borderRadius: 999, borderWidth: 1.5, alignItems: "center", justifyContent: "center" },
  overflowTrigger: { width: 50, height: 52, borderRadius: 11, borderWidth: 1, alignItems: "center", justifyContent: "center", gap: 2, position: "relative", flexShrink: 0 },
  overflowUnreadPip: { position: "absolute", right: -3, top: -3, width: 9, height: 9, borderRadius: 4.5, borderWidth: 1.5 },
  zoneDivider: { height: StyleSheet.hairlineWidth, width: "100%" },
  commandStrip: { flexDirection: "row", alignItems: "center", gap: 6 },
  appLauncher: { flex: 1, minWidth: 0, minHeight: 38, paddingHorizontal: 5, paddingVertical: 5, borderRadius: 10, borderWidth: 1, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 5 },
  appIconBadge: { width: 22, height: 22, borderRadius: 7, alignItems: "center", justifyContent: "center", flexShrink: 0 },
  searchBox: { flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 10, borderRadius: 12, borderWidth: 1 },
  rosterRow: { flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 11, paddingVertical: 9, borderRadius: 12, borderWidth: 1 },
  rosterAvatar: { width: 34, height: 34, borderRadius: 17, borderWidth: 1, alignItems: "center", justifyContent: "center", overflow: "hidden" },
  projectTag: { paddingHorizontal: 7, paddingVertical: 1.5, borderRadius: 999, borderWidth: 1, maxWidth: 112 },
  rosterStatusDot: { width: 6, height: 6, borderRadius: 3 },
  fallbackOverlay: { position: "absolute", left: 0, right: 0, top: 0, bottom: 0, justifyContent: "flex-end", zIndex: 45 },
  fallbackSheet: { maxHeight: "78%", borderTopLeftRadius: radius.xl, borderTopRightRadius: radius.xl, borderWidth: 1, padding: space.lg, gap: 10, overflow: "hidden" },
  fallbackHead: { flexDirection: "row", alignItems: "center", gap: 8 },
  fallbackClose: { width: 44, height: 44, borderRadius: 22, alignItems: "center", justifyContent: "center" },
});
