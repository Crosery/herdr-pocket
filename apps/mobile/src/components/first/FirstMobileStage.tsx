import { useEffect, useRef, useState, useSyncExternalStore, type ComponentRef, type ReactNode } from "react";
import {
  Animated, AppState, BackHandler, Easing, Image, Keyboard, Pressable, ScrollView,
  StyleSheet, Text, TextInput, View, useWindowDimensions,
} from "react-native";
import { LinearGradient } from "expo-linear-gradient";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { useIsFocused } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  FIRST_NOTE_FIELDS, FIRST_NOTE_LABELS, firstGreeting,
  type FirstConversation, type FirstScene, type FirstTranscriptEntry,
} from "@herdr-pocket/protocol";
import { usePalette } from "../../theme/theme";
import { fonts } from "../../theme/tokens";
import { POCKET_MOTION_MS, useReducedMotionFlag } from "../../theme/pocketMotion";
import { MobileLivingCompanion } from "../MobileLivingCompanion";
import { PocketKeyboardAvoidingView } from "../PocketKeyboardAvoidingView";
import { PocketButton, PocketInput, type PocketIcon } from "../pocket";

// Same ink as the desktop welcome. The surface remains neutral in both themes.
const tone=(dark:boolean)=>dark
  ? {ink:"#f5acc0",sheet:"#232226",paper:"#161518",wash:"#30232b"}
  : {ink:"#a9325d",sheet:"#ffffff",paper:"#fcfaf8",wash:"#fbf1f3"};

type Actions = { act: FirstConversation["dispatch"]; scene: FirstScene };
type Props = { session: FirstConversation; paired: boolean; onExit(): void; connection: ReactNode; officialAuth?: ReactNode };
type Tap = { label: string; icon: PocketIcon; disabled?: boolean; raised?: boolean; onPress(): void };

function Tool({ label, icon, disabled, raised, onPress, show }: Tap & {show?:boolean}) {
  const p = usePalette();
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled: !!disabled }}
      disabled={disabled} onPress={onPress} style={({pressed})=>[show?s.toolText:s.tool, {
        backgroundColor: raised ? (disabled ? p.surface3 : tone(p.dark).ink) : pressed ? p.surface3 : "transparent",
        opacity: pressed ? 0.72 : 1,
      }]}>
      <MaterialCommunityIcons name={icon} size={raised ? 24 : 21}
        color={raised && !disabled ? tone(p.dark).paper : raised ? tone(p.dark).ink : p.muted}/>
      {show && <Text style={[s.chipText,{color:p.ink}]}>{label}</Text>}
    </Pressable>
  );
}

function Notes({ scene, act }: Actions) {
  const p = usePalette();
  const panel=scene.panel;
  if (panel?.kind!=="notes" && panel?.kind!=="proposal") return null;
  const proposal=panel.kind==="proposal";
  return (
    <View style={s.stack} testID="first-note">
      <Text style={[s.label,{color:p.ink}]}>{proposal ? "这样记，好吗？" : "我的笔记"}</Text>
      <Text style={[s.hint,{color:p.muted}]}>只留在这台设备，随时可以改。不会自动发给模型。</Text>
      {FIRST_NOTE_FIELDS.filter(key=>!proposal || panel.fields[key]!==undefined).map(key=>(
        <View key={key} style={s.field}>
          <Text style={[s.hint,{color:p.ink}]}>{FIRST_NOTE_LABELS[key]}</Text>
          <PocketInput accessibilityLabel={FIRST_NOTE_LABELS[key]} placeholder="先留白也好"
            value={panel.fields[key] ?? ""} autoComplete="off" autoCorrect={false} editable={!scene.busy}
            onChangeText={value=>void act({type:"edit",field:key,value})}/>
        </View>
      ))}
      <View style={s.line}>
        <PocketButton disabled={!!scene.busy || scene.readOnly} loading={scene.busy==="save"}
          onPress={()=>void act({type:"save"})}>记在本机</PocketButton>
        {proposal
          ? <PocketButton variant="text" disabled={!!scene.busy} onPress={()=>void act({type:"once"})}>只在这次用</PocketButton>
          : !!Object.keys(scene.profile.facts).length &&
            <PocketButton variant="text" disabled={!!scene.busy || scene.readOnly} onPress={()=>void act({type:"clear"})}>清空笔记</PocketButton>}
      </View>
    </View>
  );
}

