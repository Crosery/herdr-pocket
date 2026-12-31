/**
 * Reusable multi-select Space Binding Picker & clickable Linked-Space Capsule Tags
 * for collaboration assistants across Create modal, Profile drawer, and Direct stage.
 * Lists real workspaces across paired hosts with 1-click bind/unbind — zero manual path typing.
 */
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { ArrowUpRight, FolderKanban, Laptop, Search, X } from "lucide-react";
import {
  COLLAB_BOT_SPACE_LIMITS, collabBotLinkedSpaceKey, isSameCollabBotLinkedSpace, normalizeLinkedSpacePath,
  type Agent, type CollabBotLinkedSpace, type Device, type SpaceInfo,
} from "@herdr-pocket/protocol";
import { isMockServer } from "../lib/mock";
import {
  COLLAB_BOT_ENTER_SPACE_EVENT,
  PROJECT_BOT_ENTER_EVENT,
  requestEnterLinkedSpace,
  type EnterLinkedSpaceDetail,
  type ExtendedProjectBotRecord,
} from "../lib/projectBotClient";
import { matchLiveAgentsForBot } from "../lib/botCollaborationClient";
import { refreshHostSpaces } from "../lib/relay";
import { agentSpace, liveStore, settingsStore } from "../lib/store";
import { PocketBadge, PocketCheckbox, PocketInput } from "./PocketUI";
import "../styles/collab-bot-spaces.css";

export interface AvailableSpaceOption {
  key: string;
  space: CollabBotLinkedSpace;
  deviceName: string;
  deviceOnline: boolean;
  sessionCount: number;
  detached?: boolean;
}

/** Collects selectable workspaces from hosts, `spaces.list`, live agents, and already-linked offline spaces. */
export function collectAvailableSpacesForBinding(
  devices: Readonly<Record<string, Device>>,
  spacesByDevice: Readonly<Record<string, readonly SpaceInfo[]>>,
  agentsByDevice: Readonly<Record<string, readonly Agent[]>>,
  currentLinked: readonly CollabBotLinkedSpace[] = [],
): AvailableSpaceOption[] {
  const out: AvailableSpaceOption[] = [];
  const hosts = Object.values(devices)
    .filter((d) => d.kind === "host")
    .sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name));

  const addOrMerge = (opt: AvailableSpaceOption) => {
    const idx = out.findIndex((existing) => isSameCollabBotLinkedSpace(existing.space, opt.space));
    if (idx < 0) { out.push(opt); return; }
    const prev = out[idx]!;
    out[idx] = {
      ...prev,
      space: {
        deviceId: prev.space.deviceId,
        spaceName: prev.space.spaceName || opt.space.spaceName,
        ...(prev.space.spaceId || opt.space.spaceId ? { spaceId: prev.space.spaceId || opt.space.spaceId } : {}),
        ...(prev.space.spaceKey || opt.space.spaceKey ? { spaceKey: prev.space.spaceKey || opt.space.spaceKey } : {}),
        ...(prev.space.cwd || opt.space.cwd ? { cwd: prev.space.cwd || opt.space.cwd } : {}),
      },
      sessionCount: Math.max(prev.sessionCount, opt.sessionCount),
      detached: prev.detached && opt.detached,
    };
  };

  for (const host of hosts) {
    const hostAgents = (agentsByDevice[host.id] ?? []).filter((a) => !a.isShell && !a.dormant && !a.exitedToShell);
    for (const sp of spacesByDevice[host.id] ?? []) {
      const spaceName = (sp.name || "").trim();
      const spaceId = (sp.id || "").trim() || undefined;
      const cwd = (sp.folder || "").trim() || undefined;
      if (!spaceName && !spaceId) continue;
      const resolvedName = spaceName || spaceId!;
      const matchedCount = hostAgents.filter(
        (a) => (spaceId && a.spaceId === spaceId) || agentSpace(a) === resolvedName
          || (cwd && a.cwd && normalizeLinkedSpacePath(a.cwd) === normalizeLinkedSpacePath(cwd)),
      ).length;
      const linked: CollabBotLinkedSpace = {
        deviceId: host.id, spaceName: resolvedName, spaceKey: `${host.id}::${spaceId || resolvedName}`,
        ...(spaceId ? { spaceId } : {}), ...(cwd ? { cwd } : {}),
      };
      addOrMerge({
        key: collabBotLinkedSpaceKey(linked), space: linked, deviceName: host.name || host.id,
        deviceOnline: host.online, sessionCount: Math.max(matchedCount, typeof sp.terminals === "number" ? sp.terminals : 0),
      });
    }
    for (const agent of hostAgents) {
      const spName = agentSpace(agent);
      if (!spName) continue;
      const cwd = (agent.cwd || "").trim() || undefined;
      const spaceId = typeof agent.spaceId === "string" && agent.spaceId.trim() ? agent.spaceId.trim() : undefined;
      const linked: CollabBotLinkedSpace = {
        deviceId: host.id, spaceName: spName, spaceKey: `${host.id}::${spaceId || spName}`,
        ...(spaceId ? { spaceId } : {}), ...(cwd ? { cwd } : {}),
      };
      addOrMerge({
        key: collabBotLinkedSpaceKey(linked), space: linked, deviceName: host.name || host.id,
        deviceOnline: host.online, sessionCount: hostAgents.filter((a) => agentSpace(a) === spName).length,
      });
    }
  }
  for (const linked of currentLinked) {
    const dev = devices[linked.deviceId];
    addOrMerge({
      key: collabBotLinkedSpaceKey(linked), space: linked, deviceName: dev?.name || linked.deviceId,
      deviceOnline: Boolean(dev?.online), sessionCount: 0, detached: !dev || !dev.online,
    });
  }
  return out;
}

