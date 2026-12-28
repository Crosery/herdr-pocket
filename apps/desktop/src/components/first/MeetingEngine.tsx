import { useEffect, useRef, useState } from "react";
import { Cpu, Laptop, ChevronRight } from "lucide-react";
import {
  firstEngineChoices, type AcpHarnessInfoView, type AssistantConfigChange,
} from "@herdr-pocket/protocol";
import { assistantConfigStore, fetchAcpHarnesses, loadAssistant, saveAssistantConfig } from "../../lib/assistant";
import { liveStore } from "../../lib/store";
import { PocketButton } from "../PocketUI";

export function MeetingEngine({current}:{current:()=>boolean}) {
  const devices=liveStore.use(s=>s.devices);
  const [busy,setBusy]=useState(false);
  const [message,setMessage]=useState("");
  const [found,setFound]=useState<{id:string; rows:AcpHarnessInfoView[]}>();
  const ticket=useRef(0);
  const hosts=Object.values(devices).filter(h=>h.kind==="host" && h.online);
  const online=(id:string)=> {
    const device=liveStore.get().devices[id];
    return device?.kind==="host" && device.online;
  };
  useEffect(()=>()=>{ticket.current++},[]);
  const scan=async (id:string)=>{
    if(busy||!current()||!online(id)) return;
    const seq=++ticket.current;
    setFound(undefined);
    setBusy(true);
    setMessage("看看这台电脑上有哪些工具…");
    try {
      const res=await fetchAcpHarnesses(id,true);
      if(!current() || seq!==ticket.current) return;
      if (!online(id) || res.deviceId!==id || res.error) throw Error();
      const rows=firstEngineChoices(res.harnesses);
      setFound({id,rows});
      setMessage(rows.length?"选一个已经登录的工具。要执行操作时，先问过你。":"还没有找到已就绪的工具。可以在电脑上登录后重试。");
    } catch {
      if(seq===ticket.current && current()) setMessage("还没连上这台电脑。确认在线后再试一次。");
    } finally {if(current()&&seq===ticket.current)setBusy(false)}
  };
  const lock=useRef(false);
  const select=async (patch:Omit<AssistantConfigChange,"rev">)=>{
    const cfg=assistantConfigStore.get().config;
    if(lock.current || busy || !current() || !cfg || (patch.acp?.deviceId && !online(patch.acp.deviceId))) return;
    const seq=++ticket.current;
    setBusy(true); lock.current=true;
    try {
      await saveAssistantConfig({ rev:cfg.rev, ...patch });
      if(!current() || seq!==ticket.current)return;
      await loadAssistant();
      if(seq===ticket.current && current()) setMessage("设置已保存，正在等模型就绪。");
    } catch {
      if(current()&&seq===ticket.current) setMessage("没有确认接通。请先检查连接和模型设置。");
    } finally {lock.current=false;if(current()&&seq===ticket.current)setBusy(false)}
  };
  return (
    <section className="fc-connect">
      <h2>用哪台电脑？</h2>
      <p>按需检测，不会把当前草稿发出去。</p>
      {hosts.map(host=><PocketButton key={host.id} variant="ghost" disabled={busy}
        onClick={()=>void scan(host.id)}><Laptop/>{host.name}<ChevronRight/></PocketButton>)}
      {!hosts.length && <p>还没有电脑在线。电脑连上后，这里就能看到它。</p>}
      {message&&<p role="status">{message}</p>}
      {found && online(found.id) && found.rows.map(row=>
        <PocketButton variant="soft" key={row.id} disabled={busy}
          onClick={()=>void select({executionMode:"acp",autoFailover:false,
            acp:{deviceId:found.id,harness:row.id,model:"",effort:"",fallbacks:[],fallbackToModel:false,permissionMode:"ask"}})}>
          <Cpu/>{row.label}</PocketButton>)}
    </section>
  );
}
