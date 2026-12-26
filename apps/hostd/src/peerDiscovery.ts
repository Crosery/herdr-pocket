import type { Agent, HerdrDoc } from "@herdr-pocket/protocol";
import { SPATIAL_ERROR_CODES, SpatialControlError, encodeThreadPointer, inspectHerdrDocSpatialLayout, type SpatialTabLayout } from "./spatialLayout.ts";
import { peerRef, sameRef } from "./peers.ts";
import { unbound } from "./sessionBinding.ts";

interface PeerBrief {
  target: string;
  pane: string;
  position: string;
  harness: string;
  status: Agent["status"];
  programPid?: number;
  sessionClearedAt?: number;
  threadPointer?: string;
  actions: ["read"] | [];
}
export interface PeerSummary {
  tabId?: string;
  revision?: number;
  peers: PeerBrief[];
}

function describe(a: Agent, pane?: string) {
  return {
    target: a.key, device: a.deviceId, space: a.where?.split(" / ")[0],
    pane: pane ?? (a.source === "hc" ? a.localId : undefined),
    localId: a.localId, harness: a.harness, cwd: a.cwd, sessionKey: a.sessionKey,
    ...(a.sessionKey
      ? { threadPointer: encodeThreadPointer({ deviceId: a.deviceId, agentKey: a.key, sessionKey: a.sessionKey }) }
      : {}),
  };
}

/** Re-check after the layout read, which may race an agent reset or reattachment. */
export function assertStillBound(ref: ReturnType<typeof peerRef>, agents: readonly Agent[], spawned: readonly { terminalId: string }[] = []): void {
  const current = agents.filter(a => a.key === ref.agent);
  if (current.length === 1 && sameRef(ref, peerRef(current[0]!))) return;
  if (!spawned.length) return unbound("instance changed");
  throw new SpatialControlError(SPATIAL_ERROR_CODES.STALE_LAYOUT, "Caller changed after spawn; layout not committed.", {
    changed: true, next: ["hrp where --json"], details: { createdTerminals: spawned.map(t => t.terminalId) },
  });
}

/** Only the visible, bound page constitutes a neighborhood. Never expand by directory or display name. */
export function discoverTabPeers(opts: {
  self: Agent;
  agents: readonly Agent[];
  document: { doc: HerdrDoc; version: number } | null;
  fallbackPane?: string;
  brief: boolean;
  enabled: boolean;
}) {
  const { self, agents, document, enabled } = opts;
  const byTerminal = new Map<string, Agent>();
  const ambiguous = new Set<string>();
  for (const a of agents) {
    if (a.deviceId !== self.deviceId || a.source !== self.source || (!enabled && a.key !== self.key)) continue;
    if (byTerminal.has(a.localId)) ambiguous.add(a.localId);
    byTerminal.set(a.localId, a);
  }
  for (const id of ambiguous) byTerminal.delete(id);
  const layout: SpatialTabLayout | null = document && byTerminal.has(self.localId)
    ? inspectHerdrDocSpatialLayout(document.doc, {
        deviceId: self.deviceId, revision: document.version, selfLocalId: self.localId,
        selfAgentKey: self.key, agentByLocalId: byTerminal,
      })
    : null;
  const peers = [];
  const summary: PeerSummary = { tabId: layout?.tabId, revision: layout?.revision, peers: [] };
  for (const pane of layout?.panes ?? []) {
    const agent = pane.terminalId && byTerminal.get(pane.terminalId);
    if (!agent || pane.kind !== "agent" || pane.isSelf || agent.key === self.key ||
        agent.dormant || agent.isShell || agent.exitedToShell || !enabled) continue;
    if (opts.brief) {
      summary.peers.push({
        target: agent.key, pane: pane.paneId, position: pane.label,
        harness: agent.harness, status: agent.status, programPid: agent.programPid,
        sessionClearedAt: agent.sessionClearedAt, threadPointer: pane.threadPointer,
        actions: pane.threadPointer ? ["read"] : [],
      });
    } else {
      peers.push(describe(agent, pane.paneId));
    }
  }
  return opts.brief ? summary : { self: describe(self, layout?.selfPaneId ?? opts.fallbackPane), peers, layout };
}

/** No titles, paths, prose or terminal data in passive context. No peers means zero bytes. */
export function renderPeerSummary(summary: PeerSummary): string {
  return summary.peers.map(p => {
    const row = [summary.tabId + "@" + summary.revision, p.pane, p.position, p.target, p.harness, p.status];
    if (p.threadPointer) row.push("read=" + p.threadPointer);
    return row.join(" ").replace(/[\p{Cc}\p{Cf}]/gu, "") + "\n";
  }).join("");
}

export const PEERS_INTENT = {
  id: "peers", verb: "peers", intent: "Who shares this tab?", targetKind: "bound-tab",
  defaultScope: "caller-bound-tab", kind: "read", usage: "hrp peers [--ai|--json|--human]",
  example: "hrp peers --ai", summary: "Show only visible peers on your bound tab. Silent if alone. Read pointers never send messages.",
  aliases: [],
} as const;

export function renderWhere(data: Record<string, unknown>): string {
  const layout = data.layout as SpatialTabLayout | null | undefined;
  const peers = Array.isArray(data.peers) ? (data.peers as Array<Record<string, unknown>>) : [];
  const lines: string[] = [];
  if (layout) {
    lines.push(layout.summary);
    lines.push(layout.ascii);
  } else {
    const s = data.self as Record<string, unknown>;
    lines.push(`self: ${String(s?.target ?? "-")} (${String(s?.harness ?? "-")}) | layout: unavailable`);
  }
  if (peers.length > 0) {
    lines.push("");
    lines.push("peers:");
    for (const p of peers) {
      const ptr = typeof p.threadPointer === "string" ? ` thread=${p.threadPointer}` : "";
      lines.push(`  - ${String(p.target)} (${String(p.harness ?? "-")})${ptr}`);
    }
  }
  return `${lines.join("\n")}\n`;
}
