import assert from "node:assert/strict";
import test from "node:test";
import {
  collectText, createInteractiveReactHost, createVirtualJsxRuntimeSource, createVirtualReactHostSource,
  findNodes, installMobileTsxHooks,
} from "./_tsxRenderHelper.mjs";

const host = createInteractiveReactHost();
const key = "__firstConversationHost";
const state = {
  reduced: true, width: 390, fontScale: 1, dark: false, starts: 0,
  devices: { one: {kind:"host",online:true,name:"书房",id:"one"} },
  fetch: async ():Promise<unknown>=>({}), writes: [] as unknown[],
};
Object.assign(globalThis,{ [key]:host, __firstPlatform:state });
const read = "const state=globalThis.__firstPlatform;";
const subscription = "()=>({remove(){}})";
installMobileTsxHooks({namespace:"first-chat",stubs:{
  "react":createVirtualReactHostSource(key), "react/jsx-runtime":createVirtualJsxRuntimeSource(),
  "react-native":read+`
    export const Pressable="Pressable", View="View", Image="Image", Text="Text", TextInput="TextInput", ScrollView="ScrollView";
    export const StyleSheet={create:s=>s}, Keyboard={dismiss(){},isVisible:()=>false,addListener:${subscription}};
    export const AppState={currentState:"active",addEventListener:${subscription}}, BackHandler={addEventListener:${subscription}};
    export const useWindowDimensions=()=>({...state,height:844});
    export const Animated={Value:class {setValue(){} interpolate(){return 1}},View:"Animated.View",
      timing:()=>({start(){state.starts++},stop(){}})}, Easing={cubic:x=>x,out:f=>f};
  `,
  "expo-linear-gradient":"export const LinearGradient='LinearGradient'",
  "expo-router":"export const useIsFocused=()=>true",
  "@expo/vector-icons":"export const MaterialCommunityIcons='Icon'",
  "react-native-safe-area-context":"export const useSafeAreaInsets=()=>({top:0,bottom:0,left:0,right:0})",
  "../../theme/theme":read+"export const usePalette=()=>({dark:state.dark})",
  "../../theme/tokens":"export const fonts={}",
  "../../theme/pocketMotion":read+"export const POCKET_MOTION_MS={},useReducedMotionFlag=()=>state.reduced",
  "../pocket":"export const PocketButton='Button',PocketInput='Input'",
  "../PocketKeyboardAvoidingView":"export const PocketKeyboardAvoidingView='KeyboardView'",
  "../MobileLivingCompanion":"export const MobileLivingCompanion='Companion'",
  "../../lib/store":read+"export const useLive=Object.assign(f=>f(state),{getState:()=>state})",
  "../../lib/assistant":"export const loadAssistant=async()=>{}",
  "../../lib/assistantConfig":read+`
    export const changeConfig=async patch=>{state.writes.push(patch)};
    export const useAssistantConfig={getState:()=>({config:{}})},fetchAcpHarnesses=(...args)=>state.fetch(...args);
  `,
}});
const { FirstConversation, FIRST_CHECKLIST_EXAMPLE } = await import("@herdr-pocket/protocol");
const { FirstMobileStage } = await import("../src/components/first/FirstMobileStage");
const { FirstMobileEngine } = await import("../src/components/first/FirstMobileEngine");

type Node = import("./_tsxRenderHelper.mjs").RenderedNode;
type Control = {disabled:boolean;onPress():void;onChangeText(value:string):void;value?:string;accessibilityState:{checked:boolean}};
function control(tree: Node[], name: string) {
  const matches=findNodes(tree,(node:Node)=>node.props.accessibilityLabel===name ||
    (node.tag==="Button" && collectText([node])===name));
  assert.equal(matches.length,1,name);
  return matches[0]!.props as Control;
}
const flush=()=>new Promise<void>(resolve=>setImmediate(resolve));

test("native first chat: working local checklist, names are optional, undo and genuine return to the unsent draft", async()=>{
  for (const dark of [false,true]) for(const [width,fontScale] of [[320,1.6],[390,1]] as const){
    host.reset();
    Object.assign(state,{dark,width,fontScale});
    let exit=0; const saves:string[]=[];
    const session=new FirstConversation({current:()=>true,save:async profile=>{saves.push(JSON.stringify(profile));return "saved"}},null);
    const render=():Node[]=>host.render(FirstMobileStage,{paired:false,session,connection:"连接表单",onExit:()=>{exit++}});
    const press=async(name:string)=>{const p=control(render(),name);assert.ok(!p.disabled,name);p.onPress();await flush()};
    const type=(value:string)=>control(render(),"和助理说话").onChangeText(value);
    assert.match(collectText(render()),/我还没有名字/);
    assert.equal(control(render(),"发送").disabled,true);
    assert.equal(findNodes(render(),(n:Node)=>n.tag==="Companion")[0]!.props.staticOnly,true);
    await press("列清单");
    assert.equal(control(render(),"和助理说话").value,FIRST_CHECKLIST_EXAMPLE);
    await press("发送");
    const checks=findNodes(render(),(n:Node)=>n.props.accessibilityRole==="checkbox");
    assert.ok(checks.length>1);
    for(const item of checks){
      const text=String(item.props.accessibilityLabel);
      assert.ok(text && collectText([item]).includes(text));
      await press(text);assert.equal(control(render(),text).accessibilityState.checked,true);
    }
    assert.match(collectText(render()),/都做好了/);
    type("我叫秋水，你叫星河。");
    await press("发送");
    assert.equal(saves.length,0);
    await press("记在本机");
    assert.equal(session.snapshot().profile.facts.callMe,"秋水");
    await press("撤销");
    assert.deepEqual(session.snapshot().profile.facts,{});
    const draft="看一下今天的改动";
    type(draft);await press("发送");await press("连电脑");
    assert.ok(collectText(render()).includes("连接表单"));
    await press("返回");
    assert.equal(control(render(),"和助理说话").value,draft);
    await session.dispatch({type:"back"}); await press("直接连接");assert.equal(exit,1);
  }
});

test("native engine picker rejects stale/error/foreign health; a click binds exactly one online host in ask mode",async()=>{
  host.reset();state.writes.length=0;
  const render=():Node[]=>host.render(FirstMobileEngine,{current:()=>true});
  const harnesses=[{id:"helper",label:"本地助手",available:true,probeStatus:"installed"}];
  const one={deviceId:"one",harnesses};
  const scan=async()=>{control(render(),"书房").onPress();await flush()};
  for(const response of [{...one,error:"offline"},{...one,deviceId:"other"}]){
    state.fetch=async()=>response;
    await scan();
    assert.ok(!collectText(render()).includes(harnesses[0]!.label));
  }
  state.fetch=async()=>one;
  await scan();const pick=control(render(),harnesses[0]!.label);
  state.devices.one.online=false;pick.onPress();await flush();assert.equal(state.writes.length,0);
  state.devices.one.online=true;await scan();
  const action=control(render(),harnesses[0]!.label).onPress;
  action();action();await flush();
  assert.equal(state.writes.length,1);
  assert.deepEqual(state.writes[0],{executionMode:"acp", autoFailover:false,
    acp:{deviceId:"one",harness:"helper",model:"",effort:"",fallbacks:[],fallbackToModel:false,permissionMode:"ask"}});
});
