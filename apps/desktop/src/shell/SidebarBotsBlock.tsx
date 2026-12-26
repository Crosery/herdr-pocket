/**
 * Left sidebar collapsible `协作助理` section mounted directly below `助理 / 任务` in `ShellSidebar`.
 * Shows bots (color dot, name, role badge, red `需要你` count pill), `+ 新建助理`, and compact `协作房间` entry.
 */
import { memo, useEffect, useMemo, useState } from "react";
import { ChevronDown, ChevronRight, MessagesSquare, Plus, Users } from "lucide-react";
import {
  BOT_ROLE_KIND_LABELS,
  botCollaborationStore,
  loadBotRooms,
  loadNeedsYouSnapshot,
  openBotActivityPanel,
} from "../lib/botCollaborationClient";
import {
  loadProjectBotOverview,
  openProjectBotDrawer,
  projectBotStore,
  type ExtendedProjectBotRecord,
} from "../lib/projectBotClient";
import { liveStore, settingsStore } from "../lib/store";
import "../styles/bot-collaboration.css";

const SIDEBAR_BOTS_FOLD_KEY = "herdr-pocket-v3-bots-folded";

function readBotsFolded(): boolean {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(SIDEBAR_BOTS_FOLD_KEY) === "1";
  } catch {
    return false;
  }
}

function writeBotsFolded(folded: boolean): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(SIDEBAR_BOTS_FOLD_KEY, folded ? "1" : "0");
    }
  } catch {
    // ignore storage errors in private mode
  }
}

export const SidebarBotsBlock = memo(function SidebarBotsBlock({
  collapsed,
}: {
  collapsed: boolean;
}) {
  const overview = projectBotStore.use((s) => s.overview);
  const needsYou = botCollaborationStore.use((s) => s.needsYou);
  const rooms = botCollaborationStore.use((s) => s.rooms);
  const panelOpen = botCollaborationStore.use((s) => s.panelOpen);
  const panelBotId = botCollaborationStore.use((s) => s.panelBotId);
  const server = settingsStore.use((s) => s.server);
  const link = liveStore.use((s) => s.link);
  const [folded, setFolded] = useState<boolean>(readBotsFolded);

  useEffect(() => {
    if (!server) return;
    void loadProjectBotOverview();
    void loadNeedsYouSnapshot();
    void loadBotRooms();
  }, [server, link]);

  const entries = useMemo(
    () => (Array.isArray(overview?.projects) ? overview.projects.filter((e) => Boolean(e?.bot?.projectId)) : []),
    [overview],
  );

  const totalNeedsYou = useMemo(
    () => Math.max(entries.reduce((sum, e) => sum + (e.counts?.needs_you ?? 0), 0), needsYou?.nowCount ?? 0),
    [entries, needsYou],
  );

  const toggleFold = () => {
    setFolded((prev) => {
      const next = !prev;
      writeBotsFolded(next);
      return next;
    });
  };

  if (collapsed) {
    return (
      <div className="v3-sidebar-bots is-collapsed" data-testid="sidebar-bots-block">
        <button
          type="button"
          className={`v3-icon-btn v3-sidebar-bots-rail-btn${panelOpen ? " on" : ""}`}
          data-testid="sidebar-bots-rail-btn"
          aria-label={totalNeedsYou > 0 ? `协作助理（${totalNeedsYou} 项需要你）` : "协作助理"}
          title={totalNeedsYou > 0 ? `协作助理 · ${totalNeedsYou} 项需要你` : "协作助理与多助理房间"}
          onClick={() => {
            if (entries.length > 0 || rooms.length > 0 || totalNeedsYou > 0) {
              openBotActivityPanel(entries[0]?.bot.projectId ?? null, "overview");
            } else {
              openProjectBotDrawer(null);
            }
          }}
        >
          <Users size={15} />
          {totalNeedsYou > 0 ? <span className="v3-sidebar-bots-rail-dot" aria-hidden="true" /> : null}
        </button>
      </div>
    );
  }

  return (
    <section className="v3-sidebar-bots" aria-label="协作助理" data-testid="sidebar-bots-block">
      <div className="v3-sidebar-bots-head">
        <button
          type="button"
          className="v3-sidebar-bots-toggle"
          aria-expanded={!folded}
          data-testid="sidebar-bots-toggle"
          onClick={toggleFold}
        >
          {folded ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
          <span>协作助理</span>
          {entries.length > 0 ? <span className="v3-count v3-sec-count">{entries.length}</span> : null}
        </button>
        {totalNeedsYou > 0 ? (
          <span
            className="v3-sidebar-bot-alert"
            data-testid="sidebar-bots-total-needs-you"
            title={`${totalNeedsYou} 项需要你处理`}
          >
            {totalNeedsYou}
          </span>
        ) : null}
        <span className="grow" />
        <button
          type="button"
          className="v3-icon-btn small"
          data-testid="sidebar-bots-new-btn"
          aria-label="新建助理"
          title="新建协作助理"
          onClick={() => openProjectBotDrawer(null)}
        >
          <Plus size={13} />
        </button>
      </div>

      {!folded ? (
        <div className="v3-sidebar-bots-list">
          {entries.length === 0 ? (
            <div className="v3-sidebar-bot-empty">
              <span className="truncate">按空间分工跟进进度</span>
              <button
                type="button"
                className="v3-sidebar-bots-toggle"
                data-testid="sidebar-bots-empty-create-btn"
                onClick={() => openProjectBotDrawer(null)}
              >
                <Plus size={11.5} />
                <span>新建助理</span>
              </button>
            </div>
          ) : (
            entries.map((entry) => {
              const bot = entry.bot as ExtendedProjectBotRecord;
              const feedBotNeeds = (needsYou?.items ?? []).filter((it) => it.botId === bot.projectId && it.urgency === "now").length;
              const needsCount = Math.max(entry.counts?.needs_you ?? 0, feedBotNeeds);
              const roleLabel = bot.roleKind ? (BOT_ROLE_KIND_LABELS[bot.roleKind] ?? bot.roleKind) : "助理";
              const isActive = panelOpen && panelBotId === bot.projectId;
              return (
                <button
                  key={bot.projectId}
                  type="button"
                  data-testid={`sidebar-bot-item-${bot.projectId}`}
                  className={`v3-sidebar-bot-row${isActive ? " is-active" : ""}`}
                  title={bot.specialty ? `${bot.name} · ${bot.specialty}` : bot.name}
                  onClick={() => openBotActivityPanel(bot.projectId, "overview")}
                >
                  <span
                    className="v3-sidebar-bot-dot"
                    style={{ background: bot.color }}
                    aria-hidden="true"
                  />
                  <span className="v3-sidebar-bot-name truncate">{bot.name}</span>
                  <span className="v3-sidebar-bot-role">{roleLabel}</span>
                  {needsCount > 0 ? (
                    <span
                      className="v3-sidebar-bot-alert"
                      data-testid={`sidebar-bot-needs-you-${bot.projectId}`}
                    >
                      {needsCount}
                    </span>
                  ) : null}
                </button>
              );
            })
          )}

          {rooms.length > 0 || entries.length >= 2 ? (
            <button
              type="button"
              className="v3-sidebar-bot-rooms-btn"
              data-testid="sidebar-bot-rooms-btn"
              onClick={() => openBotActivityPanel(entries[0]?.bot.projectId ?? null, "rooms")}
            >
              <MessagesSquare size={12.5} />
              <span className="grow truncate">
                {rooms.length > 0 ? `协作房间（${rooms.length}）` : "开启多助理协作房间"}
              </span>
            </button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
});
