/**
 * Single-row horizontal quick-session resume strip for H5 mobile sessions tabs.
 * Surfaces desktop-focused ("电脑"), pinned ("置顶"), and recently visited ("最近")
 * sessions right under the top search bar with one-tap navigation and one-tap pin toggle.
 */
import { useMemo } from "react";
import { Pin, PinOff } from "lucide-react";
import type { Agent, Device } from "@herdr-pocket/protocol";
import { agentTitle, settingsStore } from "../lib/store";
import { syncedUiStateStore } from "../lib/uiStateSync";
import {
  selectWebQuickSessions,
  toggleWebPinnedAgentKey,
  useWebQuickSessionBucket,
} from "./mobileQuickSessions";

export interface MobileQuickSessionStripProps {
  readonly agents: readonly Agent[];
  readonly devices: Record<string, Device>;
  readonly onSelectAgent: (key: string, tab?: "chat" | "term") => void;
  /** Optional explicit server override (defaults to active Relay server from settingsStore). */
  readonly server?: string | null;
}

export function MobileQuickSessionStrip({
  agents,
  devices,
  onSelectAgent,
  server,
}: MobileQuickSessionStripProps) {
  const settingsServer = settingsStore.use((s) => s.server);
  const activeServer = server !== undefined ? server : settingsServer;
  const pendingRemoteFocusKey = syncedUiStateStore.use(
    (s) => s.pendingRemoteFocus?.selectedAgentKey ?? null,
  );
  const bucket = useWebQuickSessionBucket(activeServer);

  const items = useMemo(
    () =>
      selectWebQuickSessions({
        agents,
        devices,
        pendingRemoteFocusKey,
        pinnedKeys: bucket.pinnedAgentKeys,
        recentKeys: bucket.recentAgentKeys,
      }),
    [agents, devices, pendingRemoteFocusKey, bucket.pinnedAgentKeys, bucket.recentAgentKeys],
  );

  if (items.length === 0) return null;

  return (
    <section
      className="mp-qs-strip"
      data-testid="mobile-quick-session-strip"
      aria-label="快捷直达会话"
    >
      <div className="mp-qs-row" role="list">
        {items.map((item) => {
          const title = agentTitle(item.agent);
          return (
            <div
              key={item.agent.key}
              role="listitem"
              className={`mp-qs-pill is-origin-${item.origin}${item.pinned ? " is-pinned" : ""}`}
              data-testid={`mobile-qs-pill-${item.agent.key}`}
              data-origin={item.origin}
            >
              <button
                type="button"
                className="mp-qs-main"
                data-testid={`mobile-qs-open-${item.agent.key}`}
                aria-label={`进入会话 ${title}（${item.originLabel}）`}
                onClick={() => onSelectAgent(item.agent.key, "chat")}
              >
                <span className={`mp-qs-dot is-${item.status}`} aria-hidden />
                <span className="mp-qs-title">{title}</span>
                <span className={`mp-qs-tag is-origin-${item.origin}`}>
                  {item.originLabel}
                </span>
              </button>
              <button
                type="button"
                className={`mp-qs-pin${item.pinned ? " is-active" : ""}`}
                data-testid={`mobile-qs-pin-${item.agent.key}`}
                aria-label={item.pinned ? `取消置顶 ${title}` : `置顶 ${title}`}
                aria-pressed={item.pinned}
                onClick={(e) => {
                  e.stopPropagation();
                  toggleWebPinnedAgentKey(item.agent.key, activeServer);
                }}
              >
                {item.pinned ? <PinOff size={12} aria-hidden /> : <Pin size={12} aria-hidden />}
              </button>
            </div>
          );
        })}
      </div>
    </section>
  );
}
