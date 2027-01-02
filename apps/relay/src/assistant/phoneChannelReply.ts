/** Shared outbound gate for explicit IM tools. A ChatUI turn additionally requires an authenticated phone route. */
import { randomUUID } from "node:crypto";
import { ASSISTANT_MEDIA_ASSET_ID_RE, channelDisplayLabel, type AssistantOrigin, type SocialPhoneActivityEvent, type SocialPhoneChannel } from "@herdr-pocket/protocol";
import { CHANNEL_REPLY_TOOL_MAP } from "./channelTools.ts";
import { isStructuralGroupThreadId } from "./outboundFormatters.ts";
import type { OutboundMediaAttachment, SingleOutboundGateway } from "./outboundGateway.ts";
import type { PhoneAppTurn } from "./phoneAppTools.ts";
import type { AssistantPluginRuntime } from "./pluginRuntime.ts";
import type { OwnerDeliveryIntent } from "./smartOutreachPolicy.ts";

export type SocialActivitySink = (event: Pick<SocialPhoneActivityEvent,
  "turnId" | "channel" | "threadId" | "phase" | "targetLabel" | "detail"
> & { opId?: string }) => void;

type ReplyTurn = {
  appPhone?: PhoneAppTurn;
  origin?: AssistantOrigin;
  senderRole?: "owner" | "external" | "system";
  ownerDelivery?: OwnerDeliveryIntent;
  replyTurnId?: string;
};

function trim(raw:unknown) { return typeof raw === "string" ? raw.trim() : ""; }

function media(id: string, runtime?: AssistantPluginRuntime): OutboundMediaAttachment[] | undefined {
  if (!id) return;
  if (!ASSISTANT_MEDIA_ASSET_ID_RE.test(id)) throw new Error("无效的媒体资产 ID：" + id);
  const found = runtime?.mediaStore.readForDownload(id);
  if (!found) throw new Error("未找到媒体资产 " + id + "（可能已过期或尚未生成）");
  const r = found.record;
  return [{
    assetId:r.assetId, url:r.url, kind:r.kind, mimeType:r.mimeType, bytes:found.bytes, size:r.bytes, label:r.label,
    ...(r.caption ? {caption:r.caption} : {}), ...(r.tags.length ? {tags:[...r.tags]} : {}),
    ...(r.width ? {width:r.width} : {}), ...(r.height ? {height:r.height} : {}),
    ...(r.durationSec ? {durationSec:r.durationSec} : {}), ...(r.pluginId ? {pluginId:r.pluginId} : {}),
  }];
}

