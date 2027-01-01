import AsyncStorage from "@react-native-async-storage/async-storage";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Keyboard, Modal, Text, View } from "react-native";
import { mobileRouter as router } from "../../lib/routerReadiness";
import {
  FirstConversation, FirstDraftBridge, firstRunPath, firstRunStorageKey,
  saveFirstProfile, type FirstNoteStorage,
} from "@herdr-pocket/protocol";
import { useSettings } from "../../lib/store";
import { sendToAssistant, useAssistant } from "../../lib/assistant";
import { patchOnboardingLifecycle, useAssistantConfig } from "../../lib/assistantConfig";
import { completePairing, defaultDeviceName } from "../../lib/session";
import { getMobileOfficialRelayUrl } from "../../lib/mobileOfficialRelay";
import { parseMobilePairInput } from "../../lib/mobilePairInput";
import { usePalette } from "../../theme/theme";
import { MobileOfficialServerCard } from "../MobileOfficialServerCard";
import { PocketButton, PocketInput } from "../pocket";
import { FirstMobileStage } from "./FirstMobileStage";
import { FirstMobileEngine } from "./FirstMobileEngine";

const notebook: FirstNoteStorage = {
  get: key=>AsyncStorage.getItem(key),
  put: (key,value)=>AsyncStorage.setItem(key,value),
};
// This is a local route preference, never a device credential or a relay lifecycle.
const guestLeft = "pocket.first-conversation.local-closed";
const draft = new FirstDraftBridge();
function scope() {
  const { server,deviceId }=useSettings.getState();
  return firstRunStorageKey(server,deviceId);
}

function ConnectInline({session}:{session:FirstConversation}) {
  const p=usePalette();
  const lastServer=useSettings(s=>s.lastServer);
  const [invitation,edit]=useState("");
  const [serverAddr,setServerAddr]=useState(lastServer ?? "");
  const [showServerLogin,setShowServerLogin]=useState(Boolean(lastServer));
  const pending=session.snapshot().input.trim();
  const [problem,warn]=useState("");
  const [busy,setBusy]=useState(false);
  const latch=useRef(false);
  const parsedInvite=parseMobilePairInput(invitation);
  const officialRelayUrl=getMobileOfficialRelayUrl();
  const oauthServerUrl=parsedInvite?.webInvite ? "" : parsedInvite?.server ?? (serverAddr.trim() || officialRelayUrl || lastServer || "");
  const accept=async()=>{
    if(latch.current || useSettings.getState().server) return;
    const pair=parsedInvite;
    if (!pair?.server || !pair.code) return warn("请粘贴电脑上显示的完整邀请链接。");
    latch.current=true;
    setBusy(true);
    Keyboard.dismiss();
    const text=session.snapshot().input;
    try {
      await completePairing(pair.server,pair.code,defaultDeviceName());
      const key=scope();
      if (key && firstRunStorageKey(pair.server,useSettings.getState().deviceId)===key) {
        draft.deposit(key,text);
      }
      edit("");
      router.replace("/");
    } catch {
      latch.current=false;
      setBusy(false);
      warn("还没连上。请检查邀请是否过期，再试一次。");
    }
  };
  return (
    <View style={{gap:14}}>
      <Text style={{fontWeight:"600",fontSize:18,color:p.ink}}>连上你的电脑</Text>
      <Text style={{fontSize:15,lineHeight:23,color:p.muted}}>打开电脑上的配对码，用手机扫一扫。不会替你发送消息。</Text>
      {!!pending && <View style={{gap:6}}>
        <Text style={{color:p.muted}}>扫码将打开新页面。想带上这句，可以先长按复制。</Text>
        <Text selectable style={{color:p.ink}}>{pending}</Text>
      </View>}
      <PocketButton icon="qrcode-scan" disabled={busy} onPress={()=>router.push("/scan")}>扫码连接</PocketButton>
      <PocketInput accessibilityLabel="邀请链接" placeholder="或粘贴邀请链接" autoComplete="off"
        autoCorrect={false} autoCapitalize="none" secureTextEntry value={invitation} editable={!busy}
        onChangeText={v=>{edit(v);warn("")}}/>
      {problem ? <Text accessibilityRole="alert" style={{color:p.error}}>{problem}</Text> : null}
      <PocketButton variant="soft" disabled={!invitation.trim()} loading={busy} onPress={accept}>使用邀请链接连接</PocketButton>
      {!parsedInvite?.server ? (
        <PocketButton variant="text" icon="shield-account-outline" disabled={busy}
          onPress={()=>setShowServerLogin(v=>!v)}>
          {showServerLogin ? "收起服务器账号登录" : "使用服务器账号登录"}
        </PocketButton>
      ) : null}
      {showServerLogin && !parsedInvite?.server ? (
        <PocketInput icon="server-network" accessibilityLabel="服务器地址" placeholder="https://pocket.example.com"
          autoComplete="off" autoCorrect={false} autoCapitalize="none" keyboardType="url" mono
          value={serverAddr} editable={!busy} onChangeText={setServerAddr}/>
      ) : null}
      {oauthServerUrl ? (
        <MobileOfficialServerCard
          serverUrl={oauthServerUrl}
          compact
          onSignedIn={(oauthSession,enrolled)=>{
            if (!enrolled) return;
            const text=session.snapshot().input;
            const key=firstRunStorageKey(oauthSession.serverUrl,enrolled.device.id);
            if (key && text) draft.deposit(key,text);
            Keyboard.dismiss();
            router.replace("/");
          }}
        />
      ) : null}
    </View>
  );
}

