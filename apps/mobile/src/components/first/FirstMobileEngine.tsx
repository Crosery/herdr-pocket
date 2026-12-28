import { useEffect, useRef, useState } from "react";
import { Text, View } from "react-native";
import { firstEngineChoices, type AcpHarnessInfoView } from "@herdr-pocket/protocol";
import { changeConfig, fetchAcpHarnesses, useAssistantConfig } from "../../lib/assistantConfig";
import { loadAssistant } from "../../lib/assistant";
import { useLive } from "../../lib/store";
import { usePalette } from "../../theme/theme";
import { PocketButton } from "../pocket";

type Offered = { host:string; choices:AcpHarnessInfoView[] };

function online(id: string) {
  const host=useLive.getState().devices[id];
  return host?.kind==="host" && host.online;
}

export function FirstMobileEngine({current}:{current:()=>boolean}) {
  const p=usePalette();
  const devices=useLive(s=>s.devices);
  const hosts=Object.values(devices).filter(h=>h.kind==="host" && h.online);
  const [result,show]=useState<Offered>();
  const [busy,setBusy]=useState(false);
  const [message,setMessage]=useState("");
  const visit=useRef(0);
  const writing=useRef(false);
  useEffect(()=>()=>{visit.current++},[]);
  const probe=async(host:string)=>{
    if(!current() || !online(host) || writing.current)return;
    const ticket=++visit.current;
    show(undefined);
    setBusy(true);
    setMessage("正在查看可用的工具…");
    try{
      const found=await fetchAcpHarnesses(host,true);
      if(ticket!==visit.current || !current())return;
      if(!online(host) || found.deviceId!==host || found.error) return setMessage("这台电脑的连接已变化，请重新检测。");
      const choices=firstEngineChoices(found.harnesses);
      show({host,choices});
      setMessage(choices.length ? "选择已登录的工具。需要执行操作时，会先问你。" : "暂时没找到可用的工具。登录后可以重新检测。");
    }catch{
      if(ticket===visit.current && current())setMessage("暂时连不上，确认电脑在线后再试一次。");
    }finally{if(ticket===visit.current && current())setBusy(false)}
  };
  const choose=async(item:AcpHarnessInfoView)=>{
    if (busy || writing.current || !current() || !result || !online(result.host) ||
        !result.choices.includes(item) || !useAssistantConfig.getState().config) return;
    writing.current=true;
    setBusy(true);
    const ticket=++visit.current;
    try{
      await changeConfig({
        executionMode:"acp",autoFailover:false,
        acp:{deviceId:result.host,harness:item.id,model:"",effort:"",fallbacks:[],fallbackToModel:false,permissionMode:"ask"},
      });
      if(ticket!==visit.current || !current())return;
      await loadAssistant();
      if(ticket===visit.current && current())setMessage("设置已保存，正在等模型就绪。");
    }catch{
      if(ticket===visit.current && current())setMessage("没有确认接通，请检查连接和模型设置。");
    }finally{
      writing.current=false;
      if(ticket===visit.current && current())setBusy(false);
    }
  };
  return (
    <View style={{gap:14}}>
      <Text style={{fontSize:18,fontWeight:"600",color:p.ink}}>用哪台电脑？</Text>
      <Text style={{fontSize:15,lineHeight:23,color:p.muted}}>按需检测，不会把当前草稿发出去。</Text>
      {hosts.map(h=><PocketButton key={h.id} icon="laptop" variant="ghost" disabled={busy} onPress={()=>void probe(h.id)}>{h.name}</PocketButton>)}
      {!hosts.length && <Text style={{color:p.ink}}>还没有电脑在线。电脑连上后，这里就能看到它。</Text>}
      {!!message && <Text accessibilityLiveRegion="polite" style={{color:p.muted}}>{message}</Text>}
      {result && online(result.host) && result.choices.map(item=>
        <PocketButton key={item.id} icon="memory" variant="soft" disabled={busy} onPress={()=>void choose(item)}>{item.label}</PocketButton>)}
    </View>
  );
}
