import { useEffect, useRef, type PointerEvent, type RefObject } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { Check, ChevronDown, X } from "lucide-react";
import {
  PROFILE_NAME_LIMIT, profileSaveLabel, type ProfileField,
} from "../../../../mobile/src/lib/phoneAssistantProfile";
import { loadAssistantConfig } from "../../lib/assistant";
import { assistantAvatarStore, COMPANION_CHARACTERS } from "../../lib/assistantAvatarStore";
import { assetUrl } from "../../lib/bridge";
import { PocketButton, PocketIconButton, PocketInput, PocketTooltip } from "../PocketUI";
import { ProductBrandAvatar } from "../ProductBrandAvatar";
import { usePhoneProfile, type PhoneProfile } from "./usePhoneProfile";

export function PhonePortrait({ id }: { id?: string }) {
  const selected = assistantAvatarStore.use(s => s.avatarId);
  const item = COMPANION_CHARACTERS.find(v => v.id === (id ?? selected));
  return (
    <span aria-hidden="true" className="hp-portrait">
      {item ? <img src={assetUrl(item.previewAsset)} alt="" draggable={false} /> :
        <ProductBrandAvatar radius="50%" style={{ width: "100%", height: "100%" }} />}
    </span>
  );
}

const FIELDS = {
  name: ["助理名字", "给助理起个名字"],
  style: ["定位与说话风格", "例如：做我的编辑，先说结论"],
  address: ["我的称呼", "希望助理怎么称呼你？"],
  habits: ["工作习惯", "例如：上午专心写作，下午再约会议"],
} as const;

export function ProfileInput({ profile, field }: { profile: PhoneProfile; field: Exclude<ProfileField, "avatar"> }) {
  const [label, placeholder] = FIELDS[field];
  const { journal, values, cfg, unavailable } = profile;
  return (
    <label className="hp-field">
      <span>{label}</span>
      <PocketInput
        aria-label={label} data-testid={`profile-${field}`} placeholder={placeholder}
        autoComplete="off" maxLength={field === "name" ? PROFILE_NAME_LIMIT : undefined}
        disabled={field === "name" ? !cfg : Boolean(unavailable)} value={values[field]}
        onChange={e => journal.edit(field, e.currentTarget.value)}
        onBlur={() => journal.dismiss()}
        onKeyDown={e => { if (e.key === "Enter" && !e.nativeEvent.isComposing) e.currentTarget.blur(); }}
      />
    </label>
  );
}

export function SaveNote({ profile }: { profile: PhoneProfile }) {
  const { state, journal, unavailable, loading } = profile;
  return (
    <div className="hp-save-note" role="status" data-testid="profile-status" data-phase={state.phase}>
      {state.error ? (
        <>
          <span className="hp-save-error">{state.error}</span>
          <PocketButton size="sm" variant="soft" onClick={() => void journal.flush()}>重试</PocketButton>
          <PocketButton size="sm" variant="ghost" onClick={journal.discard}>放弃改动</PocketButton>
        </>
      ) : unavailable ? (
        <>
          <span>{unavailable}</span>
          {!loading ? <PocketButton size="sm" variant="soft" onClick={() => void loadAssistantConfig()}>刷新</PocketButton> : null}
        </>
      ) : (
        <>{state.phase === "saved" ? <Check size={14} /> : null}{profileSaveLabel(state.phase)}</>
      )}
    </div>
  );
}

export function IdentityFields({ profile }: { profile: PhoneProfile }) {
  const { journal, values } = profile;
  return (
    <div className="hp-fields">
      <div className="hp-roster" role="group" aria-label="助理形象" data-testid="profile-portraits">
        {COMPANION_CHARACTERS.map(ch => (
          <PocketTooltip key={ch.id} label={ch.tagline}>
            <PocketIconButton
              aria-pressed={values.avatar === ch.id} aria-label={ch.tagline}
              onClick={() => { if (values.avatar !== ch.id) journal.edit("avatar", ch.id); }}
            >
              <PhonePortrait id={ch.id} />
            </PocketIconButton>
          </PocketTooltip>
        ))}
      </div>
      <ProfileInput profile={profile} field="name" />
      <ProfileInput profile={profile} field="style" />
      <SaveNote profile={profile} />
    </div>
  );
}

/** This is mounted inside PocketModal; the gesture runs only on the grab area.
 * Text selection and scrolling remain native everywhere else. */
export function IdentityCard({ status, workspace, dismiss, returnTo }: {
  status: string; workspace: string; dismiss: () => void; returnTo: RefObject<HTMLButtonElement | null>;
}) {
  const profile = usePhoneProfile();
  const point = useRef<{ x: number; y: number; pointer: number } | null>(null);
  // PocketModal is controlled, so it has no Dialog.Trigger. Restore focus
  // after its exit animation, but never steal focus from a newer surface.
  useEffect(() => {
    const anchor = returnTo.current;
    return () => queueMicrotask(() => {
      if (document.activeElement === document.body && anchor?.isConnected && !anchor.closest("[inert], [aria-hidden=true]")) {
        anchor.focus({ preventScroll: true });
      }
    });
  }, [returnTo]);
  function release(e: PointerEvent<HTMLDivElement>) {
    const start = point.current;
    if (!start || start.pointer !== e.pointerId) return;
    point.current = null;
    const dy = e.clientY - start.y;
    if (dy > e.currentTarget.clientHeight / 2 && dy > Math.abs(e.clientX - start.x)) dismiss();
  }
  return (
    <div className="hp-card" data-testid="assistant-identity-card">
      <div className="hp-card-tools">
        <Dialog.Close asChild>
          <PocketIconButton aria-label="收起身份卡"><X size={20} /></PocketIconButton>
        </Dialog.Close>
      </div>
      <div
        className="hp-card-grab" data-testid="identity-drag"
        onPointerDown={e => {
          if (!e.isPrimary) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          point.current = { x: e.clientX, y: e.clientY, pointer: e.pointerId };
        }}
        onPointerCancel={() => { point.current = null; }} onPointerUp={release}
      >
        <ChevronDown size={18} aria-hidden />
        <div className="hp-destination"><PhonePortrait id={profile.values.avatar} /></div>
      </div>
      <div className="hp-card-body">
        <div className="hp-card-head">
          <strong className="truncate">{profile.values.name || "助理身份卡"}</strong>
          <span className="truncate">{status}</span>
          <span className="truncate">{workspace}</span>
        </div>
        <IdentityFields profile={profile} />
      </div>
    </div>
  );
}
