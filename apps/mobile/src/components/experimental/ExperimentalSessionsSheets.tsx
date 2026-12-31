/**
 * Cohesive companion sheets for `ExperimentalSessionsHub`:
 * - `ExperimentalSessionsScopeSheet`: single PocketSheet for host scope (`全部电脑` + exact-ID host
 *   selection + independent non-nested right-side Manage button) and list grouping (`按状态`/`按空间`).
 * - `ExperimentalSessionPreviewSheet`: reversible long-press in-place preview preserving `HarnessAvatar`.
 * - `ExperimentalHostManageSheet`: per-host diagnostics, remote desktop, component updates, auto-restore & QR pairing.
 */
import { sessionPreview } from "../../lib/sessionAttention";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import type { Agent, Device } from "@herdr-pocket/protocol";
import { PocketSheet } from "../pocket";
import { Row, RowDivider, Toggle } from "../rows";
import { HarnessAvatar } from "../ui";
import { agentSpace, agentTitle, canUseMobileChatUi, shortPath } from "../../lib/format";
import { isAgentCompleted } from "../../lib/mobileProjectLocator";
import { call } from "../../lib/relay";
import { createRestoreSettings, restoreCopy, restoreRequest } from "../../lib/restoreSettings";
import { useLive } from "../../lib/store";
import { usePalette } from "../../theme/theme";
import { agentStatusLabel, fonts, radius, space } from "../../theme/tokens";

function HostRestoreSection({ host }: { host: Device }) {
  const online = useLive((s) => s.link === "online");
  const id = online && host.online ? host.id : "";
  const client = useMemo(() => createRestoreSettings(id, restoreRequest(call)), [id]);
  const { settings, legacy, error } = useSyncExternalStore(client.subscribe, client.snapshot, client.snapshot);
  useEffect(() => {
    void client.load();
  }, [client]);
  if (!id) return <Row icon="restart" title={restoreCopy.resume} sub={restoreCopy.offline} dim />;
  return (
    <View style={{ gap: 2 }}>
      <Row
        icon="restart"
        title={restoreCopy.resume}
        sub={legacy ? restoreCopy.legacy : settings ? restoreCopy.about : error || "读取中…"}
        right={
          settings ? (
            <Toggle
              label={restoreCopy.resume}
              value={settings.autoResume}
              disabled={client.disabled("autoResume")}
              onChange={(autoResume) => void client.save({ autoResume })}
            />
          ) : null
        }
      />
      {settings && !legacy ? (
        <>
          <RowDivider />
          <Row
            icon="play-circle-outline"
            title={restoreCopy.continue}
            sub={restoreCopy.continueAbout}
            right={
              <Toggle
                label={restoreCopy.continue}
                value={settings.autoContinueOnRestart}
                disabled={client.disabled("autoContinueOnRestart")}
                onChange={(autoContinueOnRestart) => void client.save({ autoContinueOnRestart })}
              />
            }
          />
        </>
      ) : null}
    </View>
  );
}

