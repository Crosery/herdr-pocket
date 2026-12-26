/** Pure outreach decisions. Only trusted relay callers may opt into simultaneous delivery. */
import {
  URGENT_ESCALATION_ACTIVE_POCKET_DELAY_MS,
  URGENT_ESCALATION_AWAY_WAVE_DELAY_MS,
  type AssistantOriginChannel,
  type AssistantReachoutChannel as Channel,
  type OwnerActivitySnapshot,
} from "@herdr-pocket/protocol";

const SOCIAL_PRIORITY: readonly Channel[] = ["qq", "wechat", "feishu", "wecom", "dingtalk"];
export const isSocialChannel = (ch: Channel) => SOCIAL_PRIORITY.includes(ch);
export const isPairedChannel = (ch: Channel) => ch === "wechat" || ch === "qq";

export interface EscalationWave {
  delayMs: number;
  channels: Channel[];
}

export interface EscalationWavePlan {
  wave1Channels: Channel[];
  followupWaves: EscalationWave[];
  rationale: string;
}

export interface EscalationOptions {
  urgency: "normal" | "urgent";
  sourceChannel?: AssistantOriginChannel;
  boundChannels?: readonly Channel[];
  explicitChannels?: readonly Channel[];
  /** Connected owner bindings in user configuration order, independent of adapter registration order. */
  configuredChannels?: readonly Channel[];
  escalateBackup?: boolean;
  ownerActivity?: OwnerActivitySnapshot | null;
  activePocketDelayMs?: number;
  awayWaveDelayMs?: number;
  userExplicitDualChannel?: boolean;
}

export function awayDelay(ms?: number): number {
  return Number.isFinite(ms) && ms! > 0 ? Math.max(1, Math.round(ms!)) : URGENT_ESCALATION_AWAY_WAVE_DELAY_MS;
}

export function planEscalationWaves(opts: EscalationOptions): EscalationWavePlan {
  const pocket: Channel[] = ["phone_push", "desktop_notify"];
  const explicit = [...new Set(opts.explicitChannels)];
  const preferred = explicit.filter(isSocialChannel);
  const urgent = opts.urgency === "urgent";
  const wave1Channels = urgent || !explicit.length ? [...pocket] : [];
  for (const ch of explicit) {
    if (!isSocialChannel(ch) && !wave1Channels.includes(ch)) wave1Channels.push(ch);
  }
  const bound = new Set(opts.boundChannels);
  const configured = (opts.configuredChannels ?? []).filter(isPairedChannel);
  const ranked = [...new Set([...(opts.ownerActivity?.recentImChannelsByRecency ?? []), ...configured, ...SOCIAL_PRIORITY])]
    .filter(ch => isSocialChannel(ch) && bound.has(ch) && ch !== opts.sourceChannel);
  const active = urgent && opts.ownerActivity?.isActiveInPocket && !preferred.length;
  const backup = opts.escalateBackup !== false;
  const primary = preferred[0] ?? (backup && urgent ? ranked[0] : undefined);
  if (primary && !active) wave1Channels.push(primary);
  if (opts.userExplicitDualChannel && preferred.length > 1) wave1Channels.push(...preferred.slice(1));

  // Keep the paired IM next even when a third IM was more recently active.
  const pair: Channel | undefined = primary === "qq" ? "wechat" : primary === "wechat" ? "qq" : undefined;
  const candidates = [...new Set<Channel>([
    ...(primary ? [primary] : []),
    ...(pair && ranked.includes(pair) ? [pair] : []),
    ...(urgent ? ranked : []),
  ])].filter(ch => !wave1Channels.includes(ch));
  const delay = awayDelay(opts.awayWaveDelayMs);
  const followupWaves = backup ? candidates.map((ch, index) => ({
    channels: [ch],
    delayMs: active && index === 0
      ? Math.max(1, Math.round(opts.activePocketDelayMs ?? URGENT_ESCALATION_ACTIVE_POCKET_DELAY_MS))
      : delay,
  })) : [];
  const rationale = !urgent ? (explicit.length ? "normal_explicit_channels" : "normal_default_pocket_only")
    : !backup ? "urgent_no_backup_escalation"
    : preferred.length ? "urgent_explicit_plus_backup_waves"
    : active ? "urgent_active_in_pocket_wave1_first" : "urgent_away_staggered_im_waves";
  return { wave1Channels, followupWaves, rationale };
}

