/**
 * Avatar proxy decoration & non-blocking Feishu profile backfill for SocialPhoneService.
 *
 * Extracted to keep `socialPhoneService.ts` and `socialPhoneStore.ts` well below the
 * 800-line single-file cap while providing:
 * 1. Safe HMAC-keyed proxy URL decoration on all SocialPhone accounts, threads, and messages.
 * 2. Automatic single-flight backfill for Feishu bot avatars, real group names & avatars,
 *    and sender display names & avatars (without blocking inbound turns or `getState()`).
 */
import type {
  SocialPhoneMessage,
  SocialPhoneStateResponse,
  SocialPhoneThread,
} from "@herdr-pocket/protocol";
import {
  FeishuProfileResolver,
  SocialPhoneAvatarProxy,
  sanitizeAvatarUrl,
} from "./feishuAvatarProfile.ts";
import type { FeishuScenarioCoordinator } from "./feishuScenario.ts";
import type { SocialPhoneStore } from "./socialPhoneStore.ts";
import { isGenericSocialPhoneTitle } from "./socialPhoneStoreSchema.ts";

const BACKFILL_COOLDOWN_MS = 60_000;
const MAX_BACKFILL_THREADS_PER_PASS = 12;
const MAX_BACKFILL_SENDERS_PER_THREAD = 6;

function isPlaceholderSenderName(name: string): boolean {
  const clean = name.trim();
  if (!clean) return true;
  return /^(?:联系人|群成员\([^)]+\)|外部用户|未知用户)$/.test(clean);
}

export interface SocialPhoneAvatarBackfillContext {
  store: SocialPhoneStore;
  scenario?: FeishuScenarioCoordinator;
  getUserAccessToken?: (connectorId: string) => Promise<string | undefined>;
}

export class SocialPhoneAvatarEnricher {
  readonly proxy: SocialPhoneAvatarProxy;
  readonly resolver: FeishuProfileResolver;
  private readonly now: () => number;
  private readonly attemptedAt = new Map<string, number>();
  private readonly inflight = new Set<string>();

  constructor(opts: { fetchImpl?: typeof fetch; now?: () => number; secretKey?: Buffer } = {}) {
    this.now = opts.now ?? Date.now;
    this.proxy = new SocialPhoneAvatarProxy(opts);
    this.resolver = new FeishuProfileResolver({ fetchImpl: opts.fetchImpl, now: this.now });
  }

  /** Rewrites allowlisted CDN URLs to safe Relay proxy paths and attaches account avatars to threads. */
  decorateState(state: SocialPhoneStateResponse): SocialPhoneStateResponse {
    const accountAvatarByKey = new Map<string, string>();
    const accounts = state.accounts.map((a) => {
      const avatarUrl = this.proxy.toClientUrl(a.avatarUrl);
      if (avatarUrl) {
        if (a.bindingId) accountAvatarByKey.set(`b:${a.assistantId}:${a.channel}:${a.bindingId}`, avatarUrl);
        if (a.connectorId) accountAvatarByKey.set(`c:${a.assistantId}:${a.channel}:${a.connectorId}`, avatarUrl);
        accountAvatarByKey.set(`id:${a.id}`, avatarUrl);
      }
      return avatarUrl && avatarUrl !== a.avatarUrl ? { ...a, avatarUrl } : a;
    });

    const assistants = state.assistants.map((asst) => {
      const avatarUrl = this.proxy.toClientUrl(asst.avatarUrl);
      const asstAccounts = accounts.filter((a) => a.assistantId === asst.id);
      return {
        ...asst,
        ...(avatarUrl ? { avatarUrl } : {}),
        accounts: asstAccounts,
      };
    });

    const threads = state.threads.map((t) => this.decorateThread(t, accountAvatarByKey));
    return { ...state, assistants, accounts, threads };
  }

  decorateThread(
    thread: SocialPhoneThread,
    accountAvatarByKey?: ReadonlyMap<string, string>,
    fallbackAccountAvatarUrl?: string,
  ): SocialPhoneThread {
    const groupAvatarUrl = this.proxy.toClientUrl(thread.groupAvatarUrl);
    const resolvedAccountAvatar =
      this.proxy.toClientUrl(thread.accountAvatarUrl) ??
      accountAvatarByKey?.get(`b:${thread.assistantId}:${thread.channel}:${thread.bindingId}`) ??
      (thread.connectorId ? accountAvatarByKey?.get(`c:${thread.assistantId}:${thread.channel}:${thread.connectorId}`) : undefined) ??
      accountAvatarByKey?.get(`id:${thread.bindingId}`) ??
      this.proxy.toClientUrl(fallbackAccountAvatarUrl);

    let messagesChanged = false;
    const messages: SocialPhoneMessage[] = thread.messages.map((m) => {
      const senderAvatarUrl = this.proxy.toClientUrl(m.senderAvatarUrl);
      if (senderAvatarUrl !== m.senderAvatarUrl) {
        messagesChanged = true;
        return { ...m, ...(senderAvatarUrl ? { senderAvatarUrl } : {}) };
      }
      return m;
    });

    const dmFallbackAvatar =
      !groupAvatarUrl && thread.chatType === "dm"
        ? messages.find((m) => m.senderKind === "external" && m.senderAvatarUrl)?.senderAvatarUrl
        : undefined;
    const finalGroupAvatar = groupAvatarUrl ?? dmFallbackAvatar;

    if (!messagesChanged && finalGroupAvatar === thread.groupAvatarUrl && resolvedAccountAvatar === thread.accountAvatarUrl) {
      return thread;
    }
    return {
      ...thread,
      ...(finalGroupAvatar ? { groupAvatarUrl: finalGroupAvatar } : {}),
      ...(resolvedAccountAvatar ? { accountAvatarUrl: resolvedAccountAvatar } : {}),
      messages,
    };
  }