/** Finds the highest-priority active session inside a linked space for 1-click jump from a collab bot header. */
export function matchLiveAgentForLinkedSpace(
  space: CollabBotLinkedSpace,
  agentsByDevice: Readonly<Record<string, readonly Agent[]>>,
): Agent | undefined {
  const targetName = space.spaceName.trim().toLowerCase();
  const targetCwd = space.cwd ? normalizeLinkedSpacePath(space.cwd) : "";
  const hits = (agentsByDevice[space.deviceId] ?? []).filter((a) => {
    if (a.isShell || a.dormant || a.exitedToShell) return false;
    if (space.spaceId && a.spaceId && a.spaceId === space.spaceId) return true;
    const spName = (agentSpace(a) || "").trim().toLowerCase();
    if (targetName && spName && spName === targetName) return true;
    if (targetCwd && a.cwd) {
      const acwd = normalizeLinkedSpacePath(a.cwd);
      return acwd === targetCwd || acwd.startsWith(`${targetCwd}/`);
    }
    return false;
  });
  const rank = (s: string) => (s === "blocked" ? 0 : s === "working" ? 1 : s === "done" ? 2 : 3);
  hits.sort((a, b) => rank(a.status) - rank(b.status) || (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  return hits[0];
}

function compactCwdLabel(cwd: string | undefined): string {
  if (!cwd) return "";
  const clean = cwd.trim();
  if (clean.length <= 42) return clean;
  const parts = clean.split(/[\\/]/).filter(Boolean);
  return parts.length >= 2 ? `…/${parts.slice(-2).join("/")}` : `…${clean.slice(-38)}`;
}

export interface CollabBotSpacePickerProps {
  value: readonly CollabBotLinkedSpace[];
  onChange: (next: CollabBotLinkedSpace[]) => void;
  disabled?: boolean;
  compact?: boolean;
  hideHeader?: boolean;
  testIdPrefix?: string;
}

export const CollabBotSpacePicker = memo(function CollabBotSpacePicker({
  value, onChange, disabled = false, compact = false, hideHeader = false, testIdPrefix = "collab-space-picker",
}: CollabBotSpacePickerProps) {
  const devices = liveStore.use((s) => s.devices);
  const spacesByDevice = liveStore.use((s) => s.spaces);
  const agentsByDevice = liveStore.use((s) => s.agents);
  const server = settingsStore.use((s) => s.server);
  const [query, setQuery] = useState("");
  const refreshedRef = useRef(false);

  useEffect(() => {
    if (refreshedRef.current || !server || isMockServer(server)) return;
    const onlineHosts = Object.values(devices).filter((d) => d.kind === "host" && d.online);
    if (onlineHosts.some((h) => !(spacesByDevice[h.id]?.length))) {
      refreshedRef.current = true;
      void refreshHostSpaces();
    }
  }, [devices, spacesByDevice, server]);

  const options = useMemo(
    () => collectAvailableSpacesForBinding(devices, spacesByDevice, agentsByDevice, value),
    [devices, spacesByDevice, agentsByDevice, value],
  );
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return options;
    return options.filter((opt) =>
      opt.space.spaceName.toLowerCase().includes(q) || opt.deviceName.toLowerCase().includes(q)
      || (opt.space.cwd?.toLowerCase().includes(q) ?? false),
    );
  }, [options, query]);

  const grouped = useMemo(() => {
    const map = new Map<string, { deviceId: string; deviceName: string; deviceOnline: boolean; items: AvailableSpaceOption[] }>();
    for (const opt of filtered) {
      const existing = map.get(opt.space.deviceId);
      if (existing) existing.items.push(opt);
      else map.set(opt.space.deviceId, { deviceId: opt.space.deviceId, deviceName: opt.deviceName, deviceOnline: opt.deviceOnline, items: [opt] });
    }
    return [...map.values()];
  }, [filtered]);

  const atLimit = value.length >= COLLAB_BOT_SPACE_LIMITS.maxLinkedSpaces;
  const toggleSpace = (target: CollabBotLinkedSpace) => {
    if (disabled) return;
    if (value.some((item) => isSameCollabBotLinkedSpace(item, target))) {
      onChange(value.filter((item) => !isSameCollabBotLinkedSpace(item, target)));
    } else if (!atLimit) {
      onChange([...value, target]);
    }
  };

  return (
    <div className={`cb-space-picker${compact ? " is-compact" : ""}`} data-testid={testIdPrefix}>
      {!hideHeader ? (
        <div className="cb-space-picker-head">
          <span className="cb-space-picker-label">
            <FolderKanban size={15} aria-hidden="true" />
            <span>关联空间（可选）</span>
          </span>
          <span className="cb-space-picker-count">已选 {value.length}/{COLLAB_BOT_SPACE_LIMITS.maxLinkedSpaces}</span>
        </div>
      ) : null}

      {value.length > 0 ? (
        <div className="cb-space-picker-selected" role="list" aria-label="已关联的空间" data-testid={`${testIdPrefix}-selected`}>
          {value.map((sp) => (
            <span key={collabBotLinkedSpaceKey(sp)} role="listitem" className="cb-space-selected-tag" data-testid={`${testIdPrefix}-tag`}>
              <FolderKanban size={12} aria-hidden="true" />
              <span className="truncate">{sp.spaceName}</span>
              <button
                type="button" className="cb-space-selected-remove" disabled={disabled}
                aria-label={`取消关联 ${sp.spaceName}`}
                data-testid={`${testIdPrefix}-remove-${sp.spaceId ?? sp.spaceName}`}
                onClick={() => toggleSpace(sp)}
              ><X size={12} aria-hidden="true" /></button>
            </span>
          ))}
        </div>
      ) : null}

      {options.length > 3 || query ? (
        <div className="cb-space-picker-search">
          <Search size={14} className="cb-space-picker-search-icon" aria-hidden="true" />
          <PocketInput
            type="search" disabled={disabled} aria-label="搜索可关联的工作空间"
            data-testid={`${testIdPrefix}-search`} placeholder="按空间名或设备搜索…"
            value={query} onChange={(e) => setQuery(e.currentTarget.value)}
          />
        </div>
      ) : null}

      {options.length === 0 ? (
        <div className="cb-space-picker-empty" data-testid={`${testIdPrefix}-empty`}>
          暂未发现可用工作空间。连接电脑并打开工作空间后即可在此勾选关联，不关联也能直接对话。
        </div>
      ) : grouped.length === 0 ? (
        <div className="cb-space-picker-empty" role="status">没有匹配「{query.trim()}」的工作空间。</div>
      ) : (
        <div className="cb-space-picker-list" role="group" aria-label="可关联的工作空间列表">
          {grouped.map((group) => (
            <div key={group.deviceId} className="cb-space-picker-group">
              <div className="cb-space-picker-group-head">
                <Laptop size={12} aria-hidden="true" />
                <span className="truncate">{group.deviceName}</span>
                <span className={`cb-space-picker-dot${group.deviceOnline ? " is-online" : ""}`} aria-hidden="true" />
                <span>{group.deviceOnline ? "在线" : "离线"}</span>
              </div>
              {group.items.map((opt) => {
                const selected = value.some((item) => isSameCollabBotLinkedSpace(item, opt.space));
                const rowDisabled = disabled || (!selected && atLimit);
                const cwdLabel = compactCwdLabel(opt.space.cwd);
                return (
                  <div
                    key={opt.key}
                    className={`cb-space-picker-row${selected ? " is-selected" : ""}${rowDisabled ? " is-disabled" : ""}`}
                    data-testid={`${testIdPrefix}-option-${opt.space.spaceId ?? opt.space.spaceName}`}
                    data-selected={selected ? "true" : "false"}
                    onClick={() => { if (!rowDisabled) toggleSpace(opt.space); }}
                  >
                    <PocketCheckbox
                      checked={selected} disabled={rowDisabled}
                      ariaLabel={`${selected ? "取消关联" : "关联"}空间 ${opt.space.spaceName}`}
                      onCheckedChange={() => toggleSpace(opt.space)}
                    />
                    <div className="cb-space-picker-row-meta">
                      <div className="cb-space-picker-row-title">
                        <strong className="truncate">{opt.space.spaceName}</strong>
                        {opt.sessionCount > 0 ? <PocketBadge tone="neutral">{opt.sessionCount} 会话</PocketBadge> : null}
                        {opt.detached ? <PocketBadge tone="warn">离线</PocketBadge> : null}
                      </div>
                      {cwdLabel ? <span className="cb-space-picker-row-cwd mono truncate" title={opt.space.cwd}>{cwdLabel}</span> : null}
                    </div>
                  </div>
                );
              })}
            </div>
          ))}
        </div>
      )}
    </div>
  );
});

