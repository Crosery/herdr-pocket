/**
 * Floating translucent 3-tab capsule bar for Experimental H5 / HarmonyOS Mobile UI (`会话 | 助理 | 设置`).
 * Mirrors Native `ExperimentalTabBar.tsx`: 3 tabs, unified `需要你` badge on `会话`,
 * warm-pink Pocket token styling, zero emojis, zero native OS controls.
 */
import { promptStatus } from "../lib/agentPromptEvidence";
import { MessageSquareText, Settings, Sparkles } from "lucide-react";
import type { Agent, AssistantItem, Device, ProjectBotOverviewSnapshot } from "@herdr-pocket/protocol";
import { allAgents } from "../lib/store";
import { recordLocalFocusPosition } from "../lib/uiStateSync";
import type { MobileTabId } from "./mobileNavigationTypes";

export interface ExperimentalWebTabSpec {
  id: "agents" | "assistant" | "settings";
  label: "会话" | "助理" | "设置";
}

export const EXPERIMENTAL_WEB_TABS: readonly ExperimentalWebTabSpec[] = [
  { id: "agents", label: "会话" },
  { id: "assistant", label: "助理" },
  { id: "settings", label: "设置" },
] as const;

export function computeWebNeedsYouBadge(input: {
  agentsMap: Record<string, Agent[]>;
  devices: Record<string, Device>;
  assistantItems: readonly AssistantItem[];
  projectOverview: ProjectBotOverviewSnapshot | null;
}): number {
  let blocked = 0;
  for (const a of allAgents(input.agentsMap)) {
    if (!a.isShell && input.devices[a.deviceId]?.online && promptStatus(a) === "blocked") {
      blocked += 1;
    }
  }
  let pending = 0;
  for (const it of input.assistantItems) {
    if (it.action?.state === "pending") pending += 1;
  }
  const botNeeds = input.projectOverview?.totals.needs_you ?? 0;
  return blocked + pending + botNeeds;
}

export function ExperimentalMobileTabBar({
  activeTab,
  needsYouCount,
  assistantUnread,
  onSelectTab,
  onResetAgentDetail,
}: {
  activeTab: MobileTabId;
  needsYouCount: number;
  assistantUnread: number;
  onSelectTab: (tab: MobileTabId) => void;
  onResetAgentDetail: () => void;
}) {
  return (
    <nav className="mp-exp-tabbar" aria-label="主导航" data-testid="experimental-mobile-tabbar">
      {EXPERIMENTAL_WEB_TABS.map((item) => {
        const active = activeTab === item.id;
        const badge = item.id === "agents" ? needsYouCount : item.id === "assistant" ? assistantUnread : 0;
        return (
          <button
            key={item.id}
            type="button"
            data-tour={`mp-tab-${item.id}`}
            data-testid={`mp-exp-tab-${item.id}`}
            aria-current={active ? "page" : undefined}
            className={`mp-exp-tab-btn${active ? " active" : ""}`}
            onClick={() => {
              if (item.id === "agents" && activeTab === "agents") {
                onResetAgentDetail();
              }
              if (item.id === "assistant") {
                recordLocalFocusPosition({ workbenchMode: "assistant" });
              } else if (item.id === "agents") {
                recordLocalFocusPosition({ workbenchMode: "work" });
              }
              onSelectTab(item.id);
            }}
          >
            <span className="mp-exp-tab-icon">
              {item.id === "assistant" ? (
                <Sparkles size={20} aria-hidden="true" />
              ) : item.id === "agents" ? (
                <MessageSquareText size={20} aria-hidden="true" />
              ) : (
                <Settings size={20} aria-hidden="true" />
              )}
              {badge > 0 ? (
                <span className="mp-exp-tab-badge num" data-testid={`mp-exp-badge-${item.id}`}>
                  {badge > 99 ? "99+" : badge}
                </span>
              ) : null}
            </span>
            <span className="mp-exp-tab-label">{item.label}</span>
          </button>
        );
      })}
    </nav>
  );
}
