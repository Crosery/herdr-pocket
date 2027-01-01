import assert from "node:assert/strict";
import test from "node:test";
import { createInteractiveReactHost, createVirtualReactHostSource, createVirtualJsxRuntimeSource,
  findNodes, installMobileTsxHooks } from "./_tsxRenderHelper.mjs";
import { BOT_AVATAR_IDS } from "../../../packages/protocol/src/index.ts";

const host = createInteractiveReactHost();
const ns = "assistant-conversations";
const rows = BOT_AVATAR_IDS.map((avatarId, index) => ({
  bot:{ projectId:"project-"+avatarId, name:avatarId, avatarId, updatedAt:BOT_AVATAR_IDS.length-index },
}));
const scope = {host,projects: rows,active:"main",deleted:new Set<string>(),rooms:[] as object[],visit:0};
Object.assign(globalThis,{[ns]:scope});
const state = "const state = globalThis['"+ns+"'];";
installMobileTsxHooks({namespace:ns, stubs:{
  react:createVirtualReactHostSource(ns+"-host"),
  "react/jsx-runtime":createVirtualJsxRuntimeSource(),
  "react-native":'export const View="View",ScrollView="ScrollView",TextInput="TextInput",Image="Image",Pressable="Pressable",StyleSheet={create:s=>s};',
  "react-native-paper":'export const Text="Text";',
  "@expo/vector-icons":'export const MaterialCommunityIcons="Icon";',
  "../../theme/pocketMotion":"export const useReducedMotionFlag=()=>true;",
  "./MobileHudChrome":"export const PerforatedTicketHeader=null,TacticalHardFrame=null,TelemetryStamp=null,resolveRadioHudPalette=()=>({});",
  "../../theme/tokens":"export const space={},radius={},fonts={};",
  "../theme/tokens":"export const space={},radius={},fonts={};",
  "../../lib/mobileProjectBotClient":state+'export const useMobileProjectBots = fn=>fn({overview:state});',
  "../../lib/mobileDeletionTombstones":state+'export const isMobileProjectBotDeleted = id=>state.deleted.has(id);',
  "../../lib/mobileBotCollaborationClient":state+
    'export const useMobileBotCollaboration=fn=>fn(state);useMobileBotCollaboration.getState=()=>({roomVisit:()=>state.visit,setActiveRoomId:id=>{state.active=id??"main";state.visit++}});'+
    'export async function openDirectMobileBotRoom(id){state.active=id;state.visit++;}',
}});
Object.assign(globalThis,{[ns+"-host"]:host});
const {AssistantConversationStrip} = await import("../src/components/experimental/AssistantConversationStrip.tsx");
const render = (more=()=>{}) => host.render(AssistantConversationStrip as unknown as (p:Record<string,unknown>)=>unknown,
  {palette:{},name:"主助理",active:scope.active,renderMain:()=>null,onMore:more,onError:(error:string)=>{throw new Error(error)}});
const ids = (tree: ReturnType<typeof render>) => findNodes(tree,n=>n.tag==="Pressable").map(n=>n.props.testID);
function tap(tree:ReturnType<typeof render>,id:string) {
  const hits=findNodes(tree,n=>n.props.testID==="assistant-conversation-"+id);
  assert.equal(hits.length,1);
  (hits[0]!.props.onPress as ()=>void)();
}

test("单助理不增加入口，多助理直达、选中、回程、未读、删除与溢出名录",async () => {
  scope.projects=[];
  assert.deepEqual(ids(render()),[]);
  scope.projects=rows;
  const id=rows[0]!.bot.projectId;
  scope.rooms=[{kind:"direct",directBotId:id,unreadCount:1},{kind:"group",directBotId:id,unreadCount:1}];
  let opens=0;
  const home=render(()=>opens++);
  assert.equal(findNodes(home,n=>String(n.props.accessibilityLabel).endsWith("未读 1")).length,1);
  tap(home,"more");
  assert.equal(opens,1);
  tap(home,id);
  await Promise.resolve();
  assert.equal(scope.active,id);
  const direct=render();
  assert.deepEqual(ids(direct),ids(home),"switching does not move neighbouring controls");
  const selected=findNodes(direct,n=>(n.props.accessibilityState as {selected?:boolean})?.selected===true);
  assert.equal(selected[0]?.props.testID,"assistant-conversation-"+id);
  tap(direct,"main");
  await Promise.resolve();
  assert.equal(scope.active,"main");
  scope.deleted.add(id);
  assert.ok(!ids(render()).includes("assistant-conversation-"+id));
  for(const {bot} of rows.slice(1)) {
    scope.active=bot.projectId;
    const tree=render();
    assert.ok(ids(tree).includes("assistant-conversation-"+bot.projectId));
    assert.ok(ids(tree).includes("assistant-conversation-main"));
    assert.equal(findNodes(tree,n=>n.tag==="Image").length,ids(tree).filter(key=>key!=="assistant-conversation-main" && key!=="assistant-conversation-more").length,"one poster per visible specialist");
  }
});