export function ExperimentalSessionsScopeSheet({
  visible,
  onDismiss,
  hosts,
  onlineHostsCount,
  totalSessions,
  hostCounts,
  hostFilter,
  grouping,
  projectCount = 0,
  activeProject = null,
  onSelectHost,
  onManageHost,
  onSelectGrouping,
  onOpenProjectPicker,
}: {
  visible: boolean;
  onDismiss: () => void;
  hosts: readonly Device[];
  onlineHostsCount: number;
  totalSessions: number;
  hostCounts: Readonly<Record<string, number>>;
  hostFilter: string | null;
  grouping: string;
  projectCount?: number;
  activeProject?: string | null;
  onSelectHost: (hostId: string | null) => void;
  onManageHost: (host: Device) => void;
  onSelectGrouping: (grouping: "status" | "space") => void;
  onOpenProjectPicker?: () => void;
}) {
  const p = usePalette();
  return (
    <PocketSheet
      visible={visible}
      onDismiss={onDismiss}
      title="电脑与分组"
      sub={hosts.length > 0 ? `${onlineHostsCount} 台电脑在线 · ${totalSessions} 个会话` : "尚未配对电脑"}
    >
      <View style={{ gap: space.md }}>
        <View style={{ gap: 6 }}>
          <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: p.muted, paddingHorizontal: 2 }}>选择电脑</Text>
          <View style={[styles.sheetCard, { backgroundColor: p.surface2, borderColor: p.divider }]}>
            <Pressable
              testID="experimental-scope-all"
              accessibilityRole="button"
              accessibilityState={{ selected: !hostFilter }}
              onPress={() => {
                onSelectHost(null);
                onDismiss();
              }}
              style={({ pressed }) => [styles.scopeRowMain, { backgroundColor: pressed ? p.surface3 : "transparent" }]}
            >
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text
                  numberOfLines={1}
                  style={{
                    fontFamily: !hostFilter ? fonts.bodyBold : fonts.bodySemi,
                    fontSize: 14.5,
                    color: !hostFilter ? p.accentText : p.ink,
                  }}
                >
                  全部电脑
                </Text>
                <Text style={{ fontSize: 12, color: p.muted }}>{totalSessions} 个会话</Text>
              </View>
              {!hostFilter ? <MaterialCommunityIcons name="check" size={18} color={p.accentText} /> : null}
            </Pressable>

            {hosts.map((h) => {
              const selected = hostFilter === h.id;
              const count = hostCounts[h.id] ?? 0;
              return (
                <View
                  key={h.id}
                  style={[styles.scopeHostWrap, { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: p.divider }]}
                >
                  <Pressable
                    testID={`experimental-scope-host-${h.id}`}
                    accessibilityRole="button"
                    accessibilityState={{ selected }}
                    onPress={() => {
                      onSelectHost(h.id);
                      onDismiss();
                    }}
                    style={({ pressed }) => [
                      styles.scopeRowMain,
                      { flex: 1, minWidth: 0, backgroundColor: pressed ? p.surface3 : "transparent" },
                    ]}
                  >
                    <View
                      style={{
                        width: 8,
                        height: 8,
                        borderRadius: 4,
                        backgroundColor: h.online ? p.primary : p.warn,
                        flexShrink: 0,
                      }}
                    />
                    <View style={{ flex: 1, minWidth: 0 }}>
                      <Text
                        numberOfLines={1}
                        style={{
                          fontFamily: selected ? fonts.bodyBold : fonts.bodySemi,
                          fontSize: 14.5,
                          color: selected ? p.accentText : p.ink,
                        }}
                      >
                        {h.name}
                      </Text>
                      <Text style={{ fontSize: 12, color: p.muted }}>
                        {h.online ? "在线" : "离线"} · {count} 个会话
                      </Text>
                    </View>
                    {selected ? <MaterialCommunityIcons name="check" size={18} color={p.accentText} /> : null}
                  </Pressable>
                  <Pressable
                    testID={`experimental-manage-host-${h.id}`}
                    accessibilityRole="button"
                    accessibilityLabel={`管理 ${h.name}`}
                    hitSlop={4}
                    onPress={() => {
                      onDismiss();
                      onManageHost(h);
                    }}
                    style={({ pressed }) => [
                      styles.scopeManageBtn,
                      { borderLeftColor: p.divider, backgroundColor: pressed ? p.surface3 : "transparent" },
                    ]}
                  >
                    <MaterialCommunityIcons name="dots-horizontal" size={18} color={p.muted} />
                  </Pressable>
                </View>
              );
            })}
          </View>
        </View>

        {onOpenProjectPicker && projectCount > 0 ? (
          <View style={{ gap: 6 }}>
            <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: p.muted, paddingHorizontal: 2 }}>按项目定位</Text>
            <View style={[styles.sheetCard, { backgroundColor: p.surface2, borderColor: p.divider }]}>
              <Pressable
                testID="experimental-scope-project-picker"
                accessibilityRole="button"
                accessibilityLabel={activeProject ? `当前项目 ${activeProject}，点按切换项目` : `按项目定位，共 ${projectCount} 个项目`}
                onPress={() => {
                  onDismiss();
                  onOpenProjectPicker();
                }}
                style={({ pressed }) => [styles.scopeRowMain, { backgroundColor: pressed ? p.surface3 : "transparent" }]}
              >
                <MaterialCommunityIcons name="folder-outline" size={18} color={activeProject ? p.accentText : p.muted} />
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Text
                    numberOfLines={1}
                    style={{
                      fontFamily: activeProject ? fonts.bodyBold : fonts.bodySemi,
                      fontSize: 14.5,
                      color: activeProject ? p.accentText : p.ink,
                    }}
                  >
                    {activeProject ?? `全部项目 (${projectCount})`}
                  </Text>
                  <Text style={{ fontSize: 12, color: p.muted }}>
                    {activeProject ? "点击切换或清除项目筛选" : "快速搜索并只看指定项目会话"}
                  </Text>
                </View>
                <MaterialCommunityIcons name="chevron-right" size={18} color={p.faint} />
              </Pressable>
            </View>
          </View>
        ) : null}

        <View style={{ gap: 6 }}>
          <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: p.muted, paddingHorizontal: 2 }}>列表分组</Text>
          <View style={{ flexDirection: "row", gap: 8 }}>
            <Pressable
              testID="experimental-group-status"
              accessibilityRole="button"
              accessibilityState={{ selected: grouping !== "space" }}
              onPress={() => {
                onSelectGrouping("status");
                onDismiss();
              }}
              style={({ pressed }) => [
                styles.groupChip,
                {
                  backgroundColor: grouping !== "space" ? p.accentContainer : pressed ? p.surface3 : p.surface2,
                  borderColor: grouping !== "space" ? p.primary : p.divider,
                },
              ]}
            >
              <MaterialCommunityIcons
                name="format-list-bulleted"
                size={16}
                color={grouping !== "space" ? p.accentText : p.ink}
              />
              <Text style={{ fontFamily: fonts.bodySemi, fontSize: 13.5, color: grouping !== "space" ? p.accentText : p.ink }}>
                按状态
              </Text>
            </Pressable>
            <Pressable
              testID="experimental-group-space"
              accessibilityRole="button"
              accessibilityState={{ selected: grouping === "space" }}
              onPress={() => {
                onSelectGrouping("space");
                onDismiss();
              }}
              style={({ pressed }) => [
                styles.groupChip,
                {
                  backgroundColor: grouping === "space" ? p.accentContainer : pressed ? p.surface3 : p.surface2,
                  borderColor: grouping === "space" ? p.primary : p.divider,
                },
              ]}
            >
              <MaterialCommunityIcons
                name="folder-outline"
                size={16}
                color={grouping === "space" ? p.accentText : p.ink}
              />
              <Text style={{ fontFamily: fonts.bodySemi, fontSize: 13.5, color: grouping === "space" ? p.accentText : p.ink }}>
                按空间
              </Text>
            </Pressable>
          </View>
        </View>
      </View>
    </PocketSheet>
  );
}

