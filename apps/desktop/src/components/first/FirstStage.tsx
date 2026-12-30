import {
  useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore,
  type ReactNode, type RefObject,
} from "react";
import {
  ArrowLeft, ArrowRight, ArrowUp, Check, ChevronRight, CornerDownLeft, ListChecks, Monitor,
  NotebookPen, PencilLine, Plug, RotateCcw,
} from "lucide-react";
import {
  FIRST_NOTE_FIELDS, FIRST_NOTE_LABELS, firstGreeting,
  type FirstConversation, type FirstScene, type FirstTranscriptEntry,
} from "@herdr-pocket/protocol";
import { PocketButton, PocketCheckbox, PocketIconButton, PocketInput, PocketTextarea } from "../PocketUI";
import { MeetingPortrait, ProductMark } from "./MeetingPortrait";
import "../../styles/first-conversation.css";

export function followFirstPanel(area:HTMLElement, sheet:HTMLElement) {
  const observer=new ResizeObserver(()=>{
    const gap=sheet.getBoundingClientRect().top-area.getBoundingClientRect().top;
    if (gap>0) area.scrollTop+=gap;
  });
  const stop=()=>observer.disconnect();
  const input=["pointerdown","wheel","keydown","touchstart"];
  observer.observe(sheet);
  for(const type of input) area.addEventListener(type,stop,{passive:true,capture:true});
  return ()=>{
    stop();
    for(const type of input) area.removeEventListener(type,stop,true);
  };
}

type StageProps = {
  conversation: FirstConversation;
  paired: boolean;
  onLeave(): void;
  nextLabel: string;
  connection: ReactNode;
};
type Controls = { scene: FirstScene; act: FirstConversation["dispatch"] };

function Notebook({ scene, act }: Controls) {
  const panel = scene.panel;
  if (!panel || (panel.kind !== "proposal" && panel.kind !== "notes")) return null;
  const proposing = panel.kind === "proposal";
  const keys = FIRST_NOTE_FIELDS.filter(key => !proposing || panel.fields[key] !== undefined);
  return (
    <section className="fc-note" aria-labelledby="fc-note-title" data-testid="first-note">
      <h2 id="fc-note-title">{proposing ? "这样记，好吗？" : "我的笔记"}</h2>
      <p>只留在这台设备，随时可以改。不会自动发给模型。</p>
      {keys.map(field =>
        <label key={field} className="fc-field">
          <span>{FIRST_NOTE_LABELS[field]}</span>
          <PocketInput disabled={!!scene.busy} value={panel.fields[field] ?? ""} aria-label={FIRST_NOTE_LABELS[field]}
            autoComplete="off" spellCheck={false} placeholder="先留白也好"
            onChange={e => void act({ type: "edit", field, value: e.target.value })} />
        </label>
      )}
      <div className="fc-actions">
        <PocketButton disabled={!!scene.busy || scene.readOnly} onClick={() => void act({type:"save"})}
          data-testid="first-save" className="fc-solid">{scene.busy ? "正在记下…" : "记在本机"}</PocketButton>
        {proposing ? <PocketButton variant="ghost" disabled={!!scene.busy} onClick={() => void act({type:"once"})}>只在这次用</PocketButton>
          : Object.keys(scene.profile.facts).length ? (
            <PocketButton variant="ghost" disabled={!!scene.busy || scene.readOnly} onClick={() => void act({type:"clear"})}>清空笔记</PocketButton>
          ) : null}
      </div>
    </section>
  );
}

function Entry({ row, scene, act }: Controls & { row: FirstTranscriptEntry }) {
  const locked = !!scene.busy || !!scene.panel;
  if (row.kind === "text") return <div className={"fc-line fc-" + row.from}>{row.body}</div>;
  if (row.kind === "receipt") return (
    <div className="fc-receipt">
      <span><Check size={16} />{row.body}</span>
      {scene.undo?.revision === row.revision && <>
        <PocketButton variant="ghost" size="sm" disabled={locked} onClick={()=>void act({type:"notes"})}><PencilLine size={15}/>修改</PocketButton>
        <PocketButton variant="ghost" size="sm" disabled={locked} onClick={()=>void act({type:"undo",revision:row.revision})}><RotateCcw size={15}/>撤销</PocketButton>
      </>}
    </div>
  );
  const done = row.items.filter(item => item.done).length;
  return (
    <section className="fc-list" aria-label="这次的清单">
      <h2>{done === row.items.length ? "都做好了。" : "这次的清单"}<span>{done} / {row.items.length}</span></h2>
      {row.items.map((item, index) => {
        const toggle = () => void act({type:"check",id:row.id,row:index});
        return (
          <label key={index} className="fc-task" data-done={item.done}>
            <PocketCheckbox checked={item.done} disabled={!!scene.busy} onCheckedChange={toggle}/>
            <span>{item.text}</span>
          </label>
        );
      })}
    </section>
  );
}

