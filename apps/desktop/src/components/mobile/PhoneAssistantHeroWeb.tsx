import { useEffect, useRef, useState } from "react";
import { PocketIconButton, PocketModal } from "../PocketUI";
import {
  PHONE_HERO_COMPACT_ENTER_PX,
  PHONE_HERO_COMPACT_EXIT_PX,
  nextPhoneHeroCompactState,
} from "../../mobile/mobileScrollHysteresis";
import { IdentityCard, PhonePortrait } from "./PhoneIdentityWeb";

export { PHONE_HERO_COMPACT_ENTER_PX, PHONE_HERO_COMPACT_EXIT_PX, nextPhoneHeroCompactState };

/** Header belongs to the phone shell, never to the shared desktop conversation.
 * Capture non-bubbling scroll on its own timeline. Constant thresholds + pure GPU
 * scale keep the header layout height fixed (0 reflow frames above `.asst-chat-scroll`). */
export function PhoneAssistantHeroWeb({ name, status, workspace, onOpenChange }: {
  name: string; status: string; workspace: string; onOpenChange?: (open: boolean) => void;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpenState] = useState(false);
  const setOpen = (next: boolean) => { setOpenState(next); onOpenChange?.(next); };
  useEffect(() => {
    const button = trigger.current;
    const header = button?.closest<HTMLElement>(".mp-exp-asst-header");
    const root = header?.parentElement;
    if (!root || !header || !button) return;
    let compact = header.dataset.compact === "true";
    const sync = (target: EventTarget | null) => {
      if (!(target instanceof HTMLElement) || !target.matches(".asst-chat-scroll")) return;
      const distance = Math.max(0, target.scrollHeight - target.clientHeight - target.scrollTop);
      const next = nextPhoneHeroCompactState(compact, distance);
      if (next === compact) return;
      compact = next;
      if (next) header.dataset.compact = "true";
      else delete header.dataset.compact;
    };
    const listen = (e: Event) => sync(e.target);
    root.addEventListener("scroll", listen, true);
    sync(root.querySelector(".asst-chat-scroll"));
    return () => {
      root.removeEventListener("scroll", listen, true);
      delete header.dataset.compact;
    };
  }, []);

  return (
    <>
      <PocketIconButton
        ref={trigger} className="hp-hero" data-testid="assistant-hero"
        aria-label={`编辑${name}的身份，${status}`} aria-expanded={open} aria-haspopup="dialog"
        onClick={() => setOpen(true)}
      >
        <PhonePortrait />
      </PocketIconButton>
      <PocketModal
        open={open} title="助理身份卡" hideHeader width={424} className="hp-identity-modal"
        overlayClassName="hp-identity-scrim" onOpenChange={setOpen}
        onOpenAutoFocus={event => {
          const modal = event.target;
          if (!(modal instanceof HTMLElement)) return;
          const from = (trigger.current?.querySelector(".hp-portrait") ?? trigger.current)?.getBoundingClientRect();
          const to = modal.querySelector(".hp-destination")?.getBoundingClientRect();
          if (from && to && to.height > 0) {
            modal.style.setProperty("--hp-from-y", `${from.y + from.height / 2 - to.y - to.height / 2}px`);
            modal.style.setProperty("--hp-from-x", `${from.x + from.width / 2 - to.x - to.width / 2}px`);
            modal.style.setProperty("--hp-from-scale", String(from.height / to.height));
          }
          // Do not open the phone keyboard until a field is explicitly touched.
          event.preventDefault();
          modal.querySelector<HTMLElement>(".hp-card-tools button")?.focus({ preventScroll: true });
        }}
      >
        <IdentityCard returnTo={trigger} status={status} workspace={workspace} dismiss={() => setOpen(false)} />
      </PocketModal>
    </>
  );
}
