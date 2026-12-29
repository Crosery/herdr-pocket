import { useEffect, useRef } from "react";
import { Smartphone } from "lucide-react";
import { PocketButton } from "./PocketUI";
import { openPhoneTutorialReplay } from "../lib/tutorialReplay";

/** Non-blocking invitation, not a third setup step. Any other action dismisses it. */
export function CompanionTourOffer({ dismiss }: { dismiss: () => void }) {
  const offer = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const outside = (e: PointerEvent) => {
      if (!offer.current?.contains(e.target as Node)) dismiss();
    };
    const escape = (e: KeyboardEvent) => { if (e.key === "Escape") dismiss(); };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", escape, true);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("keydown", escape, true);
    };
  }, [dismiss]);
  return <div ref={offer} role="group" aria-label="助理已就绪" data-testid="onb-phone-offer" style={{
    position: "fixed", zIndex: 190, left: "50%", transform: "translateX(-50%)", top: "calc(56px + env(safe-area-inset-top))",
    display: "flex", gap: 6, alignItems: "center", padding: 6, maxWidth: "calc(100vw - 24px)", flexWrap: "wrap",
    background: "var(--surface)", color: "var(--ink)", border: "1px solid var(--divider)", borderRadius: 14,
    boxShadow: "0 6px 22px color-mix(in srgb, var(--ink) 12%, transparent)",
  }}>
    <PocketButton size="sm" variant="soft" data-testid="onb-phone-explore" onClick={() => {
      dismiss();
      openPhoneTutorialReplay();
    }}><Smartphone size={14}/>看看它的手机</PocketButton>
    <PocketButton size="sm" variant="ghost" onClick={dismiss} data-testid="onb-phone-skip">跳过</PocketButton>
  </div>;
}