function Draft({ scene, act, paired, inputBox }: Controls & Pick<StageProps, "paired"> & {inputBox:RefObject<HTMLDivElement|null>}) {
  const composing = useRef(false);
  const canSend = !scene.busy && !!scene.input.trim();
  const sample = () => {
    void act({type:"sample"});
    inputBox.current?.querySelector("textarea")?.focus();
  };
  return (
    <div className="fc-writing" ref={inputBox}>
      <div className="fc-composer">
        <PocketTextarea rows={1} aria-label="和助理说话" autoComplete="off" value={scene.input}
          placeholder="说说你想做的事…" data-testid="first-input" readOnly={!!scene.busy}
          onChange={ev=>void act({type:"type",value:ev.target.value})}
          onCompositionStart={()=>{composing.current=true}} onCompositionEnd={()=>{composing.current=false}}
          onKeyDown={ev=>{
            if (ev.key !== "Enter" || ev.shiftKey || ev.nativeEvent.isComposing || ev.keyCode===229 || composing.current) return;
            ev.preventDefault();
            if (canSend) void act({type:"submit"});
          }}/>
        <div className="fc-toolbar">
          <PocketButton variant="ghost" onClick={sample} disabled={!!scene.busy}
            title="填入一份可以修改的清单" data-testid="first-example"><ListChecks/>列清单</PocketButton>
          {!scene.ready && scene.panel?.kind!=="route" && <PocketButton variant="ghost" disabled={!!scene.busy} onClick={()=>void act({type:"pair"})}
            data-testid="first-connect">{paired ? <Plug/> : <Monitor/>}{paired ? "接入模型" : "登录或连电脑"}</PocketButton>}
          <PocketIconButton aria-label={scene.busy==="send" ? "正在发送" : "发送"} disabled={!canSend}
            className="fc-send" data-testid="first-send" onClick={()=>void act({type:"submit"})}>
            <ArrowUp size={22} strokeWidth={2.3}/>
          </PocketIconButton>
        </div>
      </div>
      <div className="fc-foot">
        <span>{scene.ready ? "已连接 · 只发送这句话" : "本机模式 · 可以列清单、记偏好"}</span>
        <span className="fc-keyhint" aria-hidden="true"><CornerDownLeft size={13}/> 发送</span>
      </div>
    </div>
  );
}

