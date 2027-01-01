import { memo, useEffect, useRef, useState, type ReactNode } from "react";
import * as Native from "react-native";
import { Text } from "react-native-paper";
import type { ProjectBotRecord } from "@herdr-pocket/protocol";
import { openDirectMobileBotRoom, useMobileBotCollaboration } from "../../lib/mobileBotCollaborationClient";
import { useMobileProjectBots } from "../../lib/mobileProjectBotClient";
import { isMobileProjectBotDeleted } from "../../lib/mobileDeletionTombstones";
import { fonts, radius, space, type Palette } from "../../theme/tokens";
import { buildMobilePartyRailSlots, type MobilePartyMember } from "./MobileAssistantPartyRail";

import { ProjectPortrait } from "../ProjectPortrait";

export async function selectConversation(botId: string, onError: (msg:string) => void, roomId?: string) {
  if (botId === "main") {
    useMobileBotCollaboration.getState().setActiveRoomId(null); // also invalidates pending opens
    return;
  }
  if (isMobileProjectBotDeleted(botId)) return;
  const request = openDirectMobileBotRoom(botId, roomId ? { roomId } : undefined);
  const visit = useMobileBotCollaboration.getState().roomVisit();
  try { await request; }
  catch {
    if (visit === useMobileBotCollaboration.getState().roomVisit() && !isMobileProjectBotDeleted(botId)) {
      onError("暂时无法打开这位助理的对话，请重试");
    }
  }
}

// Conversations are distinct from the assistant's social phone. The latter stays a single entry.
export const AssistantConversationStrip = memo(function AssistantConversationStrip({
  palette:p, name, active, renderMain, onMore, onError,
}: {
  palette:Palette; name:string; active:string; renderMain:(size:number)=>ReactNode;
  onMore:()=>void; onError:(msg:string)=>void;
}) {
  const projects = useMobileProjectBots(s=>s.overview?.projects);
  const rooms = useMobileBotCollaboration(s=>s.rooms);
  const [opening,setOpening] = useState<string | null>(null);
  const generation = useRef(0);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; generation.current += 1; };
  }, []);
  const pending = opening && opening !== active ? opening : null;
  const bots = new Map<string,ProjectBotRecord>();
  const unread = new Map<string,number>();
  for (const room of rooms) {
    if (room.kind !== "direct" || !room.directBotId || !room.unreadCount) continue;
    unread.set(room.directBotId,(unread.get(room.directBotId) ?? 0) + room.unreadCount);
  }
  const members: MobilePartyMember[] = [{id:"main",name,role:"主助理",isMain:true,pinned:true,
    unreadCount:0,status:"idle",lastActiveAt:0}];
  for (const {bot,latestUpdatedAt} of projects ?? []) {
    const id = bot.projectId;
    if (!id || id === "main" || bots.has(id) || isMobileProjectBotDeleted(id)) continue;
    bots.set(id,bot);
    members.push({id,name:bot.name,role:"协作助理",unreadCount:unread.get(id) ?? 0,
      status:"idle",lastActiveAt:latestUpdatedAt ?? bot.updatedAt});
  }
  if (!bots.size) return null;
  // Keep neighbours under the same fingers. Only promote an off-strip selection.
  const plan = buildMobilePartyRailSlots(members);
  const { visible, overflowCount, overflowUnreadCount } = plan.visible.some(m => m.id === active)
    ? plan : buildMobilePartyRailSlots(members,active);
  const select = async (id:string) => {
    if (id === pending || (id === active && !pending)) return;
    const key = ++generation.current;
    setOpening(id);
    try { await selectConversation(id, (msg) => { if (mounted.current && key === generation.current) onError(msg); }); }
    finally { if (mounted.current && key === generation.current) setOpening(null); }
  };
  return (
    <Native.View testID="assistant-conversations" style={styles.row}>
      {visible.map(member => {
        const selected = member.id === active;
        const isOpening = pending === member.id;
        const bot = bots.get(member.id);
        const badge = member.unreadCount > 0 ? "，未读 " + member.unreadCount : "";
        return <Native.Pressable key={member.id} testID={"assistant-conversation-" + member.id}
          accessibilityRole="button" accessibilityLabel={member.name+"，"+member.role+badge}
          accessibilityState={{selected,busy:isOpening}}
          onPress={()=>void select(member.id)}
          style={({pressed})=>[styles.item,{backgroundColor:pressed?p.surface3:selected?p.accentContainer:"transparent"}]}>
          <Native.View style={styles.frame}>
            {bot ? <ProjectPortrait bot={bot} palette={p} size={space.xxxl}/> : renderMain(space.xxxl)}
            {badge ? <Native.View style={[styles.dot,{backgroundColor:p.primary}]}/> : null}
          </Native.View>
          <Text numberOfLines={1} style={[styles.label,{color:selected?p.accentText:p.ink}]}>
            {isOpening ? "打开中" : member.name}
          </Text>
        </Native.Pressable>;
      })}
      {overflowCount > 0 ? <Native.Pressable testID="assistant-conversation-more" onPress={onMore}
        accessibilityLabel={"查看其他 "+overflowCount+" 位助理，未读 "+overflowUnreadCount} accessibilityRole="button" style={styles.item}>
        <Native.View style={styles.frame}><Text style={{color:p.ink}}>+{overflowCount}</Text></Native.View>
        <Text style={[styles.label,{color:p.muted}]}>全部</Text>
      </Native.Pressable> : null}
    </Native.View>
  );
});

const styles = Native.StyleSheet.create({
  row:{flexDirection:"row",gap:space.xs,marginTop:space.xs},
  item:{flex:1,minWidth:0,minHeight:44,alignItems:"center",justifyContent:"center",borderRadius:radius.md,paddingVertical:space.xs,gap:space.xxs},
  frame:{alignItems:"center",justifyContent:"center",width:space.xxxl,height:space.xxxl},
  dot:{position:"absolute",top:0,right:0,width:space.sm,height:space.sm,borderRadius:radius.pill},
  label:{fontFamily:fonts.bodySemi,fontSize:space.md,maxWidth:"100%"},
});
