import type { SocialPhoneChannel } from "@herdr-pocket/protocol";
import type { ConnectorSecretRecord } from "./configstore.ts";
import type { FeishuBindingRecord } from "./feishuBindingStore.ts";
import type { FeishuScenarioCoordinator } from "./feishuScenario.ts";
import type { SocialPhoneService } from "./socialPhoneService.ts";

export function isReservedPhoneBinding(b: FeishuBindingRecord | undefined | null): boolean {
  return b?.targetKind === "project" && (!b.botId || b.botId.trim().toLowerCase() === "main");
}

/** Only a non-secret identifier leaves this adapter, never the configuration record. */
export function pairedOwnerId(channel: SocialPhoneChannel, rec?: ConnectorSecretRecord | null): string | undefined {
  if (!rec || rec.kind !== channel) return;
  switch (rec.kind) {
    case "wechat": return rec.ownerIlinkId;
    case "qq": case "feishu": return rec.ownerOpenId;
    case "wecom": return rec.ownerUserId;
    case "dingtalk": return rec.ownerStaffId;
  }
}

type BridgeInput = Parameters<SocialPhoneService["handleBridgeInbound"]>[0];

/** Accept only routing metadata backed by the live bridge, never a second destination from the message. */
export function validateBridgeIdentity(
  input: BridgeInput, assistantId: string, bindingId: string, scenario?: FeishuScenarioCoordinator,
): boolean {
  const {origin, connectorId, roomId, externalThreadId} = input;
  if (!roomId.trim() || origin.channel !== input.channel
    || (origin.connectorId && origin.connectorId !== connectorId)
    || (origin.senderId && input.senderId && origin.senderId !== input.senderId)
    || (origin.externalMessageId && input.externalMessageId && origin.externalMessageId !== input.externalMessageId)
    || (origin.threadId && origin.threadId !== roomId && origin.threadId !== externalThreadId)
    || (input.chatType && input.chatType !== origin.chatType)) return false;
  if (input.channel !== "feishu" || !scenario) return true;
  const store = scenario.store;
  const binding = store.getBinding(bindingId);
  if (!binding) return !connectorId || !store.hasConnectorHistoryOrRevocation(connectorId);
  if (isReservedPhoneBinding(binding) || binding.status !== "active" || binding.connectorId !== connectorId) return false;
  return binding.targetKind === "main" ? assistantId === "main"
    : binding.botId === assistantId;
}

/** A verified owner DM or the room's existing internal-consult grant, not a model assertion. */
export function phoneConsultGrant(
  input: BridgeInput, assistantId: string, bindingId: string, scenario?: FeishuScenarioCoordinator,
): (() => boolean) | undefined {
  if (assistantId !== "main") return;
  const dm = (input.chatType ?? input.origin.chatType) === "dm";
  if (dm && input.senderRole !== "owner") return;
  if (input.channel !== "feishu") return dm ? () => true : undefined;
  const store = scenario?.store;
  const binding = store?.getBinding(bindingId);
  if (!store || !binding || binding.targetKind !== "main") return;
  return () => {
    const live = store.getBinding(bindingId);
    if (!live || live.bindingVersion !== binding.bindingVersion || live.status !== "active"
      || store.isKillSwitched(bindingId,input.roomId).disabled) return false;
    if (dm) return true;
    const policy = store.getRoomPolicy(bindingId,input.roomId);
    return !!policy?.enabled && !policy.muted && policy.allowInternalConsult;
  };
}

type InFlightPhoneTurn = {
  threadId: string;
  channel: SocialPhoneChannel;
  bindingId: string;
  roomId: string;
  externalMessageId?: string;
};

/** Abort only the lease holding a matching phone thread or recalled source; never touch the app's foreground slot. */
export class PhoneTurnTracker {
  private readonly live = new Map<AbortController,InFlightPhoneTurn>();
  begin(turn:InFlightPhoneTurn) {
    const ctrl = new AbortController();
    this.live.set(ctrl,turn);
    return {signal:ctrl.signal,release:() => { this.live.delete(ctrl); }};
  }
  takeover(threadId:string) {
    for (const [ctrl,turn] of this.live) if (turn.threadId === threadId) ctrl.abort();
  }
  recall(source: Omit<InFlightPhoneTurn,"threadId">) {
    for (const [ctrl,turn] of this.live) {
      if (source.channel === turn.channel && source.bindingId === turn.bindingId
        && source.roomId === turn.roomId && source.externalMessageId === turn.externalMessageId) ctrl.abort();
    }
  }
}
