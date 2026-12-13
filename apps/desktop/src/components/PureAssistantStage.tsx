import { memo, useEffect, useMemo, useState } from "react";
import {
  ArrowUpRight,
  Calendar,
  CheckCircle2,
  LayoutGrid,
  PanelRight,
  Plus,
  Sparkles,
} from "lucide-react";
import type { Agent } from "@herdr-pocket/protocol";
import { liveStore } from "../lib/store";
import {
  createTaskFromAssistant,
  ensureDemoTaskSeedIfEmpty,
  formatDateKey,
  taskBoardStore,
} from "../lib/taskBoardStore";
import {
  jumpFromAssistantToAgent,
  openTasksTab,
  setWorkbenchMode,
} from "../shell/shellStore";
import { listGroup } from "../shell/agentInfo";
import { AssistantView } from "../views/AssistantView";
import { VendorIcon } from "./MascotAndVendor";
import { PocketButton, PocketIconButton, useToast } from "./PocketUI";

/**
 * Pure Assistant Mode (`workbenchMode === "assistant"`):
 * A calm, distraction-free full-stage workspace where you talk exclusively with Xiaoyang,
 * while a collapsible live Pulse Rail surfaces cross-device Agent status and Today's Tasks
 * for effortless 1-click jumps into Work Mode (with a return breadcrumb back to Xiaoyang).
 */
