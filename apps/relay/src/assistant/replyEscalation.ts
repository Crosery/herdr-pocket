import { OUTBOUND_LEDGER_MAX_ENTRIES } from "@herdr-pocket/protocol";
import type { ChannelReplyRequest, OutboundDispatchResult } from "./outboundGateway.ts";
import { awayDelay, isPairedChannel } from "./smartOutreachPolicy.ts";

interface ReplyTurn {
  primary: ChannelReplyRequest["targetChannel"];
  incidentKey: string;
  directedAsset?: string;
  stopped: boolean;
  paired: boolean;
  sent?: boolean;
  next?: () => Promise<OutboundDispatchResult>;
  timer?: ReturnType<typeof setTimeout>;
}

/** Reserve before invoking adapters: even parallel tool calls cannot race past the first send. */
export class ReplyEscalation {
  private readonly turns = new Map<string, ReplyTurn>();

  stop(key?: string) {
    for (const [topic, state] of this.turns) {
      if (key && topic !== key && state.incidentKey !== key) continue;
      state.stopped = true;
      clearTimeout(state.timer);
      state.next = undefined;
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
    if (!topic || !isPairedChannel(request.targetChannel) || request.chatType !== "dm") return dispatch();
    const key = request.userExplicitDualChannel ? JSON.stringify([topic, request.targetChannel]) : topic;
    const directedAsset = request.ownerDirectedSplitMedia && request.media?.length === 1 ? request.media[0]?.assetId : undefined;
    const prior = this.turns.get(key);
    if (prior) {
      if (prior.stopped || prior.primary === request.targetChannel || prior.paired) return suppress("已回复或已安排，不重复发送");
      prior.paired = true;
      // Distinct, explicitly routed media are separate deliveries, not a reminder retry.
      if (directedAsset && prior.directedAsset && prior.directedAsset !== directedAsset) return dispatch();
      if (prior.sent === false) return dispatch();
      prior.next = dispatch;
      if (prior.sent) this.schedule(prior, delay);
      return suppress("已安排未回复时改用备用渠道，任意端回复即取消");
    }
    const state: ReplyTurn = { directedAsset, primary: request.targetChannel, incidentKey, stopped: false, paired: false };
    this.turns.set(key, state);
    if (this.turns.size > OUTBOUND_LEDGER_MAX_ENTRIES) {
      const oldest = this.turns.keys().next().value!;
      this.stop(oldest);
      this.turns.delete(oldest);
    }
    const result = await dispatch();
    state.sent = result.status === "sent";
    if (!state.stopped && state.next) {
      if (state.sent) this.schedule(state, delay);
      else await this.fire(state);
    }
    return result;
  }

  private schedule(state: ReplyTurn, delay?: number) {
    state.timer = setTimeout(() => { void this.fire(state); }, awayDelay(delay));
    state.timer.unref?.();
  }

  private async fire(state: ReplyTurn) {
    const send = state.next;
    state.next = undefined;
    if (!state.stopped) await send?.();
  }
}
