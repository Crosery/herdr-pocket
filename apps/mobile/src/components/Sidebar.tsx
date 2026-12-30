/**
 * Left sliding sidebar: computers and their
 * dynamically scoped Spaces, plus entries for devices and settings. Agent status
 * stays on the home page.
 * Built on RN Animated + PanResponder (no extra navigation dependency).
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Animated, BackHandler, Easing, PanResponder, Pressable, ScrollView, useWindowDimensions, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { mobileRouter as router } from "../lib/routerReadiness";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { Agent, Device } from "@herdr-pocket/protocol";
import { SpaceBadge } from "./agents";
import { Mascot } from "./Mascot";
import { CuteIcon } from "./icons";
import { PocketSearch } from "./pocket";
import { IconTile } from "./ui";
import { usePalette } from "../theme/theme";
import { fonts, radius, space } from "../theme/tokens";

export interface SidebarData {
  hosts: Device[];
  /** Agent count per host id (after the shells toggle). */
  hostCounts: Record<string, number>;
  /** Blocked agent count per host id (online only), for at-a-glance attention badges. */
  hostBlockedCounts?: Record<string, number>;
  /** Space counts are already scoped to the selected computer. */
  allCount: number;
  hostFilter: string | null;
  onHost: (id: string | null) => void;
  spaces: Array<[string, number]>;
  /** Per-host breakdown for spaces sharing a display name across computers. */
  spaceHosts?: Record<string, Array<{ hostId: string; hostName: string; count: number }>>;
  scopeCount: number;
  spaceFilter: string | null;
  onSpace: (name: string | null) => void;
  onNewSpace: () => void;
  onNewInSpace: (name: string, hostId?: string) => void;
  onDeleteSpace?: (name: string, hostId?: string) => void;
}

export function useSidebar() {
  const { width } = useWindowDimensions();
  const panelW = Math.min(340, Math.round(width * 0.86));
  const x = useRef(new Animated.Value(-panelW)).current;
  const [open, setOpen] = useState(false);
  const [mounted, setMounted] = useState(false);
  const openRef = useRef(false);
  const animate = (to: boolean) => {
    openRef.current = to;
    if (to) setMounted(true);
    setOpen(to);
    Animated.timing(x, { toValue: to ? 0 : -panelW, duration: 220, easing: Easing.out(Easing.cubic), useNativeDriver: true }).start(({ finished }) => {
      if (finished && !openRef.current) setMounted(false);
    });
  };
  const settle = (dx: number, vx: number, fromOpen: boolean) => {
    const pos = (fromOpen ? 0 : -panelW) + dx;
    animate(vx > 0.3 || (vx > -0.3 && pos > -panelW / 2));
  };
  // Swipe right from the left edge to open.
  const edge = useMemo(
    () =>
      PanResponder.create({
        onMoveShouldSetPanResponder: (_e, g) => g.dx > 8 && Math.abs(g.dx) > Math.abs(g.dy) * 1.5,
        onPanResponderGrant: () => setMounted(true),
        onPanResponderMove: (_e, g) => x.setValue(Math.min(0, -panelW + Math.max(0, g.dx))),
        onPanResponderRelease: (_e, g) => settle(g.dx, g.vx, false),
        onPanResponderTerminate: () => animate(false),
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [panelW],
  );
  // Swipe left on the open panel to close.
  const panel = useMemo(
    () =>
      PanResponder.create({
        onMoveShouldSetPanResponder: (_e, g) => g.dx < -10 && Math.abs(g.dx) > Math.abs(g.dy) * 1.5,
        onPanResponderMove: (_e, g) => x.setValue(Math.max(-panelW, Math.min(0, g.dx))),
        onPanResponderRelease: (_e, g) => settle(g.dx, g.vx, true),
        onPanResponderTerminate: () => animate(true),
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [panelW],
  );
  useEffect(() => {
    if (!open) return;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      animate(false);
      return true;
    });
    return () => sub.remove();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  return { open, mounted, show: () => animate(true), hide: () => animate(false), x, panelW, edge, panel };
}

function Section({ title, right, children }: { title: string; right?: ReactNode; children: ReactNode }) {
  const p = usePalette();
  return (
    <View style={{ gap: 2, paddingTop: space.lg }}>
      <View style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: space.lg, paddingBottom: space.xs }}>
        <Text style={{ flex: 1, fontFamily: fonts.bodyBold, color: p.muted, fontSize: 12.5 }}>{title}</Text>
        {right}
      </View>
      {children}
    </View>
  );
}

function Item({ on, onPress, lead, label, count, a11y, trailing }: { on?: boolean; onPress: () => void; lead: ReactNode; label: string; count?: number; a11y: string; trailing?: ReactNode }) {
  const p = usePalette();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: !!on }}
      accessibilityLabel={a11y}
      onPress={onPress}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: space.md,
        minHeight: 46,
        marginHorizontal: space.sm,
        paddingHorizontal: space.md,
        borderRadius: radius.pill,
        backgroundColor: on ? p.accentContainer : pressed ? p.surface3 : "transparent",
      })}
    >
      <View style={{ width: 24, alignItems: "center" }}>{lead}</View>
      <Text numberOfLines={1} style={{ flex: 1, color: p.ink, fontFamily: on ? fonts.bodyBold : fonts.bodySemi, fontSize: 14.5 }}>
        {label}
      </Text>
      {count != null ? <Text style={{ color: on ? p.accentText : p.faint, fontFamily: fonts.bodyBold, fontSize: 13 }}>{count}</Text> : null}
      {trailing}
    </Pressable>
  );
}