export function stripNegatedUrgency(text: string): string {
  // Strip only the negated clause. A separate real incident in the same message still counts.
  return text.replace(/(?:没有|没发现|不存在|无|未发现)\s*P[01](?:\s*(?:或|和|及|、|\/|与)\s*P[01])*(?:\s*问题)?|(?:暂时)?(?:不用|不需要|无需|不必|不需)\s*(?:你|您|本人)?\s*(?:来)?(?:拍板|介入|处理|确认|审批|决定)|正常推进|代码本身干净/gi, " ");
}

export function isBoilerplate(text?: string): boolean {
  const clean = text?.trim();
  return !clean || /^(?:已完成操作\s*)?(?:[（(]?自动切换至[^）)\n]+[）)]?)?[，,。\s]*(?:没有额外输出文字)?[。！.!\s]*$|^(?:停了|停下了|已完成操作|没有输出|无输出|OK|收到)[。！.!\s]*$/i.test(clean);
}

export class WakeOutreach {
  inspected: boolean;
  explicitOutreachDone = false;
  private pendingRead = false;

  // Concurrent calls in one model response cannot have seen one another's results.
  nextRound() {
    this.inspected ||= this.pendingRead;
  }
  constructor(...evidence: Array<string | undefined>) {
    this.inspected = evidence.some(value => !isBoilerplate(value));
  }
  observe(value?: string) {
    if (!isBoilerplate(value)) this.pendingRead = true;
  }
  inspectBeforeNotify(summary: string) {
    if (!this.inspected) throw new Error("尚未核实实际结果，请先用 read_agent 或 read_logs 查清事实再通知。");
    if (isBoilerplate(summary)) throw new Error("没有实质内容，不用通知。");
    if (this.explicitOutreachDone) throw new Error("本轮已安排通知，无需重复发送。");
    this.explicitOutreachDone = true;
  }
}

export type OwnerDeliveryIntent = "dual" | "split_media";

export function ownerRequestedBoth(text: string): boolean {
  return ownerDeliveryIntent(text) === "dual";
}

export function ownerDeliveryIntent(text: string): OwnerDeliveryIntent | undefined {
  // Only a direct imperative from the authenticated owner; never quoted, conditional or sequential instructions.
  const clean = text.trim();
  if (/[?？]|不要|不用|不许|不必|不能|别|禁止|无需|暂缓|没回|若|如果|假如|先发|再发|是否|能否|可以吗/.test(clean)) return;
  if (/^(?:请|麻烦)?(?:帮我)?(?:(?:把|将|画|做|制作|生成)[\p{L}\p{N} ]+?)?(?:同时)?(?:发给我|发到|发送到|发送|发)\s*(?:QQ\s*(?:和|与|、)\s*微信|微信\s*(?:和|与|、)\s*QQ)(?:[。！!]|[：:].+)?$/iu.test(clean)) return "dual";

  // Each clause must independently direct an object to named destinations.
  // "发微信，顺便看看 QQ" or "微信没回再发 QQ" isn't a second delivery order.
  const objects = new Map<string, string>();
  for (const clause of clean.replace(/[。！!]$/, "").split(/[，,；;]/)) {
    const match = /^(?:请|麻烦)?(?:帮我)?(?:把|将)([\p{L}\p{N} ]+?)(?:发给我|发到|发送到|发送|发)\s*((?:微信|QQ|飞书|钉钉|企业微信)(?:\s*[和与、]\s*(?:微信|QQ|飞书|钉钉|企业微信))*)$/iu.exec(clause.trim());
    if (!match) return;
    const object = match[1]!.trim();
    if (!object) return;
    for (const target of match[2]!.toUpperCase().split(/\s*[和与、]\s*/)) {
      if (objects.has(target)) return;
      objects.set(target, object);
    }
  }
  if (objects.has("QQ") && objects.has("微信") && objects.get("QQ") !== objects.get("微信")) return "split_media";
}

/** Advance synchronously only when every attempted external delivery actually failed. */
export async function sendFirstAvailable(
  targets: Channel[],
  waves: EscalationWave[],
  stopped: () => boolean,
  send: (channel: Channel) => Promise<{ ok: boolean; error?: string }>,
) {
  const externalDelivered: Channel[] = [];
  const failed: Array<{ channel: Channel; error: string }> = [];
  let current = targets;
  while (current.length && !stopped()) {
    for (const channel of current) {
      if (stopped()) break;
      const res = await send(channel);
      if (res.ok) externalDelivered.push(channel);
      else failed.push({ channel, error: res.error || "adapter_rejected" });
    }
    if (externalDelivered.length || !waves[0]?.channels.every(isSocialChannel)) break;
    current = waves.shift()!.channels;
  }
  return { externalDelivered, failed };
}