export interface CollabBotLinkedSpaceChipsProps {
  spaces: readonly CollabBotLinkedSpace[];
  botName?: string;
  centered?: boolean;
  maxVisible?: number;
  onJumpSpace?: (space: CollabBotLinkedSpace) => void;
}

export const CollabBotLinkedSpaceChips = memo(function CollabBotLinkedSpaceChips({
  spaces, botName, centered = false, maxVisible = 3, onJumpSpace,
}: CollabBotLinkedSpaceChipsProps) {
  const devices = liveStore.use((s) => s.devices);
  const [expanded, setExpanded] = useState(false);
  if (!spaces.length) return null;

  const multiHost = new Set(spaces.map((s) => s.deviceId)).size > 1;
  const visible = expanded || spaces.length <= maxVisible ? spaces : spaces.slice(0, maxVisible);
  const hiddenCount = spaces.length - visible.length;

  return (
    <div className={`cb-space-chips${centered ? " is-centered" : ""}`} role="group" aria-label="已关联空间" data-testid="collab-linked-space-chips">
      {visible.map((sp) => {
        const hostName = devices[sp.deviceId]?.name;
        const title = [sp.spaceName, hostName, sp.cwd].filter(Boolean).join(" · ");
        return (
          <button
            key={collabBotLinkedSpaceKey(sp)}
            type="button" className="cb-space-chip"
            data-testid="collab-linked-space-chip"
            data-space-id={sp.spaceId ?? ""} data-space-name={sp.spaceName}
            title={`跳转到空间：${title}`} aria-label={`跳转到关联空间 ${sp.spaceName}`}
            onClick={() => (onJumpSpace ? onJumpSpace(sp) : requestEnterLinkedSpace(sp, botName))}
          >
            <FolderKanban size={12} aria-hidden="true" />
            <span className="truncate">{sp.spaceName}</span>
            {multiHost && hostName ? <span className="cb-space-chip-host truncate">{hostName}</span> : null}
            <ArrowUpRight size={11} className="cb-space-chip-arrow" aria-hidden="true" />
          </button>
        );
      })}
      {hiddenCount > 0 ? (
        <button
          type="button" className="cb-space-chip-more" data-testid="collab-linked-space-more"
          aria-label={`展开其余 ${hiddenCount} 个关联空间`} onClick={() => setExpanded(true)}
        >+{hiddenCount}</button>
      ) : null}
    </div>
  );
});