/* Idle and completed agents stay on the home page; the sidebar is only computer → space navigation. */
/* QuietRow/Fold intentionally removed from the sidebar. */
/*
function QuietRow({ a, offline, onOpen }: { a: Agent; offline?: boolean; onOpen: () => void }) {
  const p = usePalette();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${spacedTitle(a)}，${offline ? "电脑离线" : agentStatusLabel(a)}`}
      onPress={onOpen}
      style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: space.md, minHeight: 50, marginHorizontal: space.sm, paddingHorizontal: space.md, borderRadius: radius.md, backgroundColor: pressed ? p.surface3 : "transparent" })}
    >
      <HarnessAvatar harness={a.harness} isShell={a.isShell} size={30} dim={offline} />
      <View style={{ flex: 1, gap: 1 }}>
        <Text numberOfLines={1} style={{ color: offline ? p.muted : p.ink, fontFamily: fonts.bodySemi, fontSize: 14 }}>
          {spacedTitle(a)}
        </Text>
        <Text numberOfLines={1} style={{ color: p.faint, fontSize: 12 }}>
          {offline ? "电脑离线" : agentStatusLabel(a)} · {relTime(a.statusSince ?? a.updatedAt)}
        </Text>
      </View>
    </Pressable>
  );
}

function Fold({ title, count, children, initial = false }: { title: string; count: number; children: ReactNode; initial?: boolean }) {
  const p = usePalette();
  const [open, setOpen] = useState(initial);
  if (!count) return null;
  return (
    <View style={{ paddingTop: space.md }}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        accessibilityLabel={`${title} ${count} 个，${open ? "点按收起" : "点按展开"}`}
        onPress={() => setOpen((v) => !v)}
        style={{ flexDirection: "row", alignItems: "center", gap: 4, minHeight: 40, paddingHorizontal: space.lg }}
      >
        <MaterialCommunityIcons name={open ? "chevron-down" : "chevron-right"} size={18} color={p.muted} />
        <Text style={{ fontFamily: fonts.bodyBold, color: p.muted, fontSize: 12.5 }}>{title}</Text>
        <Text style={{ fontFamily: fonts.bodyBold, color: p.faint, fontSize: 12.5 }}>{count}</Text>
      </Pressable>
      {open ? children : null}
    </View>
  );
}
*/

export function Sidebar({ s, d }: { s: ReturnType<typeof useSidebar>; d: SidebarData }) {
  // Mount the drawer next to the active responder, never in its place.
  return (
    <>
      {!s.open ? <View {...s.edge.panHandlers} style={{ position: "absolute", left: 0, top: 0, bottom: 0, width: 22 }} /> : null}
      {s.open || s.mounted ? <SidebarContent s={s} d={d} /> : null}
    </>
  );
}

