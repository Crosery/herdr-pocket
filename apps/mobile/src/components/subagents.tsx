import { prioritizeWorkers } from "@herdr-pocket/protocol";
import { useCallback, useEffect, useState } from "react";
import { FlatList, Modal, Pressable, ScrollView, View } from "react-native";
import { Text } from "react-native-paper";
import { router } from "expo-router";
import * as Clipboard from "expo-clipboard";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { useQuery } from "@tanstack/react-query";
import type { Agent, AgentListeningPort, AgentProcessDetail, PortalItem, SubSession } from "@herdr-pocket/protocol";
import { call } from "../lib/relay";
import { agentTitle, relTime } from "../lib/format";
import { openSub, SUB_STATUS, subLabel, type Crumb } from "../lib/subnav";
import { showAppToast } from "../lib/store";
import { usePalette } from "../theme/theme";
import { fonts, radius, space, statusColors } from "../theme/tokens";
import { Card, EmptyState, HarnessAvatar } from "./ui";
import { PocketButton, PocketSpinner } from "./pocket";

interface MobileProcessInfo {
  pid: number;
  ppid: number;
  name: string;
  command: string;
  elapsedSec?: number;
  cpuPct?: number;
  rssKb?: number;
  state?: string;
  ports?: number[];
}

interface MobileTodoItem {
  id: string;
  content: string;
  status: "pending" | "in_progress" | "completed" | "cancelled";
  priority?: string;
  activeForm?: string;
}

interface MobileTodoList {
  items: MobileTodoItem[];
  source: string;
  harness: string;
  updatedAt: number;
  summary: { total: number; completed: number; inProgress: number; pending: number };
}

interface MobileRuntimeInfo {
  processes: MobileProcessInfo[];
  todoList?: MobileTodoList;
}

const MOBILE_RUNTIME_POLL_MS = 5_000;