export async function executeChannelReply(
  name: string, input: Record<string,unknown>, turn: ReplyTurn, gateway: SingleOutboundGateway,
  emit?: SocialActivitySink, runtime?: AssistantPluginRuntime,
) {
  const text = trim(input.text);
  const asset = trim(input.mediaAssetId) || trim(input.assetId);
  if (!text && !asset) throw new Error(name+" 需要提供 text 或 mediaAssetId");
  const targetChannel:SocialPhoneChannel = name === CHANNEL_REPLY_TOOL_MAP.wechat ? "wechat"
    : name === CHANNEL_REPLY_TOOL_MAP.qq ? "qq" : name === CHANNEL_REPLY_TOOL_MAP.wecom ? "wecom"
      : name === CHANNEL_REPLY_TOOL_MAP.dingtalk ? "dingtalk" : "feishu";
  const managedPhone = Boolean(turn.appPhone?.managesChannel(targetChannel));
  const attachments = media(asset,runtime);
  // Feishu supports verified image upload + message receipt (`/open-apis/im/v1/images`);
  // other phone channels or non-image attachments fail closed rather than fabricating receipts.
  if (managedPhone && asset) {
    const supportsVerifiedFeishuImage = targetChannel === "feishu" && Boolean(attachments?.length) && attachments!.every((a) => a.kind === "image");
    if (!supportsVerifiedFeishuImage) throw new Error("该手机渠道暂不能核实媒体投递，未发送");
  }
  const origin = turn.origin?.channel === targetChannel ? turn.origin : undefined;
  const explicitRoom = trim(input.chatId) || trim(input.openId) || trim(input.threadId) || undefined;
  const route = managedPhone ? turn.appPhone!.route(targetChannel, name, input, explicitRoom) : undefined;
  const threadId = route ? route.targetRoomId : explicitRoom || origin?.threadId;
  const replyToMessageId = route ? route.replyToMessageId : trim(input.replyTo) || origin?.externalMessageId;
  // Structural groups cannot be downgraded by chatType=dm or isGroup=false.
  const group = isStructuralGroupThreadId(threadId) || name === CHANNEL_REPLY_TOOL_MAP.feishu_group
    || (route ? route.chatType !== "dm" : input.chatType === "group" || input.isGroup === true || origin?.chatType === "group");
  const chatType = group ? "group" : "dm";
  const label = channelDisplayLabel(targetChannel);
  const targetLabel = label + (route?.replyInThread ? "原话题" : group ? "群聊" : "私聊");
  const activity = {opId:"spop_"+randomUUID(), turnId:turn.replyTurnId,channel:targetChannel,
    threadId:route?.threadId ?? threadId ?? targetChannel,targetLabel};
  emit?.({...activity,phase:"sending"});
  const result = await gateway.sendChannelReply({
    turnId:turn.replyTurnId, userExplicitDualChannel:turn.ownerDelivery === "dual",
    ownerDirectedSplitMedia:turn.ownerDelivery === "split_media", targetChannel, chatType, threadId, replyToMessageId, text,
    ...(attachments ? {media:attachments} : {}), originChannel:route ? "app" : turn.origin?.channel,
    confirmed:route ? route.confirmed : turn.senderRole !== "external" && input.confirmed === true,
    ...(route ? {phoneTarget:{connectorId:route.connectorId, replyInThread:route.replyInThread, humanConfirmed:route.confirmed}} : {}),
  }).catch(error => {
    emit?.({...activity,phase:"unverified"});
    throw error;
  });
  if (result.status === "suppressed_dedup") {
    emit?.({...activity,phase:"unverified",detail:result.reason});
    return {out:result.reason!,step:"避免重复发送"};
  }
  if (result.status === "needs_confirm") {
    emit?.({...activity,phase:"pending_approval",detail:result.reason});
    return {out:"未发送："+result.reason+"。请先用一句自然话向主人确认，收到同意后再带 confirmed=true 调用。",step:"等待跨群发送确认"};
  }
  if (result.status !== "sent") {
    const unknown = result.reason === "delivery_unverified";
    emit?.({...activity,phase:unknown ? "unverified" : "failed",detail:route ? undefined : result.reason});
    if (unknown) return {out:label+"投递结果未确认，请在手机核对，未重复发送。",step:"投递结果未确认"};
    return {out:label+"回复未发出："+(route ? "未取得成功回执" : result.reason ?? "对应渠道适配器未就绪")+"。",step:label+"发送失败"};
  }
  if (route) {
    const phone = turn.appPhone!.context.phone;
    phone.store.recordMessage({
      assistantId:"main",channel:targetChannel,threadId:route.threadId,bindingId:route.bindingId,connectorId:route.connectorId,
      roomId:route.roomId,externalThreadId:route.externalThreadId,chatType:route.chatType,title:route.title,
      senderKind:"assistant",senderName:"主助理",text:result.mirroredItem?.text ?? text,
      externalMessageId:result.mirroredItem?.origin?.externalMessageId,replyToMessageId, deliveryState:"sent",statusTag:"助理回复",
    });
    emit?.({...activity,phase:"sent"});
    return {out:"已回复"+targetLabel+"。",step:"已回复"+label};
  }
  emit?.({...activity,phase:"sent"});
  const note = attachments?.[0] ? "（附带媒体资产 "+attachments[0].assetId+" · "+attachments[0].kind+"）" : "";
  return {out:"已通过唯一出站总闸发送至"+targetLabel+note+"并同步镜像至时间线。",step:"已回复"+label};
}