export function ExperimentalSessionPreviewSheet({
  agent,
  online,
  hostName,
  onDismiss,
  onOpenChat,
  onOpenTerminal,
  onCopyPath,
}: {
  agent: Agent | null;
  online: boolean;
  hostName?: string;
  onDismiss: () => void;
  onOpenChat: (agent: Agent) => void;
  onOpenTerminal: (agent: Agent) => void;
  onCopyPath: (agent: Agent) => void;
}) {
  const p = usePalette();
  return (
    <PocketSheet
      visible={Boolean(agent)}
      onDismiss={onDismiss}
      title={agent ? agentTitle(agent) : ""}
      sub={
        agent
          ? [agentSpace(agent), hostName, online ? agentStatusLabel(agent) : "离线", agent.model]
              .filter(Boolean)
              .join(" · ")
          : undefined
      }
    >
      {agent ? (
        <View style={{ gap: space.sm }}>
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 12,
              padding: space.md,
              borderRadius: radius.md,
              backgroundColor: p.surface2,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: p.divider,
            }}
          >
            <HarnessAvatar harness={agent.harness} isShell={agent.isShell} dim={!online} size={32} />
            <Text numberOfLines={4} style={{ flex: 1, minWidth: 0, fontSize: 13.5, lineHeight: 20, color: p.ink }}>
              {sessionPreview(agent.preview, { completed: isAgentCompleted(agent, online), errored: Boolean(agent.errored) }) ||
                (online ? agentStatusLabel(agent) : "离线")}
            </Text>
          </View>
          <View style={{ gap: 2 }}>
            {canUseMobileChatUi(agent) ? (
              <>
                <Row
                  icon="message-text-outline"
                  title="打开对话"
                  sub="进入当前会话阅读最新回复"
                  onPress={() => {
                    onDismiss();
                    onOpenChat(agent);
                  }}
                />
                <RowDivider />
              </>
            ) : null}
            <Row
              icon="console"
              title="查看终端"
              sub="直连实时终端输出与按键控制"
              onPress={() => {
                onDismiss();
                onOpenTerminal(agent);
              }}
            />
            <RowDivider />
            <Row
              icon="content-copy"
              title="复制工作目录"
              sub={agent.cwd ? shortPath(agent.cwd) : "未记录工作目录"}
              dim={!agent.cwd}
              onPress={
                agent.cwd
                  ? () => {
                      onDismiss();
                      onCopyPath(agent);
                    }
                  : undefined
              }
            />
          </View>
        </View>
      ) : null}
    </PocketSheet>
  );
}