function formatElapsedCompact(sec?: number): string | null {
  if (typeof sec !== "number" || !Number.isFinite(sec) || sec < 0) return null;
  if (sec < 60) return `${Math.round(sec)}s`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m`;
  return `${Math.floor(sec / 3600)}h${Math.floor((sec % 3600) / 60)}m`;
}

/**
 * Per-instance runtime list:
 * - At root agent level (`!sub`): shows Todo List, running processes, listening ports, and subagent sessions.
 * - Inside a nested subagent (`sub`): shows that subagent's own child subagents.
 */
export function SubagentList({
  agent,
  sub,
  trail,
  active,
  bottomInset,
  onOpenPortal,
  onPortalsChanged,
}: {
  agent: Agent;
  sub?: string;
  trail: Crumb[];
  active: boolean;
  bottomInset: number;
  onOpenPortal?: (item: PortalItem) => void;
  onPortalsChanged?: () => void;
}) {
  const p = usePalette();
  const [livePorts, setLivePorts] = useState<AgentListeningPort[] | null>(null);
  const [scanningPorts, setScanningPorts] = useState(false);
  const [busyPort, setBusyPort] = useState<number | null>(null);
  const [todosCollapsed, setTodosCollapsed] = useState(false);
  const [procsCollapsed, setProcsCollapsed] = useState(false);
  const [portsCollapsed, setPortsCollapsed] = useState(false);
  const [selectedProc, setSelectedProc] = useState<MobileProcessInfo | null>(null);
  const [procDetail, setProcDetail] = useState<AgentProcessDetail | null>(null);
  const [procDetailLoading, setProcDetailLoading] = useState(false);
  const [procDetailError, setProcDetailError] = useState<string | null>(null);

  const openProcessDetail = useCallback(
    async (proc: MobileProcessInfo) => {
      setSelectedProc(proc);
      setProcDetail(null);
      setProcDetailError(null);
      setProcDetailLoading(true);
      try {
        const res = await call(agent.deviceId, "agent.process.detail", { agent: agent.key, pid: proc.pid });
        setProcDetail(res);
      } catch (e) {
        setProcDetailError((e as Error)?.message || "读取进程执行详情失败");
      } finally {
        setProcDetailLoading(false);
      }
    },
    [agent.deviceId, agent.key],
  );

  useEffect(() => {
    setLivePorts(null);
  }, [agent.key, agent.listeningPorts]);

  const runtimeQuery = useQuery<MobileRuntimeInfo | null>({
    queryKey: ["agent.runtime", agent.key, agent.runtimeRevision ?? ""],
    queryFn: async () => {
      try {
        const res = await (call as (d: string, m: string, p: unknown) => Promise<MobileRuntimeInfo>)(
          agent.deviceId,
          "agent.runtime",
          { agent: agent.key },
        );
        return res ?? null;
      } catch {
        return null;
      }
    },
    enabled: active && !sub,
    refetchInterval: active && !sub ? MOBILE_RUNTIME_POLL_MS : false,
  });

  const snapRuntime = (agent as Agent & { runtime?: MobileRuntimeInfo }).runtime;
  const runtimeInfo = runtimeQuery.data ?? snapRuntime ?? null;
  const processes = sub ? [] : (runtimeInfo?.processes ?? []);
  const todoList = sub ? undefined : runtimeInfo?.todoList;
  const ports = sub ? [] : (livePorts ?? agent.listeningPorts ?? []);

  const rescanPorts = useCallback(async () => {
    setScanningPorts(true);
    try {
      const res = await call(agent.deviceId, "agent.ports", { agent: agent.key, action: "list" });
      setLivePorts(res.ports ?? []);
    } catch {
      showAppToast("暂时无法刷新端口状态", { tone: "error" });
    } finally {
      setScanningPorts(false);
    }
  }, [agent.deviceId, agent.key]);

  const previewPort = useCallback(
    async (item: AgentListeningPort) => {
      const url = item.url || `http://127.0.0.1:${item.port}`;
      setBusyPort(item.port);
      try {
        const res = await call(agent.deviceId, "portal.open", {
          agent: agent.key,
          kind: "browser",
          url,
          title: item.title || `:${item.port} (${item.processName})`,
        });
        onPortalsChanged?.();
        onOpenPortal?.(res.item);
      } catch {
        showAppToast("无法打开远程预览，请检查电脑端连接", { tone: "error" });
      } finally {
        setBusyPort(null);
      }
    },
    [agent.deviceId, agent.key, onOpenPortal, onPortalsChanged],
  );

  const stopPort = useCallback(
    async (item: AgentListeningPort) => {
      setBusyPort(item.port);
      try {
        const res = await call(agent.deviceId, "agent.ports", {
          agent: agent.key,
          action: "stop",
          pid: item.pid,
          port: item.port,
        });
        setLivePorts(res.ports ?? []);
        showAppToast(`已停止 :${item.port} 服务`);
      } catch {
        showAppToast(`停止 :${item.port} 失败`, { tone: "error" });
      } finally {
        setBusyPort(null);
      }
    },
    [agent.deviceId, agent.key],
  );

  const copyPort = useCallback(async (item: AgentListeningPort) => {
    const url = item.url || `http://127.0.0.1:${item.port}`;
    await Clipboard.setStringAsync(url);
    showAppToast(`已复制 ${url}`);
  }, []);

  const q = useQuery({
    queryKey: ["session.children", agent.key, sub ?? null],
    queryFn: () => call(agent.deviceId, "session.children", { agent: agent.key, sub }),
    enabled: active,
    refetchInterval: active ? 5000 : false,
  });

  const list = prioritizeWorkers(q.data?.sessions ?? []);
  const good = statusColors("working", p);

  const header = !sub ? (
    <View style={{ gap: space.md, marginBottom: space.md }}>
      {todoList && todoList.items.length > 0 ? (
        <View
          style={{
            borderRadius: radius.md,
            borderWidth: 1,
            borderColor: p.divider,
            backgroundColor: p.surface,
            overflow: "hidden",
          }}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: !todosCollapsed }}
            accessibilityLabel={`任务清单，已完成 ${todoList.summary.completed}/${todoList.summary.total}`}
            onPress={() => setTodosCollapsed((v) => !v)}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: 7,
              paddingHorizontal: space.md,
              paddingVertical: 10,
              backgroundColor: pressed ? p.surface2 : p.surface,
            })}
          >
            <MaterialCommunityIcons
              name="format-list-checks"
              size={15}
              color={todoList.summary.completed === todoList.summary.total ? p.mint : p.accentText}
            />
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13, color: p.ink }}>任务清单</Text>
            <View
              style={{
                marginLeft: "auto",
                paddingHorizontal: 7,
                paddingVertical: 1.5,
                borderRadius: radius.pill,
                backgroundColor: todoList.summary.completed === todoList.summary.total ? p.mintContainer : p.surface2,
                borderWidth: 1,
                borderColor: p.divider,
              }}
            >
              <Text
                style={{
                  fontFamily: fonts.monoBold,
                  fontSize: 11,
                  color: todoList.summary.completed === todoList.summary.total ? p.mint : p.muted,
                }}
              >
                {todoList.summary.completed}/{todoList.summary.total}
              </Text>
            </View>
            <MaterialCommunityIcons
              name={todosCollapsed ? "chevron-down" : "chevron-up"}
              size={16}
              color={p.muted}
            />
          </Pressable>
          <View style={{ height: 3, backgroundColor: p.surface3, overflow: "hidden" }}>
            <View
              style={{
                height: 3,
                width: `${todoList.summary.total > 0 ? Math.max(0, Math.min(100, Math.round((todoList.summary.completed / todoList.summary.total) * 100))) : 0}%`,
                backgroundColor: todoList.summary.completed === todoList.summary.total ? p.mint : p.accentText,
              }}
            />
          </View>
          {!todosCollapsed ? (
            <View style={{ paddingVertical: 4 }}>
              {todoList.items.map((item, idx) => {
                const isDone = item.status === "completed";
                const isActive = item.status === "in_progress";
                const isCancelled = item.status === "cancelled";
                return (
                  <View
                    key={`${item.id}-${idx}`}
                    style={{
                      flexDirection: "row",
                      alignItems: "flex-start",
                      gap: 9,
                      paddingHorizontal: space.md,
                      paddingVertical: 7,
                      backgroundColor: isActive ? p.accentContainer : "transparent",
                      borderLeftWidth: isActive ? 2.5 : 0,
                      borderLeftColor: isActive ? p.accentText : "transparent",
                    }}
                  >
                    {isDone ? (
                      <View
                        style={{
                          width: 16,
                          height: 16,
                          borderRadius: 8,
                          backgroundColor: p.mintContainer,
                          alignItems: "center",
                          justifyContent: "center",
                          marginTop: 1,
                          flexShrink: 0,
                        }}
                      >
                        <MaterialCommunityIcons name="check" size={11} color={p.mint} />
                      </View>
                    ) : isActive ? (
                      <View
                        style={{
                          width: 16,
                          height: 16,
                          borderRadius: 8,
                          borderWidth: 1.5,
                          borderColor: p.accentText,
                          alignItems: "center",
                          justifyContent: "center",
                          marginTop: 1,
                          flexShrink: 0,
                        }}
                      >
                        <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: p.accentText }} />
                      </View>
                    ) : isCancelled ? (
                      <View
                        style={{
                          width: 16,
                          height: 16,
                          borderRadius: 8,
                          backgroundColor: p.surface2,
                          alignItems: "center",
                          justifyContent: "center",
                          marginTop: 1,
                          flexShrink: 0,
                        }}
                      >
                        <MaterialCommunityIcons name="minus" size={11} color={p.faint} />
                      </View>
                    ) : (
                      <View
                        style={{
                          width: 16,
                          height: 16,
                          borderRadius: 8,
                          borderWidth: 1.5,
                          borderColor: p.faint,
                          marginTop: 1,
                          flexShrink: 0,
                        }}
                      />
                    )}
                    <Text
                      style={{
                        flex: 1,
                        minWidth: 0,
                        fontSize: 13,
                        lineHeight: 19,
                        color: isActive ? p.ink : isCancelled ? p.faint : p.muted,
                        fontFamily: isActive ? fonts.bodySemi : fonts.body,
                      }}
                    >
                      {isActive && item.activeForm ? item.activeForm : item.content}
                    </Text>
                  </View>
                );
              })}
            </View>
          ) : null}
        </View>
      ) : null}

      {processes.length > 0 ? (
        <View style={{ gap: space.xs }}>
          <Pressable
            accessibilityRole="button"
            onPress={() => setProcsCollapsed((v) => !v)}
            style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: 2 }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <MaterialCommunityIcons name="console" size={16} color={p.lavender} />
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13.5, color: p.ink }}>
                运行中的进程 · {processes.length}
              </Text>
            </View>
            <MaterialCommunityIcons
              name={procsCollapsed ? "chevron-down" : "chevron-up"}
              size={18}
              color={p.muted}
            />
          </Pressable>
          {!procsCollapsed ? (
            <Card style={{ paddingVertical: space.xs }}>
              {processes.map((proc, idx) => {
                const elapsed = formatElapsedCompact(proc.elapsedSec);
                const metaParts = [
                  `PID ${proc.pid}`,
                  elapsed,
                  typeof proc.cpuPct === "number" ? `${proc.cpuPct.toFixed(1)}% CPU` : null,
                  proc.ports && proc.ports.length > 0 ? proc.ports.map((pt) => `:${pt}`).join(" ") : null,
                ].filter(Boolean);
                return (
                  <View key={`${proc.pid}-${idx}`}>
                    {idx > 0 ? <View style={{ height: 1, backgroundColor: p.divider, marginHorizontal: space.md }} /> : null}
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`查看进程 ${proc.name} PID ${proc.pid} 详情`}
                      onPress={() => void openProcessDetail(proc)}
                      style={({ pressed }) => ({
                        flexDirection: "row",
                        alignItems: "center",
                        paddingHorizontal: space.md,
                        paddingVertical: 9,
                        gap: 8,
                        opacity: pressed ? 0.72 : 1,
                      })}
                    >
                      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                        <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 13, color: p.ink }}>
                          {proc.name}
                        </Text>
                        <Text numberOfLines={1} style={{ fontFamily: fonts.mono, fontSize: 11.5, color: p.faint }}>
                          {metaParts.join(" · ")}
                        </Text>
                      </View>
                      <MaterialCommunityIcons name="chevron-right" size={16} color={p.faint} />
                    </Pressable>
                  </View>
                );
              })}
            </Card>
          ) : null}
        </View>
      ) : null}

      <View style={{ gap: space.xs }}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: 2 }}>
          <Pressable
            accessibilityRole="button"
            onPress={() => setPortsCollapsed((v) => !v)}
            style={{ flexDirection: "row", alignItems: "center", gap: 6 }}
          >
            <MaterialCommunityIcons name="access-point" size={16} color={good.fg} />
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13.5, color: p.ink }}>
              运行中的端口 · {ports.length}
            </Text>
            <MaterialCommunityIcons name={portsCollapsed ? "chevron-down" : "chevron-up"} size={16} color={p.muted} />
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="刷新端口列表"
            disabled={scanningPorts}
            onPress={() => void rescanPorts()}
            hitSlop={8}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: 4,
              minHeight: 32,
              paddingHorizontal: 10,
              borderRadius: radius.pill,
              backgroundColor: pressed ? p.surface3 : p.surface,
              borderWidth: 1,
              borderColor: p.divider,
            })}
          >
            {scanningPorts ? (
              <PocketSpinner size={12} />
            ) : (
              <MaterialCommunityIcons name="refresh" size={14} color={p.muted} />
            )}
            <Text style={{ fontSize: 12, fontFamily: fonts.bodySemi, color: p.muted }}>刷新</Text>
          </Pressable>
        </View>

        {!portsCollapsed && ports.length > 0 ? (
          <Card style={{ paddingVertical: space.xs }}>
            {ports.map((item, idx) => {
              const url = item.url || `http://127.0.0.1:${item.port}`;
              const busy = busyPort === item.port;
              return (
                <View key={`${item.pid}-${item.port}`}>
                  {idx > 0 ? <View style={{ height: 1, backgroundColor: p.divider, marginHorizontal: space.md }} /> : null}
                  <View style={{ paddingHorizontal: space.md, paddingVertical: 11, gap: 8 }}>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                      <View
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          gap: 4,
                          backgroundColor: good.bg,
                          borderRadius: radius.pill,
                          paddingHorizontal: 8,
                          paddingVertical: 3,
                        }}
                      >
                        <MaterialCommunityIcons name="access-point" size={12} color={good.fg} />
                        <Text style={{ color: good.fg, fontFamily: fonts.monoBold, fontSize: 12 }}>:{item.port}</Text>
                      </View>
                      <View style={{ flex: 1, minWidth: 0 }}>
                        <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: p.ink }}>
                          {item.title || item.processName || `服务 :${item.port}`}
                        </Text>
                        <Text numberOfLines={1} style={{ fontFamily: fonts.mono, fontSize: 11.5, color: p.faint }}>
                          {item.processName} · PID {item.pid} · {url.replace(/^https?:\/\//, "")}
                        </Text>
                      </View>
                    </View>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                      {item.protocol === "http" && onOpenPortal ? (
                        <PocketButton
                          size="sm"
                          variant="soft"
                          icon="open-in-new"
                          loading={busy}
                          disabled={busy}
                          onPress={() => void previewPort(item)}
                        >
                          远程预览
                        </PocketButton>
                      ) : null}
                      <PocketButton
                        size="sm"
                        variant="ghost"
                        icon="content-copy"
                        disabled={busy}
                        onPress={() => void copyPort(item)}
                      >
                        复制地址
                      </PocketButton>
                      <View style={{ flex: 1 }} />
                      <PocketButton
                        size="sm"
                        variant="ghost"
                        danger
                        icon="stop-circle-outline"
                        disabled={busy}
                        onPress={() => void stopPort(item)}
                      >
                        停止
                      </PocketButton>
                    </View>
                  </View>
                </View>
              );
            })}
          </Card>
        ) : !portsCollapsed ? (
          <Card style={{ paddingHorizontal: space.md, paddingVertical: 12 }}>
            <Text style={{ fontSize: 12.5, color: p.faint }}>当前实例暂无监听端口服务，启动开发服务器后会自动出现。</Text>
          </Card>
        ) : null}
      </View>

      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 2 }}>
        <MaterialCommunityIcons name="robot-outline" size={16} color={p.accentText} />
        <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13.5, color: p.ink }}>
          子 Agent · {list.length}
        </Text>
      </View>
    </View>
  ) : null;

  if (q.isLoading && ports.length === 0) {
    return (
      <View style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
        <PocketSpinner size={28} />
      </View>
    );
  }
  if (q.isError && ports.length === 0) {
    return (
      <EmptyState
        mood="waiting"
        title="子 agent 列表没拿到"
        body={(q.error as Error).message}
        action={
          <PocketButton variant="text" onPress={() => q.refetch()}>
            再试一次
          </PocketButton>
        }
      />
    );
  }

  return (
    <>
      <FlatList
        data={list}
        keyExtractor={(s) => s.key}
        ListHeaderComponent={header ?? undefined}
        renderItem={({ item }) => <SubRow s={item} onPress={() => openSub(agent.key, trail, item)} />}
        ItemSeparatorComponent={() => <View style={{ height: space.sm }} />}
        ListEmptyComponent={
          ports.length > 0 ? (
            <Card style={{ paddingHorizontal: space.md, paddingVertical: 14 }}>
              <Text style={{ fontSize: 13, color: p.muted }}>
                {q.isLoading ? "正在读取子 Agent 列表…" : q.isError ? `子 Agent 列表暂未拿到：${(q.error as Error).message}` : "这个实例还没有派出子 Agent。"}
              </Text>
            </Card>
          ) : (
            <EmptyState mood="sleepy" title="还没有子 agent" body="它派出子 agent 干活时，会出现在这里。" />
          )
        }
        contentContainerStyle={{ padding: space.lg, paddingBottom: bottomInset + space.xxl }}
      />

      <Modal
        visible={selectedProc !== null}
        transparent
        animationType="fade"
        onRequestClose={() => setSelectedProc(null)}
      >
        <Pressable
          onPress={() => setSelectedProc(null)}
          style={{
            flex: 1,
            backgroundColor: p.scrim,
            justifyContent: "center",
            alignItems: "center",
            padding: space.lg,
          }}
        >
          <Pressable
            onPress={(e) => e.stopPropagation()}
            style={{
              width: "100%",
              maxWidth: 460,
              maxHeight: "78%",
              backgroundColor: p.surface,
              borderRadius: radius.card,
              borderWidth: 1,
              borderColor: p.divider,
              overflow: "hidden",
            }}
          >
            {selectedProc ? (
              <>
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                    paddingHorizontal: space.md,
                    paddingVertical: 12,
                    borderBottomWidth: 1,
                    borderBottomColor: p.divider,
                    gap: 8,
                  }}
                >
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 14.5, color: p.ink }}>
                      {procDetail?.name || selectedProc.name}
                    </Text>
                    <Text numberOfLines={1} style={{ fontFamily: fonts.mono, fontSize: 11.5, color: p.muted }}>
                      PID {procDetail?.pid ?? selectedProc.pid} · PPID {procDetail?.ppid ?? selectedProc.ppid}
                      {procDetail?.alive === false ? " · 已结束" : " · 运行中"}
                    </Text>
                  </View>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="刷新进程详情"
                    onPress={() => void openProcessDetail(selectedProc)}
                    hitSlop={8}
                    style={{ padding: 6 }}
                  >
                    <MaterialCommunityIcons name="refresh" size={18} color={p.muted} />
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="关闭进程详情弹窗"
                    onPress={() => setSelectedProc(null)}
                    hitSlop={8}
                    style={{ padding: 6 }}
                  >
                    <MaterialCommunityIcons name="close" size={19} color={p.ink} />
                  </Pressable>
                </View>

                <ScrollView contentContainerStyle={{ padding: space.md, gap: space.md }}>
                  <View style={{ gap: 4 }}>
                    <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
                      <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12, color: p.muted }}>完整命令</Text>
                      <Pressable
                        onPress={() => {
                          void Clipboard.setStringAsync(procDetail?.command || selectedProc.command || selectedProc.name);
                          showAppToast("已复制命令");
                        }}
                      >
                        <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: p.accentText }}>复制</Text>
                      </Pressable>
                    </View>
                    <View style={{ backgroundColor: p.surface2, borderRadius: radius.md, padding: 10 }}>
                      <Text selectable style={{ fontFamily: fonts.mono, fontSize: 11.5, color: p.ink }}>
                        {procDetail?.command || selectedProc.command || selectedProc.name}
                      </Text>
                    </View>
                  </View>

                  <View style={{ gap: 4 }}>
                    <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
                      <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12, color: p.muted }}>
                        {procDetail?.outputSource ? `进程执行结果 · ${procDetail.outputSource}` : "进程执行结果"}
                      </Text>
                      {procDetail?.output ? (
                        <Pressable
                          onPress={() => {
                            void Clipboard.setStringAsync(procDetail.output ?? "");
                            showAppToast("已复制输出");
                          }}
                        >
                          <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: p.accentText }}>复制输出</Text>
                        </Pressable>
                      ) : null}
                    </View>
                    <View style={{ backgroundColor: p.surface2, borderRadius: radius.md, padding: 10, minHeight: 72 }}>
                      {procDetailLoading && !procDetail?.output ? (
                        <View style={{ alignItems: "center", paddingVertical: 14 }}>
                          <PocketSpinner size={20} />
                        </View>
                      ) : procDetail?.output ? (
                        <Text selectable style={{ fontFamily: fonts.mono, fontSize: 11.5, color: p.ink }}>
                          {procDetail.output}
                        </Text>
                      ) : (
                        <Text style={{ fontSize: 12.5, color: p.muted }}>
                          {procDetailError || "当前进程直接输出到交互终端或管道，暂无独立的落盘日志输出。"}
                        </Text>
                      )}
                    </View>
                  </View>
                </ScrollView>
              </>
            ) : null}
          </Pressable>
        </Pressable>
      </Modal>
    </>
  );
}

