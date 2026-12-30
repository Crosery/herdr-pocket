import type { MobilePhoneExternalThread } from "./mobilePhoneSkins.ts";
import type { AssistantConnectorConfig, SocialPhoneAccount } from "@herdr-pocket/protocol";

/**
 * Connector config is viewer-wide. In live workspaces Feishu ownership is only
 * known from the phone state, including for accounts with no threads yet.
 * A missing or disputed binding is never inferred from a display name.
 */
export function scopedPhoneConnectors(
  assistantId: string,
  config: readonly AssistantConnectorConfig[] | undefined,
  snapshot: readonly SocialPhoneAccount[] | undefined,
  demo = false,
  legacy: readonly MobilePhoneExternalThread[] = [],
): AssistantConnectorConfig[] {
  const main = assistantId === "main";
  const foreign = new Set<string>();
  const own = new Map<string, SocialPhoneAccount>();
  for (const account of snapshot ?? []) {
    if (!account?.connectorId) continue;
    if (account.assistantId === assistantId) own.set(account.connectorId, account);
    else foreign.add(account.connectorId);
  }

  const visible: AssistantConnectorConfig[] = [];
  if (main) {
    for (const c of config ?? []) {
      if (foreign.has(c.id)) continue;
      if (c.kind === "feishu" && !demo && own.get(c.id)?.channel !== "feishu") {
        // Pre-binding caches had no role. Their already-visible conversation
        // may keep a read-only filter, never an inferred live account or target.
        if (!snapshot && c.role == null && legacy.some(t => t.assistantId === "main" &&
            t.channel === "feishu" && t.connectorId === c.id &&
            (t.identityOrigin === "legacy_local" || (t.identityOrigin === "remote_verified" && t.bindingId)))) {
          visible.push({ id: c.id, kind: c.kind, label: c.botName || c.label, enabled: false });
        }
        continue;
      }
      visible.push(c);
      own.delete(c.id);
    }
  }
  // Project phones never read global labels, endpoints or account hints.
  // Use the exact channel binding even if the owner's config is still loading.
  for (const account of own.values()) {
    if (foreign.has(account.connectorId)) continue;
    visible.push({
      id: account.connectorId,
      kind: account.channel,
      label: account.botName || account.channelLabel,
      role: "im",
      enabled: account.enabled,
      liveState: account.liveState,
      ownerPaired: account.ownerPaired,
    });
  }
  return visible;
}

/** Never revive old messages from another assistant after a binding changed. */
export function scopedLegacyPhoneThreads(
  threads: readonly MobilePhoneExternalThread[],
  snapshot: readonly SocialPhoneAccount[] | undefined,
): MobilePhoneExternalThread[] {
  return threads.filter(t => {
    if (t.assistantId !== "main" || t.identityOrigin !== "legacy_local") return false;
    if (!snapshot) return true; // Read-only on pre-binding relays.
    if (!t.connectorId) return false;
    const bindings = snapshot.filter(a => a?.connectorId === t.connectorId);
    return bindings.length === 1 && bindings[0]?.assistantId === "main" && bindings[0].channel === t.channel;
  });
}