export function FirstStage({conversation, paired, connection, onLeave, nextLabel}:StageProps) {
  const scene = useSyncExternalStore(conversation.subscribe,conversation.snapshot,conversation.snapshot);
  const act = conversation.dispatch;
  const [headline, subtitle] = firstGreeting(scene);
  const [firstVisit, setFirstVisit] = useState(()=>scene.profile.intro==="new" && !scene.input);
  const hasTurns = scene.log.length > 0;
  const panel = scene.panel?.kind;
  const reading = !!panel && panel!=="route";
  const open = !!panel || hasTurns;
  if (firstVisit && (open || scene.input)) setFirstVisit(false);
  const scroll = useRef<HTMLDivElement>(null);
  const write = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const restoreFocus = useRef<HTMLElement|null>(null);
  const previousPanel = useRef(panel);
  const last = scene.log.at(-1);
  const close = useCallback(() => { void act({type:"back"}) }, [act]);

  useLayoutEffect(()=>{
    const area = scroll.current;
    const entered = previousPanel.current !== panel;
    const before = previousPanel.current;
    previousPanel.current = panel;
    if (!area) return;
    if (panel && panel!=="route") {
      if (scene.hint) area.scrollTop=area.scrollHeight;
      else if(entered) {
        const top = body.current;
        if(top) {
          area.scrollTop += top.getBoundingClientRect().top - area.getBoundingClientRect().top;
          top.focus({preventScroll:true});
        }
      }
    } else {
      if (last?.kind === "list") {
        const list = area.querySelector<HTMLElement>(".fc-list:last-child");
        if(list) area.scrollTop += list.getBoundingClientRect().top - area.getBoundingClientRect().top;
      } else area.scrollTop = area.scrollHeight;
      if (entered && before) {
        const old = restoreFocus.current;
        if (old?.isConnected) old.focus({preventScroll:true});
        else if (window.matchMedia("(pointer:fine)").matches) write.current?.querySelector("textarea")?.focus({preventScroll:true});
        restoreFocus.current = null;
      }
    }
  },[panel,last?.id,scene.hint]);
  // The pairing sheet starts with a local host check. When the reply opens the
  // manual form the old scrollHeight may have been too short to expose it.
  // Keep its heading in place until the visitor takes over; never follow edits.
  useLayoutEffect(()=>{
    const area=scroll.current, sheet=body.current;
    if (panel!=="pair" || !area || !sheet || typeof ResizeObserver==="undefined") return;
    return followFirstPanel(area,sheet);
  },[panel]);
  useLayoutEffect(()=>{
    const box=write.current?.querySelector("textarea");
    if (!box) return;
    box.style.height="auto";
    box.style.height=box.scrollHeight+"px";
  },[scene.input,reading]);
  useEffect(()=>{
    const esc=(event:KeyboardEvent)=>{
      if (event.key !== "Escape" || !panel || event.defaultPrevented || event.isComposing || document.querySelector("[aria-modal='true']")) return;
      close();
    };
    window.addEventListener("keydown",esc);
    return ()=>window.removeEventListener("keydown",esc);
  },[panel,close]);
  const reaction = scene.busy === "send" ? "thinking" : last?.kind === "receipt" ||
    (last?.kind === "list" && last.items.every(row=>row.done)) ? "happy" : open ? "idle" : "greeting";
  return (
    <div className="first-paper" data-sensitive="true" data-testid="first-stage" data-open={open} data-panel={panel}
      data-enter={firstVisit&&!open} onClickCapture={event=>{
        const hit = event.target instanceof Element ? event.target.closest("button") : null;
        if(hit instanceof HTMLElement && !panel) restoreFocus.current = hit;
      }}>
      <header className="fc-top" data-tauri-drag-region="">
        <span className="fc-brand"><ProductMark/>Atmamis</span>
        <nav aria-label="初见">
          {panel ? <PocketButton variant="ghost" data-testid="first-back" onClick={close} disabled={!!scene.busy}>
            <ArrowLeft/>返回</PocketButton> : <>
            <PocketButton variant="ghost" aria-label="我的笔记" onClick={()=>void act({type:"notes"})} disabled={!!scene.busy} data-testid="first-notes">
              <NotebookPen/><span>笔记</span></PocketButton>
            <PocketButton variant="ghost" onClick={onLeave} disabled={!!scene.busy} data-testid="first-exit">
              {nextLabel}<ArrowRight/></PocketButton>
          </>}
        </nav>
      </header>
      <main className="fc-main">
        <div className="fc-paper-scroll" ref={scroll}>
          <article>
            <header className="fc-greeting">
              <MeetingPortrait mood={reaction} enter={firstVisit}/>
              <div className="fc-hello">
                <h1>{headline}</h1>
                <p>{subtitle}</p>
              </div>
            </header>
            <div role="log" className="fc-log" aria-label="本机对话" aria-live="polite">
              {scene.log.map(row=><Entry key={row.id} row={row} scene={scene} act={act}/>)}
            </div>
            {panel === "route" && <section className="fc-route">
              <p>{paired ? "这件事需要用到模型。接好以后，再从这句继续。" : "这件事需要连上电脑。草稿先放在这里，不会自动发送。"}</p>
              <PocketButton variant="ghost" data-testid="first-route" onClick={()=>void act({type:"pair"})}>
                {paired ? "接入模型" : "登录或连接电脑"}<ChevronRight size={17}/></PocketButton>
            </section>}
            {reading && <div ref={body} tabIndex={-1} className="fc-panel">
              {panel==="pair" ? connection : <Notebook scene={scene} act={act}/>}
            </div>}
            {scene.hint && <p className="fc-hint" role="status">{scene.hint}</p>}
          </article>
        </div>
        {!reading && <Draft scene={scene} act={act} paired={paired} inputBox={write}/>}
      </main>
    </div>
  );
}
