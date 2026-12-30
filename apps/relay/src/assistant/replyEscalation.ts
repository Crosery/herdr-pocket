import { OUTBOUND_LEDGER_MAX_ENTRIES } from "@herdr-pocket/protocol";
import type { ChannelReplyRequest, OutboundDispatchResult } from "./outboundGateway.ts";
import { awayDelay, isSocialChannel } from "./smartOutreachPolicy.ts";

interface QueuedReply {
  channel: ChannelReplyRequest["targetChannel"];
  dispatch: () => Promise<OutboundDispatchResult>;
}

interface ReplyTurn {
  primary: ChannelReplyRequest["targetChannel"];
  incidentKey: string;
  directedAsset?: string;
  stopped: boolean;
  seenChannels: Set<ChannelReplyRequest["targetChannel"]>;
  sent?: boolean;
  queue: QueuedReply[];
  timer?: ReturnType<typeof setTimeout>;
}

/**
 * Reserve before invoking adapters: even parallel tool calls across QQ, WeChat,
 * Feishu, WeCom, and DingTalk cannot race past the first single-channel send.
 */
export class ReplyEscalation {
  private readonly turns = new Map<string, ReplyTurn>();

  stop(key?: string) {
    for (const [topic, state] of this.turns) {
      if (key && topic !== key && state.incidentKey !== key) continue;
      state.stopped = true;
      clearTimeout(state.timer);
      state.timer = undefined;
      state.queue.length = 0;
    }
  }

  async send(
    request: ChannelReplyRequest,
    incidentKey: string,
    delay: number | undefined,
    dispatch: () => Promise<OutboundDispatchResult>,
    suppress: (reason: string) => OutboundDispatchResult,
  ): Promise<OutboundDispatchResult> {
    const topic = request.turnId || request.dedupKey;
    if (!topic || !isSocialChannel(request.targetChannel) || request.chatType !== "dm") return dispatch();
    const key = request.userExplicitDualChannel ? JSON.stringify([topic, request.targetChannel]) : topic;
    const directedAsset = request.ownerDirectedSplitMedia && request.media?.length === 1 ? request.media[0]?.assetId : undefined;
    const prior = this.turns.get(key);
    if (prior) {
      if (prior.stopped || prior.seenChannels.has(request.targetChannel)) {
        return suppress("已回复或已安排，不重复发送");
      }
      prior.seenChannels.add(request.targetChannel);
      // Distinct, explicitly routed media are separate deliveries, not a reminder retry.
      if (directedAsset && prior.directedAsset && prior.directedAsset !== directedAsset) return dispatch();
      if (prior.sent === false && prior.queue.length === 0) return dispatch();
      prior.queue.push({ channel: request.targetChannel, dispatch });
      if (prior.sent && !prior.timer) this.schedule(prior, delay);
      return suppress("已安排未回复时改用备用渠道，任意端回复即取消");
    }
    const state: ReplyTurn = {
      directedAsset,
      primary: request.targetChannel,
      incidentKey,
      stopped: false,
      seenChannels: new Set([request.targetChannel]),
      queue: [],
    };
    this.turns.set(key, state);
    if (this.turns.size > OUTBOUND_LEDGER_MAX_ENTRIES) {
      const oldest = this.turns.keys().next().value!;
      this.stop(oldest);
      this.turns.delete(oldest);
    }
    const result = await dispatch();
    state.sent = result.status === "sent";
    if (!state.stopped && state.queue.length > 0) {
      if (state.sent) this.schedule(state, delay);
      else await this.fire(state, delay);
    }
    return result;
  }

  private schedule(state: ReplyTurn, delay?: number) {
    if (state.stopped || state.timer || state.queue.length === 0) return;
    state.timer = setTimeout(() => { void this.fire(state, delay); }, awayDelay(delay));
    state.timer.unref?.();
  }

  private async fire(state: ReplyTurn, delay?: number) {
    state.timer = undefined;
    if (state.stopped) {
      state.queue.length = 0;
      return;
    }
    const next = state.queue.shift();
    if (!next) return;
    const res = await next.dispatch();
    if (state.stopped || state.queue.length === 0) return;
    if (res.status === "sent") this.schedule(state, delay);
    else await this.fire(state, delay);
  }
}