function SubRow({ s, onPress }: { s: SubSession; onPress: () => void }) {
  const p = usePalette();
  const c = statusColors(s.status === "working" ? "working" : "idle", p);
  const label = subLabel(s);
  const preview = s.preview?.trim().split("\n")[0];
  const metaParts = [
    s.model,
    s.children ? `${s.children} 个子任务` : null,
    relTime(s.statusSince ?? s.updatedAt),
  ].filter(Boolean);

  return (
    <Card
      onPress={onPress}
      accessibilityLabel={`子 agent ${label}，${SUB_STATUS[s.status]}`}
      style={{ flexDirection: "row", alignItems: "center", gap: space.md, padding: space.md, paddingLeft: space.lg, minHeight: 72 }}
    >
      <HarnessAvatar harness={s.harness} isShell={false} size={38} />
      <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
          <MaterialCommunityIcons name="robot-outline" size={14} color={p.accentText} />
          <Text numberOfLines={1} style={{ flex: 1, fontFamily: fonts.bodyBold, fontSize: 15, color: p.ink }}>
            {label}
          </Text>
        </View>
        {preview && preview !== label ? (
          <Text numberOfLines={1} style={{ fontSize: 13, color: p.muted }}>
            {preview}
          </Text>
        ) : null}
        {metaParts.length > 0 ? (
          <Text numberOfLines={1} style={{ fontSize: 11.5, color: p.faint }}>
            {metaParts.join(" · ")}
          </Text>
        ) : null}
      </View>
      <View style={{ alignItems: "flex-end", gap: 6 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 4, backgroundColor: c.bg, borderRadius: radius.pill, paddingHorizontal: 8, paddingVertical: 2 }}>
          <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: c.fg }} />
          <Text style={{ color: c.fg, fontFamily: fonts.bodyBold, fontSize: 11.5 }}>{SUB_STATUS[s.status]}</Text>
        </View>
      </View>
    </Card>
  );
}