function SidebarContent({ s, d }: { s: ReturnType<typeof useSidebar>; d: SidebarData }) {
  const p = usePalette();
  const insets = useSafeAreaInsets();
  const [drawerQuery, setDrawerQuery] = useState("");
  const [hostsFolded, setHostsFolded] = useState(false);
  const scrim = s.x.interpolate({ inputRange: [-s.panelW, 0], outputRange: [0, 1], extrapolate: "clamp" });
  const dot = (online: boolean) => <View style={{ width: 9, height: 9, borderRadius: 5, backgroundColor: online ? p.ink : p.faint }} />;
  const go = (fn: () => void) => {
    s.hide();
    fn();
  };
  const showFilter = d.hosts.length + d.spaces.length >= 6 || drawerQuery.length > 0;
  const q = drawerQuery.trim().toLowerCase();
  const filteredHosts = useMemo(
    () => (q ? d.hosts.filter((h) => h.name.toLowerCase().includes(q)) : d.hosts),
    [d.hosts, q],
  );
  const filteredSpaces = useMemo(
    () => (q ? d.spaces.filter(([name]) => name.toLowerCase().includes(q)) : d.spaces),
    [d.spaces, q],
  );
  const selectedHostName = d.hostFilter ? d.hosts.find((h) => h.id === d.hostFilter)?.name : null;
  const effectiveHostsFolded = hostsFolded && !q;
  return (
    <>
      <Animated.View pointerEvents={s.open ? "auto" : "none"} style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, backgroundColor: p.scrim, opacity: scrim }}>
        <Pressable accessibilityLabel="关闭侧栏" style={{ flex: 1 }} onPress={s.hide} />
      </Animated.View>
      <Animated.View
        {...s.panel.panHandlers}
        accessibilityViewIsModal={s.open}
        importantForAccessibility={s.open ? "yes" : "no-hide-descendants"}
        style={{
          position: "absolute",
          top: 0,
          bottom: 0,
          left: 0,
          width: s.panelW,
          backgroundColor: p.surface,
          borderTopRightRadius: radius.xl,
          borderBottomRightRadius: radius.xl,
          transform: [{ translateX: s.x }],
          shadowColor: "#000",
          shadowOpacity: 0.18,
          shadowRadius: 16,
          elevation: 12,
        }}
      >
        <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingTop: insets.top + space.md, paddingBottom: insets.bottom + space.lg }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.md, paddingHorizontal: space.lg }}>
            <Mascot mood="default" size={44} />
            <Text style={{ flex: 1, fontFamily: fonts.cute, fontSize: 21, color: p.ink }}>Atmamis</Text>
            <IconTile icon="back" tone="plain" size={40} onPress={s.hide} a11y="关闭侧栏" />
          </View>

          {showFilter ? (
            <View style={{ paddingHorizontal: space.md, paddingTop: space.md }}>
              <PocketSearch placeholder="筛选电脑或空间" value={drawerQuery} onChangeText={setDrawerQuery} />
            </View>
          ) : null}

          <Section
            title={selectedHostName && effectiveHostsFolded ? `电脑 · ${selectedHostName}` : `电脑 (${d.hosts.length})`}
            right={
              d.hosts.length > 1 && !q ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ expanded: !effectiveHostsFolded }}
                  accessibilityLabel={effectiveHostsFolded ? "展开电脑列表" : "收起电脑列表"}
                  onPress={() => setHostsFolded((v) => !v)}
                  hitSlop={6}
                  style={({ pressed }) => ({
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 2,
                    minHeight: 30,
                    paddingHorizontal: 8,
                    borderRadius: radius.pill,
                    backgroundColor: pressed ? p.surface3 : "transparent",
                  })}
                >
                  <Text style={{ color: p.faint, fontFamily: fonts.bodySemi, fontSize: 12 }}>
                    {effectiveHostsFolded ? "展开" : "收起"}
                  </Text>
                  <CuteIcon name={effectiveHostsFolded ? "chevronRight" : "chevronDown"} size={15} color={p.faint} />
                </Pressable>
              ) : null
            }
          >
            {effectiveHostsFolded ? null : (
              <>
                {!q ? (
                  <Item on={!d.hostFilter} onPress={() => d.onHost(null)} lead={<CuteIcon name="screens" size={20} color={p.ink} fill={p.accentContainer} />} label="全部电脑" count={d.allCount} a11y={`全部电脑，${d.allCount} 个 agent`} />
                ) : null}
                {filteredHosts.map((h) => {
                  const blockedN = d.hostBlockedCounts?.[h.id] ?? 0;
                  return (
                    <Item
                      key={h.id}
                      on={d.hostFilter === h.id}
                      onPress={() => d.onHost(d.hostFilter === h.id ? null : h.id)}
                      lead={dot(h.online)}
                      label={h.name}
                      count={d.hostCounts[h.id] ?? 0}
                      a11y={`${h.name}，${h.online ? "在线" : "离线"}，${d.hostCounts[h.id] ?? 0} 个 agent`}
                      trailing={
                        blockedN > 0 ? (
                          <View style={{ backgroundColor: p.errorContainer, borderRadius: radius.pill, paddingHorizontal: 6, paddingVertical: 1 }}>
                            <Text style={{ color: p.error, fontFamily: fonts.bodyBold, fontSize: 11 }}>{blockedN}</Text>
                          </View>
                        ) : undefined
                      }
                    />
                  );
                })}
              </>
            )}
          </Section>

          {
            <Section
              title={d.spaces.length > 0 ? `空间 (${d.spaces.length})` : "空间"}
              right={
                <Pressable accessibilityRole="button" accessibilityLabel="新建空间" onPress={d.onNewSpace} hitSlop={6} style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 2, minHeight: 36, paddingHorizontal: 10, borderRadius: radius.pill, backgroundColor: pressed ? p.surface3 : p.accentContainer })}>
                  <CuteIcon name="plus" size={15} color={p.accentText} strokeWidth={2.6} />
                  <Text style={{ color: p.accentText, fontFamily: fonts.bodyBold, fontSize: 12.5 }}>新建空间</Text>
                </Pressable>
              }
            >
              {!q ? (
                <Item on={!d.spaceFilter} onPress={() => d.onSpace(null)} lead={<CuteIcon name="grid" size={20} color={p.ink} fill={p.accentContainer} />} label="全部空间" count={d.scopeCount} a11y={`全部空间，${d.scopeCount} 个 agent`} />
              ) : null}
              {filteredSpaces.flatMap(([name, n]) => {
                const perHost = d.spaceHosts?.[name];
                const rows =
                  perHost && perHost.length > 1
                    ? perHost.map((h) => ({ rowKey: `${h.hostId}:${name}`, count: h.count, rowHostId: h.hostId, label: `${name} · ${h.hostName}` }))
                    : [{ rowKey: name, count: n, rowHostId: perHost?.[0]?.hostId, label: name }];
                return rows.map(({ rowKey, count, rowHostId, label }) => {
                  const rowActive = d.spaceFilter === name && (!rowHostId || !perHost || perHost.length <= 1 || d.hostFilter === rowHostId);
                  return (
                    <Item
                      key={rowKey}
                      on={d.spaceFilter === name && (!rowHostId || !d.hostFilter || d.hostFilter === rowHostId)}
                      onPress={() => {
                        if (rowHostId && perHost && perHost.length > 1) d.onHost(rowHostId);
                        d.onSpace(rowActive ? null : name);
                      }}
                      lead={<SpaceBadge name={name} size={22} />}
                      label={label}
                      count={count}
                      a11y={`空间 ${label}，${count} 个 agent`}
                      trailing={
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 2, marginRight: -6 }}>
                          <Pressable accessibilityRole="button" accessibilityLabel={`在 ${label} 新建 agent`} onPress={() => d.onNewInSpace(name, typeof rowHostId === "string" ? rowHostId : undefined)} hitSlop={6} style={({ pressed }) => ({ width: 32, height: 32, borderRadius: 16, alignItems: "center", justifyContent: "center", backgroundColor: pressed ? p.surface3 : "transparent" })}>
                            <CuteIcon name="plus" size={16} color={p.muted} strokeWidth={2.4} />
                          </Pressable>
                          {d.onDeleteSpace ? (
                            <Pressable accessibilityRole="button" accessibilityLabel={`关闭空间 ${name}`} onPress={() => d.onDeleteSpace?.(name, typeof rowHostId === "string" ? rowHostId : undefined)} hitSlop={6} style={({ pressed }) => ({ width: 32, height: 32, borderRadius: 16, alignItems: "center", justifyContent: "center", backgroundColor: pressed ? p.surface3 : "transparent" })}>
                              <MaterialCommunityIcons name="trash-can-outline" size={16} color={p.muted} />
                            </Pressable>
                          ) : null}
                        </View>
                      }
                    />
                  );
                });
              })}
              {q && filteredSpaces.length === 0 && filteredHosts.length === 0 ? (
                <Text style={{ color: p.faint, fontSize: 13, paddingHorizontal: space.lg, paddingVertical: space.sm }}>
                  没有匹配的电脑或空间
                </Text>
              ) : null}
            </Section>
          }

          <View style={{ height: 1, backgroundColor: p.divider, marginHorizontal: space.lg, marginTop: space.lg }} />
          <View style={{ paddingTop: space.sm }}>
            <Item onPress={() => go(() => router.navigate("/devices"))} lead={<CuteIcon name="laptop" size={20} color={p.ink} fill={p.accentContainer} />} label="设备" a11y="设备" />
            <Item onPress={() => go(() => router.navigate("/settings"))} lead={<CuteIcon name="gear" size={20} color={p.ink} fill={p.accentContainer} />} label="设置" a11y="设置" />
          </View>
        </ScrollView>
      </Animated.View>
    </>
  );
}