function Entry({row,act,scene}:Actions & {row:FirstTranscriptEntry}) {
  const p=usePalette();
  if (row.kind==="text") return (
    <Text selectable style={[s.message,{color:p.ink}, row.from==="me" && [s.mine,{backgroundColor:p.surface3}]]}>{row.body}</Text>
  );
  if (row.kind==="list") {
    const count=row.items.filter(x=>x.done).length;
    return (
      <View style={s.field}>
        <Text style={[s.label,{color:p.ink}]}>{count===row.items.length ? "都做好了。" : "这次的清单"}  {count} / {row.items.length}</Text>
        {row.items.map((item,i)=>(
          <Pressable key={i} accessibilityLabel={item.text} accessibilityRole="checkbox"
            accessibilityState={{checked:item.done,disabled:!!scene.busy}} disabled={!!scene.busy}
            onPress={()=>void act({type:"check",id:row.id,row:i})}
            style={({pressed})=>[s.check,pressed&&{backgroundColor:p.surface3}]}>
            <MaterialCommunityIcons size={23} name={item.done?"checkbox-marked-circle":"checkbox-blank-circle-outline"}
              color={item.done ? tone(p.dark).ink : p.muted}/>
            <Text style={[s.message,s.stretch,{color:item.done?p.muted:p.ink},item.done&&s.done]}>{item.text}</Text>
          </Pressable>
        ))}
      </View>
    );
  }
  return (
    <View style={s.line}>
      <MaterialCommunityIcons name="check" color={p.accentText} size={18}/>
      <Text accessibilityLiveRegion="polite" style={[s.hint,{color:p.accentText}]}>{row.body}</Text>
      {scene.undo?.revision===row.revision && <>
        <PocketButton variant="text" disabled={!!scene.busy || !!scene.panel} onPress={()=>void act({type:"notes"})}>修改</PocketButton>
        <PocketButton variant="text" disabled={!!scene.busy || !!scene.panel}
          onPress={()=>void act({type:"undo",revision:row.revision})}>撤销</PocketButton>
      </>}
    </View>
  );
}

// Only the portrait moves. Press targets are anchored from the first painted frame.
function Greeting({scene,compact,initial}:{scene:FirstScene;compact:boolean;initial:boolean}) {
  const p=usePalette();
  const [headline,subtitle]=firstGreeting(scene);
  const reduced=useReducedMotionFlag();
  const focused=useIsFocused();
  const [active,setActive]=useState(()=>AppState.currentState==="active");
  const [arrival]=useState(()=>new Animated.Value(1));
  const greeted=useRef(!initial || !active || !focused);
  useEffect(()=>{
    const sub=AppState.addEventListener("change",state=>setActive(state==="active"));
    return ()=>sub.remove();
  },[]);
  useEffect(()=>{
    if (compact || !active || !focused) greeted.current=true;
    if (reduced || greeted.current) return;
    greeted.current=true;
    arrival.setValue(0);
    const motion=Animated.timing(arrival,{ toValue:1, duration:POCKET_MOTION_MS.morph*2,
      useNativeDriver:true,easing:Easing.out(Easing.cubic) });
    motion.start();
    return ()=>{motion.stop();arrival.setValue(1)};
  },[active,arrival,compact,focused,reduced]);
  const last=scene.log.at(-1);
  const happy=last?.kind==="receipt" || (last?.kind==="list" && last.items.every(x=>x.done));
  return (
    <View style={compact?s.shortHello:s.hello}>
      <Animated.View accessible={false} importantForAccessibility="no-hide-descendants" style={{
        transform:[
          {translateY:arrival.interpolate({inputRange:[0,1],outputRange:[12,0]})},
          {scale:arrival.interpolate({inputRange:[0,.68,1],outputRange:[.85,1.035,1]})},
        ],
      }}>
        <MobileLivingCompanion size={compact?42:88} staticOnly={reduced || !focused || !active}
          accessibilityLabel="助理" mood={scene.busy==="send"?"thinking":happy?"happy":compact?"idle":"greeting"}
          busy={scene.busy==="send"}/>
      </Animated.View>
      <View style={compact?s.shortWords:s.words}>
        <Text accessibilityRole="header" style={[compact?s.label:s.title,{color:p.ink}]}>{headline}</Text>
        <Text style={[s.message, {color:p.muted, textAlign:compact?"left":"center"}]}>{subtitle}</Text>
      </View>
    </View>
  );
}

