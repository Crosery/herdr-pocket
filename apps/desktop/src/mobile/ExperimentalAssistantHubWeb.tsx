/**
 * Experimental Calm Single-Column Assistant & Multi-Bot Hub for H5 / HarmonyOS (`mobileUiV3`).
 * Mirrors Native `ExperimentalAssistantHub.tsx`:
 * - 3-part symmetrical header (Left `团队与对话` | Center Orb + Name + 1-line prioritized live status | Right `需要你` Bell)
 * - Compact `工作空间` live pill opening tabbed Workspace modal (`活跃会话 · 浏览器 · 桌面 · 文件`)
 * - Supports Multi-Bot Rooms strictly aligned with `{ roomId, name, memberBotIds, leadBotId, replyMode }` (`"lead" | "all" | "mentions"`).
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { ArrowLeft, ArrowUp, Bell, ChevronDown, ChevronRight, Folder, Monitor, Plus, Square, Users } from "lucide-react";
import { PROJECT_BOT_API_PREFIX, type Agent, type Device } from "@herdr-pocket/protocol";
import { XiaoyangOrb } from "../components/MascotAndVendor";
import { PocketButton, PocketIconButton, PocketInput, PocketModal, fs, useToast } from "../components/PocketUI";
import { assistantStore, decideAssistantAction } from "../lib/assistant";
import { isMockServer } from "../lib/mock";
import { openPortalSurface } from "../lib/portalClient";
import { loadProjectBotOverview, openProjectBotDrawer, projectBotStore } from "../lib/projectBotClient";
import { getActiveToken, restRequest } from "../lib/relay";
import { agentSpace, agentTitle, allAgents, liveStore, relTime, settingsStore } from "../lib/store";
import { hasWorkingSubagents } from "../shell/agentInfo";
import { AssistantView } from "../views/AssistantView";

export type WebBotRoomReplyMode = "lead" | "all" | "mentions";

export interface WebBotRoomRecord {
  roomId: string;
  name: string;
  memberBotIds: string[];
  leadBotId: string;
  replyMode: WebBotRoomReplyMode;
  unreadCount?: number;
}

interface WebBotRoomMessage {
  id: string;
  role: "user" | "bot" | "system";
  botName?: string;
  text: string;
  ts: number;
}

const ASSISTANT_API_BASE = PROJECT_BOT_API_PREFIX.replace(/\/project-bots$/, "");
const BOT_ROOMS_ENDPOINT = `${ASSISTANT_API_BASE}/bot-rooms`;

const REPLY_MODES: ReadonlyArray<{ value: WebBotRoomReplyMode; label: string }> = [
  { value: "lead", label: "主理人回复" },
  { value: "mentions", label: "点名回复" },
  { value: "all", label: "全员回复" },
];

export function resolveWebAssistantStatusLine(input: {
  pendingActionSummary?: string | null;
  blockedTitle?: string | null;
  busy: boolean;
  busyLabel?: string | null;
  workingCount: number;
  online: boolean;
}): string {
  if (!input.online) return "等待重连…";
  if (input.pendingActionSummary) return `等待确认 · ${input.pendingActionSummary}`;
  if (input.blockedTitle) return `需要输入 · ${input.blockedTitle}`;
  if (input.busy) return `正在执行 · ${input.busyLabel && input.busyLabel !== "在想" ? input.busyLabel : "处理中"}`;
  if (input.workingCount > 0) return `${input.workingCount} 个会话运行中`;
  return "随时待命";
}

function normalizeWebRoom(raw: unknown): WebBotRoomRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const roomId = typeof r.roomId === "string" ? r.roomId.trim() : "";
  if (!roomId) return null;
  const memberBotIds = Array.isArray(r.memberBotIds) ? r.memberBotIds.filter((x): x is string => typeof x === "string" && x.trim().length > 0) : [];
  const replyMode: WebBotRoomReplyMode = r.replyMode === "all" || r.replyMode === "mentions" ? r.replyMode : "lead";
  return {
    roomId,
    name: typeof r.name === "string" && r.name.trim() ? r.name.trim() : "协作房间",
    memberBotIds,
    leadBotId: typeof r.leadBotId === "string" && r.leadBotId.trim() ? r.leadBotId.trim() : memberBotIds[0] ?? "",
    replyMode,
    ...(typeof r.unreadCount === "number" ? { unreadCount: r.unreadCount } : {}),
  };
}

export function ExperimentalAssistantHubWeb({
  onOpenAgent,
  onOpenWorkbench,
}: {
  onOpenAgent: (agentKey: string, tab?: "chat" | "term") => void;
  onOpenWorkbench?: (agentKey: string) => void;
}) {
  const toast = useToast();
  const server = settingsStore.use((s) => s.server);
  const link = liveStore.use((s) => s.link);
  const devices = liveStore.use((s) => s.devices);
  const agentsMap = liveStore.use((s) => s.agents);
  const items = assistantStore.use((s) => s.items);
  const busy = assistantStore.use((s) => s.busy);
  const busyLabel = assistantStore.use((s) => s.busyLabel);
  const customName = assistantStore.use((s) => s.settings.customName);
  const projectOverview = projectBotStore.use((s) => s.overview);

  const [rooms, setRooms] = useState<WebBotRoomRecord[]>([]);
  const [activeRoomId, setActiveRoomId] = useState<string | null>(null);
  const [messagesByRoom, setMessagesByRoom] = useState<Record<string, WebBotRoomMessage[]>>({});
  const [sendingRoomId, setSendingRoomId] = useState<string | null>(null);
  const [roomDraft, setRoomDraft] = useState("");
  const [teamOpen, setTeamOpen] = useState(false);
  const [needsOpen, setNeedsOpen] = useState(false);
  const [workspaceOpen, setWorkspaceOpen] = useState(false);
  const [workspaceTab, setWorkspaceTab] = useState<"sessions" | "browser" | "desktop" | "files">("sessions");
  const [createRoomMode, setCreateRoomMode] = useState(false);
  const [newRoomName, setNewRoomName] = useState("");
  const [newRoomMode, setNewRoomMode] = useState<WebBotRoomReplyMode>("lead");

  const assistantName = customName?.trim() || "小羊";
  const online = link === "online" || Boolean(server && isMockServer(server));

  const fetchRooms = useCallback(async () => {
    if (!server || isMockServer(server)) return;
    try {
      const res = await restRequest<{ rooms?: unknown[] }>(server, BOT_ROOMS_ENDPOINT, {
        method: "GET",
        token: getActiveToken() ?? undefined,
      });
      if (Array.isArray(res?.rooms)) {
        setRooms(res.rooms.map(normalizeWebRoom).filter((x): x is WebBotRoomRecord => x !== null));
      }
    } catch {
      // graceful offline/404 fallback
    }
  }, [server]);

  useEffect(() => {
    void loadProjectBotOverview();
    void fetchRooms();
  }, [fetchRooms]);

  const allLive = useMemo(() => allAgents(agentsMap).filter((a) => !a.isShell), [agentsMap]);
  const onlineHosts = useMemo<Device[]>(() => Object.values(devices).filter((d) => d.kind === "host" && d.online), [devices]);
  const blockedAgents = useMemo(() => allLive.filter((a) => devices[a.deviceId]?.online && a.status === "blocked"), [allLive, devices]);
  const workingAgents = useMemo(() => allLive.filter((a) => devices[a.deviceId]?.online && (a.status === "working" || hasWorkingSubagents(a))), [allLive, devices]);
  const pendingActions = useMemo(() => items.filter((it) => it.action?.state === "pending"), [items]);
  const botNeedsCount = projectOverview?.totals.needs_you ?? 0;
  const totalNeedsYou = blockedAgents.length + pendingActions.length + botNeedsCount;

  const statusLine = useMemo(
    () =>
      resolveWebAssistantStatusLine({
        pendingActionSummary: pendingActions[0]?.action?.summary ?? null,
        blockedTitle: blockedAgents[0] ? agentTitle(blockedAgents[0]) : null,
        busy,
        busyLabel,
        workingCount: workingAgents.length,
        online,
      }),
    [blockedAgents, busy, busyLabel, online, pendingActions, workingAgents.length],
  );

  const activeRoom = activeRoomId ? rooms.find((r) => r.roomId === activeRoomId) ?? null : null;
  const activeMessages = activeRoom ? (messagesByRoom[activeRoom.roomId] ?? []) : [];

  const handleCreateRoom = async () => {
    const memberBotIds = (projectOverview?.projects.map((p) => p.bot.projectId) ?? []).slice(0, 3);
    const payload = {
      name: newRoomName.trim() || "多助理协作室",
      memberBotIds,
      leadBotId: memberBotIds[0] ?? "",
      replyMode: newRoomMode,
    };
    if (!server || isMockServer(server)) {
      const localRoom: WebBotRoomRecord = { roomId: `room-${Date.now()}`, ...payload };
      setRooms((prev) => [localRoom, ...prev]);
      setActiveRoomId(localRoom.roomId);
      setNewRoomName("");
      setCreateRoomMode(false);
      setTeamOpen(false);
      return;
    }
    try {
      const res = await restRequest<{ room?: unknown }>(server, BOT_ROOMS_ENDPOINT, {
        method: "POST",
        token: getActiveToken() ?? undefined,
        body: JSON.stringify(payload),
      });
      const created = normalizeWebRoom(res?.room);
      if (created) {
        setRooms((prev) => [created, ...prev.filter((r) => r.roomId !== created.roomId)]);
        setActiveRoomId(created.roomId);
      }
      setNewRoomName("");
      setCreateRoomMode(false);
      setTeamOpen(false);
    } catch (err) {
      toast((err as Error).message || "创建房间失败", true);
    }
  };

  const handleSendRoom = async () => {
    if (!activeRoom || !roomDraft.trim()) return;
    const text = roomDraft.trim();
    setRoomDraft("");
    const localMsg: WebBotRoomMessage = { id: `u-${Date.now()}`, role: "user", text, ts: Date.now() };
    setMessagesByRoom((prev) => ({ ...prev, [activeRoom.roomId]: [...(prev[activeRoom.roomId] ?? []), localMsg] }));
    if (!server || isMockServer(server)) return;
    setSendingRoomId(activeRoom.roomId);
    try {
      const res = await restRequest<{ message?: { id?: string; text?: string; botName?: string; ts?: number }; messages?: Array<{ id?: string; text?: string; botName?: string; ts?: number }> }>(
        server,
        `${BOT_ROOMS_ENDPOINT}/${encodeURIComponent(activeRoom.roomId)}/messages`,
        { method: "POST", token: getActiveToken() ?? undefined, body: JSON.stringify({ text }) },
      );
      const rawArr = Array.isArray(res?.messages) ? res.messages : res?.message ? [res.message] : [];
      const replies: WebBotRoomMessage[] = rawArr.map((m, idx) => ({
        id: m.id || `b-${Date.now()}-${idx}`,
        role: "bot",
        botName: m.botName,
        text: m.text || "",
        ts: m.ts || Date.now(),
      }));
      if (replies.length > 0) {
        setMessagesByRoom((prev) => ({ ...prev, [activeRoom.roomId]: [...(prev[activeRoom.roomId] ?? []), ...replies] }));
      }
    } catch (err) {
      toast((err as Error).message || "发送房间消息失败", true);
    } finally {
      setSendingRoomId(null);
    }
  };

  const handleStopRoom = async (roomId: string) => {
    if (!server || isMockServer(server)) return;
    await restRequest(server, `${BOT_ROOMS_ENDPOINT}/${encodeURIComponent(roomId)}/stop`, {
      method: "POST",
      token: getActiveToken() ?? undefined,
      body: JSON.stringify({}),
    }).catch(() => {});
    setSendingRoomId(null);
  };

  return (
    <div className="mp-exp-asst-root" data-testid="experimental-assistant-hub-web">
      <div className="mp-exp-asst-header">
        <div className="mp-exp-asst-row">
          <PocketIconButton tooltip="团队与对话" active={Boolean(activeRoom)} onClick={() => setTeamOpen(true)}>
            <Users size={18} />
          </PocketIconButton>
          <button type="button" className="mp-exp-asst-center" onClick={() => setTeamOpen(true)}>
            <XiaoyangOrb mood={busy ? "working" : totalNeedsYou > 0 ? "waiting" : "hello"} size={34} />
            <span className="mp-exp-asst-meta">
              <span className="truncate" style={{ fontWeight: 800, fontSize: fs(15), color: "var(--ink)" }}>
                {activeRoom ? activeRoom.name : assistantName}
              </span>
              <span className="truncate" style={{ fontSize: 11.5, color: totalNeedsYou > 0 ? "var(--accent-text)" : "var(--muted)" }}>
                {activeRoom ? `${activeRoom.memberBotIds.length} 位助理 · ${REPLY_MODES.find((m) => m.value === activeRoom.replyMode)?.label}` : statusLine}
              </span>
            </span>
          </button>
          <button
            type="button"
            className="mp-exp-bell-btn"
            aria-label={`需要你，${totalNeedsYou} 项`}
            data-testid="experimental-web-needs-bell"
            onClick={() => setNeedsOpen(true)}
          >
            <Bell size={18} />
            {totalNeedsYou > 0 ? <span className="mp-exp-bell-dot" /> : null}
          </button>
        </div>

        <button
          type="button"
          className="mp-exp-ws-pill"
          data-testid="experimental-web-workspace-pill"
          onClick={() => setWorkspaceOpen(true)}
        >
          <span className={`mp-exp-online-dot${onlineHosts.length > 0 ? " is-online" : ""}`} />
          <span>工作空间 · {onlineHosts.length} 台电脑在线 · {workingAgents.length} 个运行中</span>
          <ChevronDown size={13} />
        </button>
      </div>

      {activeRoom ? (
        <div className="mp-exp-room-stage">
          <div className="between mp-exp-room-bar">
            <PocketButton size="sm" variant="ghost" onClick={() => setActiveRoomId(null)}>
              <ArrowLeft size={14} />
              返回 {assistantName} 主对话
            </PocketButton>
          </div>
          <div className="mp-scroll" style={{ paddingTop: 10 }}>
            <div className="stack" style={{ gap: 10 }}>
              {activeMessages.length === 0 ? (
                <div className="faint" style={{ textAlign: "center", padding: "24px 0", fontSize: 13 }}>
                  在「{activeRoom.name}」发送消息，团队助理会按设定模式协作回复。
                </div>
              ) : activeMessages.map((m) => (
                <div key={m.id} className={`mp-exp-room-bubble${m.role === "user" ? " is-user" : ""}`}>
                  {m.botName ? <div style={{ fontWeight: 700, fontSize: 11.5, color: "var(--accent-text)" }}>{m.botName}</div> : null}
                  <div style={{ fontSize: 14, lineHeight: 1.5 }}>{m.text}</div>
                </div>
              ))}
            </div>
          </div>
          <div className="mp-exp-room-composer">
            <PocketInput
              value={roomDraft}
              onChange={(e) => setRoomDraft(e.target.value)}
              placeholder={`在「${activeRoom.name}」发消息…`}
              onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void handleSendRoom(); } }}
            />
            {sendingRoomId === activeRoom.roomId ? (
              <PocketIconButton tooltip="停止" onClick={() => void handleStopRoom(activeRoom.roomId)}>
                <Square size={15} />
              </PocketIconButton>
            ) : (
              <PocketIconButton tooltip="发送" disabled={!roomDraft.trim()} onClick={() => void handleSendRoom()}>
                <ArrowUp size={16} />
              </PocketIconButton>
            )}
          </div>
        </div>
      ) : (
        <div className="mp-exp-asst-body">
          <AssistantView onOpenAgent={(k) => onOpenAgent(k, "chat")} />
        </div>
      )}

      {/* Team & Multi-Bot Rooms Modal */}
      <PocketModal open={teamOpen} onOpenChange={(o) => { setTeamOpen(o); if (!o) setCreateRoomMode(false); }} title="团队与对话" subtitle="切换主助理、专职助理或多助理房间" width={400}>
        <div className="stack" style={{ gap: 8 }}>
          <button type="button" className={`mp-exp-modal-item${!activeRoom ? " active" : ""}`} onClick={() => { setActiveRoomId(null); setTeamOpen(false); }}>
            <span className="grow"><strong>{assistantName}（主助理）</strong><span className="faint" style={{ display: "block", fontSize: 12 }}>全局调度、日常对话与提醒</span></span>
          </button>
          {(projectOverview?.projects ?? []).map((entry) => (
            <button key={entry.bot.projectId} type="button" className="mp-exp-modal-item" onClick={() => { setTeamOpen(false); openProjectBotDrawer(entry.bot.projectId); }}>
              <span className="grow"><strong>{entry.bot.name}</strong><span className="faint" style={{ display: "block", fontSize: 12 }}>专职助理 · {entry.counts.needs_you ?? 0} 项待处理</span></span>
              <ChevronRight size={15} className="faint" />
            </button>
          ))}
          {rooms.map((room) => (
            <button key={room.roomId} type="button" className={`mp-exp-modal-item${activeRoom?.roomId === room.roomId ? " active" : ""}`} onClick={() => { setActiveRoomId(room.roomId); setTeamOpen(false); }}>
              <span className="grow"><strong>{room.name}</strong><span className="faint" style={{ display: "block", fontSize: 12 }}>多助理房间 · {room.memberBotIds.length} 人 · {REPLY_MODES.find((m) => m.value === room.replyMode)?.label}</span></span>
              <ChevronRight size={15} className="faint" />
            </button>
          ))}
          {createRoomMode ? (
            <div className="stack" style={{ gap: 8, paddingTop: 6, borderTop: "1px solid var(--divider)" }}>
              <PocketInput value={newRoomName} onChange={(e) => setNewRoomName(e.target.value)} placeholder="输入房间名称，例如：发版评审室" />
              <div className="mp-seg" role="tablist" aria-label="房间回复模式">
                {REPLY_MODES.map((m) => (
                  <button key={m.value} type="button" role="tab" aria-selected={newRoomMode === m.value} className={`mp-seg-btn${newRoomMode === m.value ? " active" : ""}`} onClick={() => setNewRoomMode(m.value)}>
                    {m.label}
                  </button>
                ))}
              </div>
              <div className="row" style={{ justifyContent: "flex-end", gap: 8 }}>
                <PocketButton size="sm" variant="ghost" onClick={() => setCreateRoomMode(false)}>取消</PocketButton>
                <PocketButton size="sm" variant="primary" onClick={() => void handleCreateRoom()}>创建房间</PocketButton>
              </div>
            </div>
          ) : (
            <PocketButton variant="soft" onClick={() => setCreateRoomMode(true)}>
              <Plus size={15} />
              新建多助理协作房间
            </PocketButton>
          )}
        </div>
      </PocketModal>

      {/* Unified 需要你 Modal */}
      <PocketModal open={needsOpen} onOpenChange={setNeedsOpen} title={`需要你 (${totalNeedsYou})`} subtitle="阻塞会话、操作确认与助理拍板" width={400}>
        <div className="stack" style={{ gap: 8 }}>
          {totalNeedsYou === 0 ? (
            <div className="faint" style={{ textAlign: "center", padding: "18px 0", fontSize: 13 }}>当前没有阻塞项，运行平稳。</div>
          ) : null}
          {blockedAgents.map((a) => (
            <button key={a.key} type="button" className="mp-exp-modal-item" onClick={() => { setNeedsOpen(false); onOpenAgent(a.key, "chat"); }}>
              <span className="grow">
                <strong>{agentTitle(a)}</strong>
                <span className="faint" style={{ display: "block", fontSize: 12 }}>{[devices[a.deviceId]?.name, agentSpace(a), relTime(a.statusSince ?? a.updatedAt)].filter(Boolean).join(" · ")}</span>
              </span>
              <ChevronRight size={15} className="faint" />
            </button>
          ))}
          {pendingActions.map((it) => (
            <div key={it.id} className="mp-exp-modal-item" style={{ flexDirection: "column", alignItems: "stretch", gap: 6 }}>
              <strong>{it.action?.summary || "助理操作待确认"}</strong>
              <div className="row" style={{ justifyContent: "flex-end", gap: 8 }}>
                <PocketButton size="sm" variant="ghost" onClick={() => { if (it.action?.id) void decideAssistantAction(it.action.id, "cancel"); }}>取消</PocketButton>
                <PocketButton size="sm" variant="primary" onClick={() => { if (it.action?.id) void decideAssistantAction(it.action.id, "confirm"); }}>允许</PocketButton>
              </div>
            </div>
          ))}
        </div>
      </PocketModal>

      {/* Live Workspace Modal */}
      <PocketModal open={workspaceOpen} onOpenChange={setWorkspaceOpen} title="实时工作空间" subtitle={`${onlineHosts.length} 台电脑在线 · ${workingAgents.length} 个会话运行中`} width={420}>
        <div className="stack" style={{ gap: 10 }}>
          <div className="mp-seg" role="tablist" aria-label="工作空间视图">
            {(
              [
                { id: "sessions", label: "活跃会话" },
                { id: "browser", label: "浏览器" },
                { id: "desktop", label: "桌面" },
                { id: "files", label: "文件" },
              ] as const
            ).map((t) => (
              <button key={t.id} type="button" role="tab" aria-selected={workspaceTab === t.id} className={`mp-seg-btn${workspaceTab === t.id ? " active" : ""}`} onClick={() => setWorkspaceTab(t.id)}>
                {t.label}
              </button>
            ))}
          </div>
          {workspaceTab === "sessions" ? (
            [...blockedAgents, ...workingAgents].length > 0 ? [...blockedAgents, ...workingAgents].map((a) => (
              <button key={a.key} type="button" className="mp-exp-modal-item" onClick={() => { setWorkspaceOpen(false); onOpenAgent(a.key, "chat"); }}>
                <span className="grow"><strong>{agentTitle(a)}</strong><span className="faint" style={{ display: "block", fontSize: 12 }}>{[devices[a.deviceId]?.name, agentSpace(a)].filter(Boolean).join(" · ")}</span></span>
                <ChevronRight size={15} className="faint" />
              </button>
            )) : <div className="faint" style={{ textAlign: "center", padding: 14, fontSize: 13 }}>当前没有活跃会话</div>
          ) : workspaceTab === "files" ? (
            allLive.slice(0, 6).map((a) => (
              <button key={a.key} type="button" className="mp-exp-modal-item" onClick={() => { setWorkspaceOpen(false); if (onOpenWorkbench) onOpenWorkbench(a.key); else onOpenAgent(a.key, "chat"); }}>
                <Folder size={15} />
                <span className="grow truncate">{agentTitle(a)}</span>
                <ChevronRight size={15} className="faint" />
              </button>
            ))
          ) : (
            onlineHosts.map((h) => (
              <button key={h.id} type="button" className="mp-exp-modal-item" onClick={() => { setWorkspaceOpen(false); void openPortalSurface(h.id, { kind: workspaceTab === "browser" ? "browser" : "window", title: h.name }).catch((e) => toast((e as Error).message || "打开远程视图失败", true)); }}>
                <Monitor size={15} />
                <span className="grow"><strong>{h.name}</strong><span className="faint" style={{ display: "block", fontSize: 12 }}>{workspaceTab === "browser" ? "查看该主机浏览器与窗口" : "打开该主机远程桌面"}</span></span>
                <ChevronRight size={15} className="faint" />
              </button>
            ))
          )}
        </div>
      </PocketModal>
    </div>
  );
}
