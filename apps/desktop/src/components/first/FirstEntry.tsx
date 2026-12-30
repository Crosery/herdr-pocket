import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  FirstConversation, FirstDraftBridge, firstRunStorageKey, saveFirstProfile,
  type FirstNoteStorage, type PairResponse,
} from "@herdr-pocket/protocol";
import { ConnectRelayPanel } from "../ConnectRelayPanel";
import { assistantStore, patchOnboardingLifecycle, sendToAssistant } from "../../lib/assistant";
import { isH5Web } from "../../lib/bridge";
import { getActiveToken, setTutorialStatus } from "../../lib/relay";
import { settingsStore, updateSettings } from "../../lib/store";
import { FirstStage } from "./FirstStage";
import { MeetingEngine } from "./MeetingEngine";

const notebook: FirstNoteStorage = {
  get: key => window.localStorage.getItem(key),
  put: (key, value) => window.localStorage.setItem(key, value),
  exclusive: async (key, work) => navigator.locks ? await navigator.locks.request(key, work) : await work(),
};
const drafts = new FirstDraftBridge();
function owner() {
  const {server,deviceId} = settingsStore.get();
  return firstRunStorageKey(server || null,deviceId || null);
}
function readProfile(key: string | null) {
  try { return key ? window.localStorage.getItem(key) : ""; }
  catch { return ""; }
}
type Props = {
  paired: boolean;
  onPaired(res?:PairResponse): void;
  onLeave(): void;
};
export default function FirstEntry(props:Props) {
  const id = settingsStore.use(s=>s.deviceId);
  const srv = settingsStore.use(s=>s.server);
  return <FirstPage {...props} key={firstRunStorageKey(srv,id) ?? "unbound"}/>;
}

function FirstPage({paired,onPaired,onLeave}:Props) {
  const guestDraftScope = "__unbound__";
  const alive = useRef(true);
  const ready = assistantStore.use(s=>s.ready);
  const [session] = useState(()=>{
    const scope = owner();
    const token = getActiveToken();
    const current = ()=>alive.current && owner()===scope && getActiveToken()===token;
    const send = (text:string) => {
      if (!current() || !assistantStore.get().ready) throw Error("连接已改变");
      return sendToAssistant(text);
    };
    const conversation = new FirstConversation({
      current, send:paired && ready ? send : undefined, save:(profile,rev)=>
        scope ? saveFirstProfile(notebook,scope,current,profile,rev) : Promise.resolve("unavailable"),
    },readProfile(scope));
    const restoredDraft = (paired && scope ? drafts.peek(scope) : "") || drafts.peek(guestDraftScope);
    if (restoredDraft) void conversation.dispatch({type:"type",value:restoredDraft});
    return {current,send,conversation};
  });
  const { current, send, conversation } = session;
  useLayoutEffect(()=>{
    alive.current = true;
    drafts.clear();
    return ()=>{alive.current=false};
  },[]);
  useLayoutEffect(()=>{conversation.updateSender(paired && ready ? send : undefined)},[paired,ready,conversation,send]);
  const leave = (finished:boolean)=>{
    if (!current()) return;
    if (!paired && !finished) {
      const pendingDraft = conversation.snapshot().input;
      if (pendingDraft) drafts.deposit(guestDraftScope, pendingDraft);
      else drafts.clear();
    }
    updateSettings({onboarding:"done"});
    if(paired) {
      if (settingsStore.get().tutorialStatus === 0) void setTutorialStatus(2).catch(()=>{});
      void patchOnboardingLifecycle({status:finished?"completed":"skipped"}).catch(()=>{});
    }
    onLeave();
  };
  useEffect(()=>conversation.subscribe(()=>{
    if(conversation.snapshot().delivered) leave(true);
  }),[conversation,onLeave]);
  return (
    <FirstStage conversation={conversation} paired={paired} onLeave={()=>leave(false)}
      nextLabel={paired ? "进入对话" : isH5Web() ? "直接登录" : "进入工作台"}
      connection={paired ? <MeetingEngine current={current}/> :
        <section className="fc-connect">
          <h2>登录或连接电脑</h2>
          <p>草稿等你发送，笔记留在本机。</p>
          <ConnectRelayPanel hideDeviceBanner onConnected={res=>{
            const bound=owner();
            if (res?.device.id && res.device.id===settingsStore.get().deviceId && bound) {
              drafts.deposit(bound,conversation.snapshot().input);
            }
            onPaired(res);
          }}/>
        </section>}
    />
  );
}