export const PureAssistantStage = memo(function PureAssistantStage() {
  const toast = useToast();
  const agentsMap = liveStore.use((s) => s.agents);
  const devicesMap = liveStore.use((s) => s.devices);
  const tasks = taskBoardStore.use((s) => s.tasks);
  const [railOpen, setRailOpen] = useState(true);
  const [quickTask, setQuickTask] = useState("");

  useEffect(() => {
    ensureDemoTaskSeedIfEmpty();
  }, []);

  const todayKey = useMemo(() => formatDateKey(), []);
  const todayTasks = useMemo(
    () => tasks.filter((t) => t.dateKey === todayKey || t.status === "doing").slice(0, 6),
    [tasks, todayKey],
  );

  const fleet = useMemo(() => {
    const blocked: Agent[] = [];
    const working: Agent[] = [];
    const recentDone: Agent[] = [];
    for (const arr of Object.values(agentsMap)) {
      for (const a of arr) {
        if (a.isShell || a.exitedToShell) continue;
        const g = listGroup(a, devicesMap);
        if (g === "blocked") blocked.push(a);
        else if (g === "working") working.push(a);
        else if (g === "done") recentDone.push(a);
      }
    }
    return { blocked, working, recentDone };
  }, [agentsMap, devicesMap]);

  const handleQuickCapture = () => {
    const title = quickTask.trim();
    if (!title) return;
    createTaskFromAssistant(title, { dateKey: todayKey });
    setQuickTask("");
    toast("已写入今日日历任务看板");
  };

  return (
    <div className="v3-assistant-stage" data-testid="pure-assistant-stage">
      <header className="v3-asst-topbar" data-tauri-drag-region="deep">
        <div className="v3-asst-topbar-left">
          <div className="v3-mode-switch" role="tablist" aria-label="工作模式切换" data-testid="workbench-mode-switcher">
            <button
              type="button"
              role="tab"
              aria-selected="true"
              className="v3-mode-pill is-active"
              data-testid="mode-switch-assistant"
              onClick={() => setWorkbenchMode("assistant")}
            >
              <Sparkles size={12.5} />
              <span>助理模式</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected="false"
              className="v3-mode-pill"
              data-testid="mode-switch-work"
              onClick={() => setWorkbenchMode("work")}
            >
              <LayoutGrid size={12.5} />
              <span>工作模式</span>
            </button>
          </div>
          <span className="v3-asst-live-summary mono num">
            {fleet.blocked.length > 0 ? `${fleet.blocked.length} 待你确认 · ` : ""}
            {fleet.working.length} 运行中 · 今日 {todayTasks.length} 项任务
          </span>
        </div>

        <div className="v3-asst-topbar-right">
          <PocketButton size="sm" variant="ghost" onClick={() => openTasksTab()}>
            <Calendar size={13} />
            <span>日历任务看板</span>
          </PocketButton>
          <PocketIconButton
            size="sm"
            active={railOpen}
            tooltip={railOpen ? "收起实时脉搏侧栏" : "展开实时脉搏侧栏"}
            onClick={() => setRailOpen((v) => !v)}
          >
            <PanelRight size={14} />
          </PocketIconButton>
        </div>
      </header>

      <div className="v3-asst-body">
        <main className="v3-asst-center">
          <AssistantView
            fullStage
            onOpenAgent={(key) => jumpFromAssistantToAgent(key)}
          />
        </main>

        {railOpen ? (
          <aside className="v3-asst-rail" aria-label="实时工作脉搏">
            <section className="v3-asst-rail-sec">
              <div className="v3-asst-rail-hd">
                <span>需要你 / 运行中</span>
                <span className="mono num">{fleet.blocked.length + fleet.working.length}</span>
              </div>
              <div className="v3-asst-rail-list">
                {fleet.blocked.length === 0 && fleet.working.length === 0 ? (
                  <div className="v3-asst-rail-empty">当前所有 Agent 均安静待命</div>
                ) : (
                  [...fleet.blocked, ...fleet.working].slice(0, 8).map((a) => {
                    const isBlocked = fleet.blocked.includes(a);
                    const hostName = devicesMap[a.deviceId]?.name || a.deviceId;
                    return (
                      <button
                        key={a.key}
                        type="button"
                        className={`v3-asst-agent-row${isBlocked ? " is-blocked" : ""}`}
                        onClick={() => jumpFromAssistantToAgent(a.key)}
                      >
                        <VendorIcon harness={a.harness || "agent"} isShell={false} size={14} />
                        <div className="v3-asst-agent-meta">
                          <span className="truncate">{a.title || a.localId}</span>
                          <span className="v3-asst-agent-sub truncate">
                            {hostName}{a.where ? ` · ${a.where}` : ""}
                          </span>
                        </div>
                        <span className={`v3-asst-state${isBlocked ? " is-blocked" : " is-working"}`}>
                          {isBlocked ? "等你" : "运行"}
                        </span>
                        <ArrowUpRight size={12} className="v3-asst-jump-ic" />
                      </button>
                    );
                  })
                )}
              </div>
            </section>

            <section className="v3-asst-rail-sec">
              <div className="v3-asst-rail-hd">
                <span>今日日历任务</span>
                <button type="button" className="v3-asst-link" onClick={() => openTasksTab()}>
                  全部看板
                </button>
              </div>
              <form
                className="v3-asst-quick-task"
                onSubmit={(e) => {
                  e.preventDefault();
                  handleQuickCapture();
                }}
              >
                <input
                  type="text"
                  className="v3-asst-quick-input"
                  placeholder="+ 速记今日任务…"
                  value={quickTask}
                  onChange={(e) => setQuickTask(e.target.value)}
                />
                <button type="submit" className="v3-asst-quick-btn" aria-label="添加任务" disabled={!quickTask.trim()}>
                  <Plus size={13} />
                </button>
              </form>
              <div className="v3-asst-rail-list">
                {todayTasks.length === 0 ? (
                  <div className="v3-asst-rail-empty">今日暂无排期任务</div>
                ) : (
                  todayTasks.map((t) => (
                    <button
                      key={t.id}
                      type="button"
                      className="v3-asst-task-row"
                      onClick={() => (t.assigneeAgentKey ? jumpFromAssistantToAgent(t.assigneeAgentKey) : openTasksTab())}
                    >
                      <CheckCircle2
                        size={12}
                        className={t.status === "done" ? "is-done" : t.status === "doing" ? "is-doing" : ""}
                      />
                      <span className="truncate">{t.title}</span>
                    </button>
                  ))
                )}
              </div>
            </section>
          </aside>
        ) : null}
      </div>
    </div>
  );
});