export function FirstMobileStage({session,paired,onExit,connection,officialAuth}:Props) {
  const p=usePalette();
  const insets=useSafeAreaInsets();
  const {fontScale,width,height}=useWindowDimensions();
  const scene=useSyncExternalStore(session.subscribe,session.snapshot);
  const act=session.dispatch;
  const scroll=useRef<ComponentRef<typeof ScrollView>>(null);
  const anchor=useRef(0);
  const [initial]=useState(()=>!scene.input && scene.profile.intro==="new");
  const [keyboard,setKeyboard]=useState(()=>Keyboard.isVisible());
  const panel=scene.panel?.kind;
  const edit=!!panel && panel!=="route";
  const compact=!!scene.log.length || !!panel || keyboard || height<width;
  const focused=useIsFocused();
  const large=width/fontScale<310;
  const palette=tone(p.dark);
  const back=()=>{Keyboard.dismiss();void act({type:"back"})};
  const latest=scene.log.at(-1);
  const lastId=latest?.id;
  const lastKind=latest?.kind;
  useEffect(()=>{
    const a=Keyboard.addListener("keyboardDidShow",()=>setKeyboard(true));
    const b=Keyboard.addListener("keyboardDidHide",()=>setKeyboard(false));
    return ()=>{a.remove();b.remove()};
  },[]);
  useEffect(()=>{
    if(!panel || !focused) return;
    const sub=BackHandler.addEventListener("hardwareBackPress",()=>{
      if(!scene.busy) {Keyboard.dismiss();void act({type:"back"})}
      return true;
    });
    return ()=>sub.remove();
  },[act,focused,panel,scene.busy]);
  useEffect(()=>{
    // No scroll on keystrokes or a checklist toggle, only when entering a new turn.
    if (!panel && lastId===undefined) return;
    const ticket=requestAnimationFrame(()=>{
      if (edit || lastKind==="list" && !panel) scroll.current?.scrollTo({y:anchor.current,animated:false});
      else scroll.current?.scrollToEnd({animated:false});
    });
    return ()=>cancelAnimationFrame(ticket);
  },[edit,lastId,lastKind,panel,scene.hint]);
  const note=()=>void act({type:"notes"});
  const connect=()=>{Keyboard.dismiss();void act({type:"pair"})};
  const topic=paired?"接入模型":"连电脑";
  const exit=paired?"进入对话":"直接连接";
  return (
    <LinearGradient testID="first-stage" colors={[palette.paper,palette.paper,palette.wash]} style={[s.fill,{backgroundColor:palette.paper,paddingTop:insets.top,paddingLeft:insets.left,paddingRight:insets.right}]}>
      <View style={s.bar}>
        <Image source={require("../../../assets/brand/logo.png")} style={s.mark} accessible={false}/>
        {(!large||panel||width>=360) && <Text numberOfLines={1} maxFontSizeMultiplier={1.2} style={[s.brand,{color:p.ink}]}>Atmamis</Text>}
        <View style={s.fill}/>
        {panel ? <PocketButton variant="text" icon="arrow-left" onPress={back} disabled={!!scene.busy}>返回</PocketButton> :
          <>
            <Tool label="我的笔记" icon="notebook-edit-outline" onPress={note} disabled={!!scene.busy}/>
            <Pressable accessible accessibilityRole="button" accessibilityLabel={exit} disabled={!!scene.busy}
              onPress={onExit} style={({pressed})=>[s.exit,pressed&&{opacity:.7}]}>
              <Text style={[s.chipText,{color:p.ink}]}>{exit}</Text>
              <MaterialCommunityIcons name="arrow-right" size={17} color={p.ink}/>
            </Pressable>
          </>}
      </View>
      <PocketKeyboardAvoidingView style={s.fill}>
        <ScrollView ref={scroll} style={s.fill} contentContainerStyle={[s.scroll,!compact && s.center]}
          keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag">
          <Greeting scene={scene} compact={compact} initial={initial}/>
          {scene.log.map(row=>(
            <View key={row.id} onLayout={ev=>{if (row===latest && !edit) anchor.current=ev.nativeEvent.layout.y}}>
              <Entry scene={scene} act={act} row={row}/>
            </View>
          ))}
          {panel==="route" && (
            <View style={s.field}>
              <Text style={[s.message,{color:p.ink}]}>{paired ? "这件事需要用到模型。" : "这件事需要连上电脑。"}草稿留在这里，不会自动发送。</Text>
              <PocketButton variant="text" icon={paired?"power-plug-outline":"monitor"} onPress={connect}>{topic}</PocketButton>
            </View>
          )}
          {edit && (
            <View onLayout={ev=>{anchor.current=ev.nativeEvent.layout.y}}>
              {panel==="pair"
                ? (officialAuth ? <View style={s.stack}>{connection}{officialAuth}</View> : connection)
                : <Notes scene={scene} act={act}/>}
            </View>
          )}
          {scene.hint && <Text accessibilityLiveRegion="polite" style={[s.hint,{color:p.accentText}]}>{scene.hint}</Text>}
        </ScrollView>
        {!edit && <View style={[s.chin,{paddingBottom:keyboard?8:Math.max(insets.bottom,14)}]}>
          <View style={[s.card,{backgroundColor:palette.sheet,borderColor:p.divider,shadowColor:p.dark?"#000000":"#6d374a"}]}>
            <TextInput placeholderTextColor={p.muted} accessibilityLabel="和助理说话" testID="first-input" placeholder="说说你想做的事…"
              autoComplete="off" multiline
              textAlignVertical="top" value={scene.input} editable={!scene.busy}
              onChangeText={value=>void act({type:"type",value})}
              style={[s.input,{maxHeight:Math.max(80,height*.23),color:p.ink}]}/>
            <View style={s.toolbar}>
              <Tool show={!large} icon="format-list-checks" label="列清单" disabled={!!scene.busy}
                onPress={()=>void act({type:"sample"})}/>
              {!scene.ready && panel!=="route" && <Tool show={width/fontScale>=205} icon={paired?"power-plug-outline":"monitor"} label={topic}
                disabled={!!scene.busy} onPress={connect}/>}
              <View style={s.fill}/>
              <Tool label={scene.busy==="send"?"正在发送":"发送"} raised icon="arrow-up" disabled={!!scene.busy || !scene.input.trim()}
                onPress={()=>{Keyboard.dismiss();void act({type:"submit"})}}/>
            </View>
          </View>
          {!keyboard && <Text style={[s.foot,{color:p.muted}]}>{scene.ready?"已连接 · 只发送这句话":"本机模式 · 可以列清单、记偏好"}</Text>}
        </View>}
      </PocketKeyboardAvoidingView>
    </LinearGradient>
  );
}