export function ExperimentalHostManageSheet({
  host,
  onDismiss,
  onOpenMetrics,
  onOpenRemote,
  onOpenTools,
  onOpenScan,
}: {
  host: Device | null;
  onDismiss: () => void;
  onOpenMetrics: (host: Device) => void;
  onOpenRemote: (host: Device) => void;
  onOpenTools: (host: Device) => void;
  onOpenScan: () => void;
}) {
  return (
    <PocketSheet
      visible={Boolean(host)}
      onDismiss={onDismiss}
      title={host?.name ?? "电脑管理"}
      sub={host ? `${host.online ? "在线" : "离线"} · ${host.platform ?? "主机"}` : undefined}
    >
      {host ? (
        <View style={{ gap: 2 }}>
          <Row
            icon="chip"
            title="实时硬件状态"
            sub="查看 CPU、内存、磁盘、温度与显卡负载"
            dim={!host.online}
            onPress={
              host.online
                ? () => {
                    onDismiss();
                    onOpenMetrics(host);
                  }
                : undefined
            }
          />
          <RowDivider />
          <Row
            icon="monitor"
            title="远程桌面"
            sub="直连主机画面，无需单独开启 Agent"
            dim={!host.online}
            onPress={
              host.online
                ? () => {
                    onDismiss();
                    onOpenRemote(host);
                  }
                : undefined
            }
          />
          <RowDivider />
          <Row
            icon="update"
            title="电脑端组件更新"
            sub="检查并更新 hc、Herdr、uniflo 与守护进程"
            onPress={() => {
              onDismiss();
              onOpenTools(host);
            }}
          />
          <RowDivider />
          <HostRestoreSection host={host} />
          <RowDivider />
          <Row
            icon="qrcode-scan"
            title="重新配对 / 扫一扫"
            sub="扫码加入或管理已配对设备"
            onPress={() => {
              onDismiss();
              onOpenScan();
            }}
          />
        </View>
      ) : null}
    </PocketSheet>
  );
}

const styles = StyleSheet.create({
  sheetCard: { borderRadius: radius.md, borderWidth: StyleSheet.hairlineWidth, overflow: "hidden" },
  scopeHostWrap: { flexDirection: "row", alignItems: "stretch" },
  scopeRowMain: { flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 14, paddingVertical: 12, minHeight: 52 },
  scopeManageBtn: { width: 48, minHeight: 52, alignItems: "center", justifyContent: "center", borderLeftWidth: StyleSheet.hairlineWidth },
  groupChip: { flex: 1, minHeight: 44, borderRadius: radius.md, borderWidth: 1, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6 },
});
