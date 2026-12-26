/**
 * Fast O(referenced-hosts) live-agent title signature computation for Mobile notice bubbles.
 *
 * Pre-extracts target agent keys and their host buckets once via `useMemo` outside the
 * Zustand selector so hot `useLive` heartbeats perform zero `new Set` / `Object.values`
 * allocations and never scan unrelated host buckets.
 */
import { unwrapEnvelopeTitle, type AssistantInlineAnchor } from "@herdr-pocket/protocol";

export interface MobileNoticeAgentLike {
  key: string;
  name?: string;
  title?: string;
}

export interface MobileNoticeAgentTargets {
  readonly keys: readonly string[];
  readonly keySet: ReadonlySet<string> | null;
  readonly hostIds: readonly string[];
  readonly hasUnscopedKey: boolean;
}

export const EMPTY_MOBILE_NOTICE_AGENT_TARGETS: MobileNoticeAgentTargets = Object.freeze({
  keys: Object.freeze([]),
  keySet: null,
  hostIds: Object.freeze([]),
  hasUnscopedKey: false,
});

export function extractMobileNoticeAgentTitle(agent: MobileNoticeAgentLike | undefined): string | undefined {
  const raw = agent ? agent.name || agent.title || "" : "";
  return raw ? unwrapEnvelopeTitle(raw) || raw : undefined;
}

/**
 * Extracts unique referenced agent keys and their host buckets (`key.slice(0, slashIdx)`)
 * outside the Zustand selector. Returns a shared frozen empty target object when no agent
 * targets exist so the selector short-circuits in O(1).
 */
export function extractMobileNoticeAgentTargets(
  anchors?: readonly AssistantInlineAnchor[],
  fallbackAgentKey?: string,
): MobileNoticeAgentTargets {
  const keys: string[] = [];
  const hostIds: string[] = [];
  let hasUnscopedKey = false;

  const addKey = (rawKey: string | undefined) => {
    if (!rawKey) return;
    if (keys.includes(rawKey)) return;
    keys.push(rawKey);
    const slashIdx = rawKey.indexOf("/");
    if (slashIdx > 0) {
      const hostId = rawKey.slice(0, slashIdx);
      if (!hostIds.includes(hostId)) hostIds.push(hostId);
    } else {
      hasUnscopedKey = true;
    }
  };

  addKey(fallbackAgentKey);
  if (anchors) {
    for (let i = 0; i < anchors.length; i += 1) {
      const anchor = anchors[i]!;
      if (anchor.targetKind === "agent" && anchor.targetId) {
        addKey(anchor.targetId);
      }
    }
  }

  if (keys.length === 0) return EMPTY_MOBILE_NOTICE_AGENT_TARGETS;
  return {
    keys,
    keySet: keys.length > 2 ? new Set(keys) : null,
    hostIds,
    hasUnscopedKey,
  };
}

function matchesTargetKey(targets: MobileNoticeAgentTargets, key: string): boolean {
  const { keys, keySet } = targets;
  if (keys.length === 1) return key === keys[0];
  if (keys.length === 2) return key === keys[0] || key === keys[1];
  return keySet !== null && keySet.has(key);
}

/**
 * Computes a stable primitive title signature for only the referenced host buckets.
 * - Returns `""` immediately in O(1) when `targets.keys.length === 0`.
 * - Only accesses `agentsByHost[hostId]` for referenced hosts (never `Object.values(agentsByHost)`).
 */
export function computeMobileLiveAgentTitleSig(
  agentsByHost: Readonly<Record<string, readonly MobileNoticeAgentLike[] | undefined>> | undefined,
  targets: MobileNoticeAgentTargets,
): string {
  if (!agentsByHost || targets.keys.length === 0) return "";
  let sig = "";

  const { hostIds } = targets;
  for (let h = 0; h < hostIds.length; h += 1) {
    const list = agentsByHost[hostIds[h]!];
    if (!list) continue;
    for (let i = 0; i < list.length; i += 1) {
      const agent = list[i]!;
      if (!matchesTargetKey(targets, agent.key)) continue;
      const title = extractMobileNoticeAgentTitle(agent);
      if (title) sig += `${agent.key}=${title}|`;
    }
  }

  if (targets.hasUnscopedKey) {
    for (const hostId in agentsByHost) {
      if (hostIds.includes(hostId)) continue;
      const list = agentsByHost[hostId];
      if (!list) continue;
      for (let i = 0; i < list.length; i += 1) {
        const agent = list[i]!;
        if (!matchesTargetKey(targets, agent.key)) continue;
        const title = extractMobileNoticeAgentTitle(agent);
        if (title) sig += `${agent.key}=${title}|`;
      }
    }
  }

  return sig;
}