/** "主 agent > 子 > 孙" — earlier steps are tappable and pop back to that level. */
export function Breadcrumb({ agent, trail }: { agent: Agent; trail: Crumb[] }) {
  const p = usePalette();
  const steps = [{ k: agent.key, t: agentTitle(agent) }, ...trail];
  return (
    <View accessibilityRole="header" style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 2 }}>
      {steps.map((st, i) => {
        const last = i === steps.length - 1;
        const back = steps.length - 1 - i;
        return (
          <View key={st.k} style={{ flexDirection: "row", alignItems: "center", gap: 2, maxWidth: last ? "100%" : "45%" }}>
            {i > 0 ? <MaterialCommunityIcons name="chevron-right" size={14} color={p.faint} /> : null}
            <Pressable
              disabled={last}
              accessibilityRole={last ? "text" : "link"}
              accessibilityLabel={last ? `当前：${st.t}` : `回到 ${st.t}`}
              onPress={() => router.dismiss(back)}
              hitSlop={6}
              style={{ minHeight: 28, justifyContent: "center" }}
            >
              <Text numberOfLines={1} style={{ fontSize: 12.5, color: last ? p.ink : p.accentText, fontFamily: last ? fonts.bodyBold : fonts.bodySemi }}>
                {i === 0 ? `主 agent · ${st.t}` : st.t}
              </Text>
            </Pressable>
          </View>
        );
      })}
    </View>
  );
}
