import { useState } from "react";
import { firstRunPath, firstRunStorageKey } from "@herdr-pocket/protocol";
import { assistantConfigStore, assistantStore } from "../../lib/assistant";
import { settingsStore } from "../../lib/store";

/** An inferred site URL on the very first visit isn't evidence of an old login. */
export function rememberInferredRelay(enabled:boolean, hint:{anchored?:boolean; passkeyLinked?:boolean}|null|undefined) {
  return !enabled || !!(hint?.anchored || hint?.passkeyLinked);
}

/**
 * A newly obtained name or a previous conversation disqualifies the auto route.
 * Capture entitlement at the first hydrated read per owner. In particular the
 * optimistic row written by sendToAssistant isn't a "past" conversation:
 * the composer must stay mounted until that send succeeds or fails.
 */
export function useFirstChatAdmission(enabled: boolean) {
  const guest = settingsStore.use(s=>enabled && !s.server && s.onboarding==="new" &&
    firstRunPath({paired:false,explicitlyEnabled:enabled,
      previous:!!(s.lastServer || s.deviceId || s.tutorialStatus)})==="local");
  const id = settingsStore.use(s=>enabled && s.server && firstRunStorageKey(s.server,s.deviceId));
  const loaded = assistantStore.use(s=>enabled && s.loaded);
  const mark = assistantConfigStore.use(s=>enabled && s.loaded && s.config?.firstConversation);
  const owner = id && loaded && mark==="unnamed" ? id : null;
  const [admission,setAdmission] = useState<{owner:string|null; fresh:boolean}>({owner:null,fresh:false});
  if (admission.owner!==owner) {
    const state=assistantStore.get();
    const route=firstRunPath({paired:true,explicitlyEnabled:enabled,loaded,ready:state.ready,
      hasHistory:state.items.length>0,eligible:!!owner});
    setAdmission({owner,fresh:route==="connect"||route==="ready"});
  }
  return guest || (owner!==null && admission.owner===owner && admission.fresh);
}
