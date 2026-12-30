import type { SocialPhoneAccount, SocialPhoneThread } from "@herdr-pocket/protocol";
import { boundAccount } from "./mobilePhoneCommunication.ts";
import type { MobilePhoneThread } from "./mobilePhoneSkins.ts";
import {
  resolveExternalThreadRemoteTarget, resolveMobileThreadComposerState,
  type MobileSocialPhoneCapabilityStatus, type MobileThreadComposerState,
} from "./mobilePhoneSources.ts";

interface PhoneContext {
  scope: string;
  partnerId?: string | null;
  assistantId: string;
  assistantName: string;
  server: string | null | undefined;
  linkStatus: string;
  socialPhoneStatus: MobileSocialPhoneCapabilityStatus;
  remoteSocialThreads: readonly SocialPhoneThread[];
  remoteAccounts?: readonly SocialPhoneAccount[];
  hasIdentityDirectory: boolean;
}

/** History visibility is not permission to send, mark read or change a handoff. */
export function mobilePhoneThreadAccess(thread: MobilePhoneThread | null, ctx: PhoneContext) {
  if (!thread) return { key: "", target: null, history: null, composer: undefined };
  const remote = thread.source === "external"
    ? resolveExternalThreadRemoteTarget(thread, ctx.remoteSocialThreads, ctx.assistantId)
    : null;
  // Pre-directory servers expose only verified main threads. Once either
  // directory is present, a missing account must not fall back to this route.
  const legacyMain = ctx.assistantId === "main" && !ctx.hasIdentityDirectory && !ctx.remoteAccounts?.length;
  const canAct = remote && (legacyMain || boundAccount(ctx, remote)?.liveState === "connected");
  const target = canAct && ctx.socialPhoneStatus === "ready" && ctx.linkStatus === "online" &&
    ctx.server && !/^mock:\/\//i.test(ctx.server.trim()) ? remote : null;
  const composer: MobileThreadComposerState = remote && !canAct
    ? { mode: "readonly", reason: "原账号当前不可用，历史消息仅供只读查看。" }
    : resolveMobileThreadComposerState({ ...ctx, thread, hasRemoteThreadTarget: Boolean(target) });
  // Losing the grant must also invalidate any action awaiting token retrieval.
  // A later reconnect restores the draft, never the in-flight operation.
  const key = JSON.stringify([ctx.scope, thread.id, thread.source, thread.roomId,
    thread.source === "partner" ? ctx.partnerId : [thread.bindingId, thread.channel, thread.connectorId, !!target]]);
  return { key, target, history: remote, composer };
}