const s=StyleSheet.create({
  fill:{flex:1,minHeight:0},
  bar:{flexDirection:"row",alignItems:"center",minHeight:56,paddingHorizontal:14,gap:4},
  mark:{width:30,height:30,resizeMode:"contain",borderRadius:15},
  brand:{fontSize:19,letterSpacing:-.65,fontFamily:fonts.bodyBold,flexShrink:1},
  tool:{width:48,height:48,borderRadius:24,alignItems:"center",justifyContent:"center"},
  scroll:{flexGrow:1,paddingHorizontal:21,paddingTop:22,paddingBottom:38,gap:22,width:"100%",alignSelf:"center",maxWidth:690},
  center:{justifyContent:"center"},
  hello:{alignItems:"center",gap:18,paddingBottom:32},
  shortHello:{flexDirection:"row",gap:12,alignItems:"flex-start"},
  shortWords:{flex:1,gap:4},
  words:{gap:10,alignItems:"center",maxWidth:350},
  title:{fontSize:34,letterSpacing:-1,lineHeight:45,textAlign:"center",fontFamily:fonts.bodyBold},
  label:{fontSize:18,lineHeight:26,fontFamily:fonts.bodyBold},
  message:{fontSize:16,lineHeight:25,fontFamily:fonts.body},
  hint:{fontSize:14,lineHeight:22,fontFamily:fonts.body},
  mine:{alignSelf:"flex-end",paddingHorizontal:15,paddingVertical:10,borderRadius:18,borderBottomRightRadius:5,maxWidth:"82%"},
  line:{flexDirection:"row",alignItems:"center",gap:6,flexWrap:"wrap"},
  field:{gap:8},
  stack:{gap:15},
  check:{minHeight:48,alignItems:"center",flexDirection:"row",gap:12,paddingVertical:6},
  stretch:{flex:1},done:{textDecorationLine:"line-through"},
  toolText:{minHeight:46,paddingHorizontal:9,flexDirection:"row",alignItems:"center",gap:6,borderRadius:16},
  exit:{minHeight:46,paddingHorizontal:4,flexDirection:"row",alignItems:"center",gap:4},
  chipText:{fontSize:14,fontFamily:fonts.bodySemi},
  chin:{width:"100%",maxWidth:690,alignSelf:"center",paddingHorizontal:14,gap:9},
  card:{borderRadius:24,padding:9,borderWidth:StyleSheet.hairlineWidth,
    shadowOffset:{width:0,height:6},shadowOpacity:.09,shadowRadius:16,elevation:3},
  input:{fontFamily:fonts.body,fontSize:16,lineHeight:24,paddingHorizontal:10,paddingVertical:9,minHeight:48},
  toolbar:{flexDirection:"row",alignItems:"center",marginTop:4},
  foot:{textAlign:"center",fontSize:12,lineHeight:18,fontFamily:fonts.body},
});