  /** Schedules bounded, non-blocking profile & avatar backfill for Feishu bindings, rooms, and senders. */
  scheduleBackfill(ctx: SocialPhoneAvatarBackfillContext, threads: readonly SocialPhoneThread[]): void {
    const scenario = ctx.scenario;
    if (!scenario) return;

    // 1. Backfill missing Feishu bot avatars on active bindings.
    const bindings = scenario.store.listBindings();
    for (const b of bindings) {
      if (b.status !== "active" || b.feishuAvatarUrl) continue;
      const api = scenario.getApiClientForConnector?.(b.connectorId) ?? null;
      if (!api || typeof api.getBotInfo !== "function") continue;
      this.runOnce(`bot:${b.bindingId}`, async () => {
        const info = await api.getBotInfo().catch(() => null);
        const avatarUrl = sanitizeAvatarUrl(info?.avatarUrl);
        if (avatarUrl) {
          scenario.store.updateBinding(b.bindingId, {
            feishuAvatarUrl: avatarUrl,
            ...(info?.appName?.trim() && !b.feishuName ? { feishuName: info.appName.trim() } : {}),
            bumpVersion: false,
          });
        }
      });
    }

    // 2. Backfill missing room names, group avatars, and external sender profiles on recent Feishu threads.
    let inspectedThreads = 0;
    for (const t of threads) {
      if (t.channel !== "feishu") continue;
      if (inspectedThreads >= MAX_BACKFILL_THREADS_PER_PASS) break;
      inspectedThreads += 1;
      const binding = scenario.store.getBinding(t.bindingId);
      const connectorId = t.connectorId || binding?.connectorId;
      if (!connectorId) continue;
      const api = scenario.getApiClientForConnector?.(connectorId) ?? null;
      if (!api) continue;

      const needsRoom = (t.chatType === "group" || t.chatType === "thread") && (!t.groupAvatarUrl || isGenericSocialPhoneTitle(t.title));
      if (needsRoom) {
        this.runOnce(`room:${connectorId}:${t.roomId}`, async () => {
          const prof = await this.resolver.resolveChatProfile(connectorId, api, t.roomId);
          if (prof.name || prof.avatarUrl) {
            ctx.store.updateThreadPresentation({
              threadId: t.id,
              ...(prof.name && isGenericSocialPhoneTitle(t.title) ? { title: prof.name } : {}),
              ...(prof.avatarUrl ? { avatarUrl: prof.avatarUrl } : {}),
            });
          }
        });
      }

      const seenSenders = new Set<string>();
      for (let i = t.messages.length - 1; i >= 0 && seenSenders.size < MAX_BACKFILL_SENDERS_PER_THREAD; i -= 1) {
        const m = t.messages[i]!;
        if (m.senderKind !== "external" || !m.senderId?.trim()) continue;
        const oid = m.senderId.trim();
        if (seenSenders.has(oid)) continue;
        const needsSender = !m.senderAvatarUrl || isPlaceholderSenderName(m.senderName);
        if (!needsSender) continue;
        seenSenders.add(oid);
        this.runOnce(`sender:${connectorId}:${t.roomId}:${oid}`, async () => {
          const userAccessToken = await ctx.getUserAccessToken?.(connectorId).catch(() => undefined);
          const prof = await this.resolver.resolveSenderProfile({
            connectorId,
            api,
            openId: oid,
            chatId: t.chatType === "dm" ? undefined : t.roomId,
            userAccessToken,
          });
          if (prof.avatarUrl || (prof.name && isPlaceholderSenderName(m.senderName))) {
            ctx.store.updateExternalSenderProfile({
              threadId: t.id,
              senderId: oid,
              ...(prof.avatarUrl ? { senderAvatarUrl: prof.avatarUrl } : {}),
              ...(prof.name && isPlaceholderSenderName(m.senderName) ? { senderName: prof.name } : {}),
              ...(t.chatType === "dm" && prof.avatarUrl && !t.groupAvatarUrl ? { threadAvatarUrl: prof.avatarUrl } : {}),
              ...(t.chatType === "dm" && prof.name && isGenericSocialPhoneTitle(t.title) ? { threadTitle: prof.name } : {}),
            });
          }
        });
      }
    }
  }

  private runOnce(key: string, fn: () => Promise<void>): void {
    if (this.inflight.has(key)) return;
    const now = this.now();
    const last = this.attemptedAt.get(key) ?? 0;
    if (now - last < BACKFILL_COOLDOWN_MS) return;
    this.attemptedAt.set(key, now);
    if (this.attemptedAt.size > 1024) {
      const oldest = this.attemptedAt.keys().next().value;
      if (oldest) this.attemptedAt.delete(oldest);
    }
    this.inflight.add(key);
    void fn()
      .catch(() => {})
      .finally(() => {
        this.inflight.delete(key);
      });
  }
}
