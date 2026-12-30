import { createHash } from "node:crypto";
import { isPhoneConversationChannel, type Notice } from "@herdr-pocket/protocol";

/** Preserve the relay's existing opaque incident handles; never expose arbitrary IM-derived dedup strings. */
export function phoneIncidentKey(key:string) {
  if (/^incident:[a-zA-Z0-9_-]{1,80}$/.test(key)) return key;
  return "phone-incident:" + createHash("sha256").update(key).digest("hex");
}

/** Only the internal Ack-Stop action belongs on the activity feed. No IM content, identity or links. */
export function phoneActivityNotice(notice:Notice): Notice | undefined {
  if (!isPhoneConversationChannel(notice.origin?.channel)) return notice;
  if (notice.origin?.direction !== "outbound_reachout" || !notice.incidentKey || notice.triageTier !== 2) return;
  const incidentKey = phoneIncidentKey(notice.incidentKey);
  return {
    id:notice.id, ts:notice.ts, kind:"blocked", verdict:"decide", urgent:true, triageTier:2,
    presentation:"inline_prose", title:"手机有一项待确认事项", body:"请打开随身手机查看并处理。",
    origin:{channel:"system",chatType:"system",direction:"outbound_reachout"},
    incidentKey, acknowledged:Boolean(notice.acknowledged),
    actions:[{id:"ack",kind:"ack",label:"知道了",targetId:incidentKey,primary:true}],
  };
}