/** Subscribes DesktopShell to both project-bot and multi-linked-space jump events. */
export function subscribeDesktopCollabSpaceEnterEvents(opts: {
  setWorkMode: () => void;
  setSelectedSpace: (spaceKey: string) => void;
  openAgentTab: (agentKey: string, mode: "chat" | "term") => void;
  canUseChatUi: (agent: Agent) => boolean;
  toast: (message: string) => void;
}): () => void {
  const onEnterProject = (ev: Event) => {
    const bot = (ev as CustomEvent<ExtendedProjectBotRecord>).detail;
    opts.setWorkMode();
    if (!bot) return;
    if (bot.deviceId && bot.spaceName) opts.setSelectedSpace(`${bot.deviceId}\u0000${bot.spaceName}`);
    const hits = matchLiveAgentsForBot(bot, liveStore.get().agents);
    if (hits[0]) {
      const hs = agentSpace(hits[0]);
      if (hits[0].deviceId && hs) opts.setSelectedSpace(`${hits[0].deviceId}\u0000${hs}`);
      opts.openAgentTab(hits[0].key, opts.canUseChatUi(hits[0]) ? "chat" : "term");
    } else {
      opts.toast(`「${bot.name || "该空间"}」暂无运行中的会话，已切换到工作台`);
    }
  };
  const onEnterLinkedSpace = (ev: Event) => {
    const detail = (ev as CustomEvent<EnterLinkedSpaceDetail>).detail;
    if (!detail?.space) return;
    const { space } = detail;
    opts.setWorkMode();
    if (space.deviceId && space.spaceName) opts.setSelectedSpace(`${space.deviceId}\u0000${space.spaceName}`);
    const hit = matchLiveAgentForLinkedSpace(space, liveStore.get().agents);
    if (hit) {
      const hs = agentSpace(hit);
      if (hit.deviceId && hs) opts.setSelectedSpace(`${hit.deviceId}\u0000${hs}`);
      opts.openAgentTab(hit.key, opts.canUseChatUi(hit) ? "chat" : "term");
    } else {
      opts.toast(`已切换到空间「${space.spaceName}」`);
    }
  };
  window.addEventListener(PROJECT_BOT_ENTER_EVENT, onEnterProject);
  window.addEventListener(COLLAB_BOT_ENTER_SPACE_EVENT, onEnterLinkedSpace);
  return () => {
    window.removeEventListener(PROJECT_BOT_ENTER_EVENT, onEnterProject);
    window.removeEventListener(COLLAB_BOT_ENTER_SPACE_EVENT, onEnterLinkedSpace);
  };
}
