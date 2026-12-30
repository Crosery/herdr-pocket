import type { AssistantConnectorConfig } from "@herdr-pocket/protocol";
import type { ConfigStore, WechatConnectorSecret } from "./configstore.ts";
import type { SocialPhoneStore } from "./socialPhoneStore.ts";

type WechatIdentity = Pick<WechatConnectorSecret, "ownerIlinkId" | "botId">;

/**
 * iLink hosts many unrelated accounts on one endpoint. The displayed hint is
 * also shortened, so neither is a binding key. Match only provider identities
 * from the current connector records. Never move another user's conversations
 * onto the chosen repair row (or fall through to the first row).
 */
export function wechatBindingIndex(
  rows: readonly AssistantConnectorConfig[], identity: WechatIdentity, requested: string | undefined,
  config: Pick<ConfigStore, "getConnectorSecret">, phone: Pick<SocialPhoneStore, "hasConnectorHistory">,
): number {
  const owner = identity.ownerIlinkId?.trim(), bot = identity.botId?.trim();
  const exact: number[] = [], pending: number[] = [];
  const conflict = () => new Error("微信账号与原连接不一致或无法唯一确认，请核对账号后重新选择");
  let repair = -1;
  for (const [index, row] of rows.entries()) {
    if (row.kind !== "wechat" || row.endpoint?.startsWith("wecom://") || row.role === "subscription") continue;
    const previous = config.getConnectorSecret(row.id);
    if (previous?.kind !== "wechat") continue;
    const previousBot = previous.botId?.trim(), previousOwner = previous.ownerIlinkId?.trim();
    if (requested && requested === row.id) {
      if (repair !== -1) throw conflict();
      repair = index;
    }
    if (!previousBot && !previousOwner && !row.ownerPaired && !phone.hasConnectorHistory(row.id)) {
      pending.push(index);
      continue;
    }
    if (bot && previousBot) {
      if (bot !== previousBot) continue;
      if (previousOwner && owner !== previousOwner) throw conflict();
      exact.push(index);
    } else if (owner && owner === previousOwner) {
      exact.push(index);
    }
  }
  if (requested) {
    if (repair < 0 || (!exact.includes(repair) && !pending.includes(repair)) ||
      (pending.includes(repair) && exact.length)) throw conflict();
    return repair;
  }
  if (exact.length > 1) throw conflict();
  if (exact.length === 1) return exact[0]!;
  // Before the first pairing a repeated manual setup can replace its one
  // unused placeholder. A real account or an existing room is never one.
  return !owner && !bot && pending.length === 1 ? pending[0]! : -1;
}
