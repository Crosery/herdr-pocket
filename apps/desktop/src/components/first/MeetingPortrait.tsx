import { useEffect, useRef, useState } from "react";
import { assetUrl } from "../../lib/bridge";
import {
  assistantAvatarStore, resolveCompanionMoodAsset, resolveCompanionMoodMotionVideo, type CompanionMood,
} from "../../lib/assistantAvatarStore";

/** The product mark stays fixed even when a companion gets a new portrait. */
export function ProductMark() {
  return <img className="fc-mark" aria-hidden="true" draggable={false} alt="" src={assetUrl("brand/pwa-512.png")} />;
}

function OneGesture({ src }: { src: string }) {
  const [visible, setVisible] = useState(false);
  const el = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const video = el.current;
    if (!video) return;
    const query = window.matchMedia("(prefers-reduced-motion: reduce)");
    let finished = false;
    const stop = () => {
      finished = true;
      video.pause();
      video.removeAttribute("src");
      video.load();
      setVisible(false);
    };
    const inspect = () => {
      const root = document.documentElement;
      if (!finished && (query.matches || document.hidden || root.dataset.appFocused==="false" ||
        root.matches("[data-idle],[data-calm],[data-blurred],[data-user-idle]"))) stop();
    };
    inspect();
    if (finished) return;
    const observer = new MutationObserver(inspect);
    observer.observe(document.documentElement,{attributes:true,attributeFilter:[
      "data-app-focused","data-idle","data-calm","data-blurred","data-user-idle",
    ]});
    query.addEventListener("change",inspect);
    document.addEventListener("visibilitychange",inspect);
    video.muted = true;
    video.src = src;
    let active=true;
    void video.play().then(()=>{ if(active && !finished) setVisible(true) },()=>{ if(active && !finished) stop() });
    return () => {
      active=false;
      observer.disconnect();
      query.removeEventListener("change",inspect);
      document.removeEventListener("visibilitychange",inspect);
      video.pause();
      video.removeAttribute("src");
      video.load();
    };
  },[src]);
  return <video ref={el} preload="none" muted playsInline data-visible={visible} onEnded={()=>setVisible(false)} />;
}

export function MeetingPortrait({ mood, enter }: {mood:CompanionMood; enter:boolean}) {
  const id = assistantAvatarStore.use(s=>s.avatarId);
  const pose = resolveCompanionMoodAsset(id,mood,{staticOnly:true});
  const animate = (enter && mood==="greeting") || mood==="happy" || mood==="thinking";
  const clip = animate && resolveCompanionMoodMotionVideo(id,mood);
  const url = (value:string)=>/^(?:data:|blob:)/.test(value) ? value : assetUrl(value);
  return (
    <div className="fc-signature" aria-hidden="true">
      <div className="fc-portrait">
        <img alt="" src={url(pose)} draggable={false}/>
        {clip && <OneGesture src={url(clip)} key={clip}/>}
      </div>
      <svg className="fc-salute" viewBox="0 0 34 35" fill="none" stroke="currentColor" strokeLinecap="round" strokeWidth="3.4">
        <path pathLength="1" d="m4 15 3-10"/><path pathLength="1" d="m13 21 12-12"/><path pathLength="1" d="m19 30 10-3"/>
      </svg>
    </div>
  );
}