type ConversationProps = {
  paired: boolean; onExit(delivered:boolean):void;
};

function Chat({paired,onExit}: ConversationProps) {
  const key=scope();
  const [session,start]=useState<FirstConversation>();
  const ready=useAssistant(s=>paired && s.ready);
  const alive=useRef(true);
  const current=useCallback(()=>alive.current && !!key && scope()===key,[key]);
  const send=useCallback(async(text:string)=>{
    if (!current() || !useAssistant.getState().ready) throw Error("连接已改变");
    await sendToAssistant(text);
  },[current]);

  useLayoutEffect(()=>{
    alive.current=true;
    let cancelled=false;
    const create=async()=>{
      let raw:string|null;
      try {raw=key ? await notebook.get(key) : ""} catch {raw=""}
      if (cancelled || !current()) return;
      const first=new FirstConversation({
        current,
        save:(profile,rev)=>key?saveFirstProfile(notebook,key,current,profile,rev):Promise.resolve("unavailable"),
      },raw);
      if (key && draft.peek(key)) void first.dispatch({type:"type",value:draft.peek(key)});
      draft.clear();
      start(first);
    };
    void create();
    return ()=>{alive.current=false;cancelled=true};
  },[current,key,paired]);
  useLayoutEffect(()=>{session?.updateSender(ready ? send : undefined)},[ready,send,session]);
  useEffect(()=>session?.subscribe(()=>{
    if(session.snapshot().delivered && current()) onExit(true);
  }),[session,onExit,current]);
  if (!session) return null;
  return <FirstMobileStage session={session} paired={paired} onExit={()=>{
    if (!paired && key && !session.snapshot().delivered) draft.deposit(key, session.snapshot().input);
    onExit(false);
  }}
    connection={paired ? <FirstMobileEngine current={current}/> : <ConnectInline session={session}/>}/>;
}

type Original = {original:(reopen?:()=>void)=>ReactNode};
/** Keep the original route (including its OS clipboard read) unmounted until explicitly requested. */
export function LocalFirstMobileEntry({ original }:Original) {
  const previous=useSettings(s=>Boolean(s.lastServer || s.server || s.deviceId || s.assistantCustomName || s.tutorialStatus));
  const hydrated=useSettings(s=>s.hydrated);
  const [closed,setClosed]=useState<boolean>();
  const [manual,setManual]=useState(false);
  const fresh=firstRunPath({paired:false,explicitlyEnabled:true,previous})==="local";
  useEffect(()=>{
    if(!fresh || !hydrated) return;
    let live=true;
    void AsyncStorage.getItem(guestLeft).then(value=>{if(live)setClosed(!!value)},()=>{if(live)setClosed(true)});
    return ()=>{live=false};
  },[fresh,hydrated]);
  if(!hydrated || (fresh && closed===undefined)) return null;
  if(!fresh) return original();
  if(closed && !manual) return original(()=>setManual(true));
  return <Chat paired={false} onExit={()=>{
    Keyboard.dismiss();
    setManual(false);
    setClosed(true);
    void AsyncStorage.setItem(guestLeft,"1").catch(()=>{});
  }}/>;
}

export function PairedFirstMobileEntry({original}:Original) {
  const proof=useAssistantConfig(s=>s.config?.firstConversation);
  const loaded=useAssistant(s=>s.loaded);
  const stamp=useSettings(s=>firstRunStorageKey(s.server,s.deviceId));
  if(!proof) return original();
  if (!loaded || !stamp || proof!=="unnamed") return null;
  return <FreshAccount key={stamp} stamp={stamp}/>;
}

function FreshAccount({stamp}:{stamp:string}) {
  // Sample once after hydration. The sender's own optimistic item must not
  // unmount its form. This decision expires with the device identity.
  const [closed,close]=useState(()=>{
    const state=useAssistant.getState();
    return firstRunPath({paired:true, explicitlyEnabled:true, loaded:true, ready:state.ready,
      hasHistory:state.items.length>0,eligible:true})==="existing";
  });
  if(closed) return null;
  const leave=(done:boolean)=>{
    if(scope()!==stamp || closed)return;
    close(true);
    Keyboard.dismiss();
    void patchOnboardingLifecycle({status:done?"completed":"skipped"}).catch(()=>{});
  };
  return (
    <Modal visible statusBarTranslucent navigationBarTranslucent animationType="none" onRequestClose={()=>leave(false)}>
      <Chat key={stamp} paired onExit={leave}/>
    </Modal>
  );
}
