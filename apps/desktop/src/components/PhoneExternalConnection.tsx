import { useState } from "react";
import type { AssistantConnectorKind, SocialQrPlatform } from "@herdr-pocket/protocol";
import { ConnectorSetupCard } from "./ConnectorSetupCard";
import { buildSettingsQuickSetupCard } from "./SettingsQuickConnectPanel";
import { refreshPhoneConnections } from "./usePhoneConnections";

let phoneSetupSequence = 0;
function setupId() {
  // WebViews on a non-secure origin may not expose randomUUID. This value
  // correlates UI attempts only; it is not an authorization credential.
  const nonce = globalThis.crypto?.randomUUID?.() ?? Date.now().toString(36) + "_" + (++phoneSetupSequence).toString(36);
  return "csetup_phone_" + nonce;
}

export function PhoneExternalConnection({ kind, manual, blocked }: {
  kind: Exclude<AssistantConnectorKind, SocialQrPlatform>;
  manual: boolean;
  blocked: boolean;
}) {
  const [card, setCard] = useState(() => ({
    ...buildSettingsQuickSetupCard(kind),
    // A ready event for an earlier attempt of the same kind cannot satisfy a new one.
    setupId: setupId(),
  }));
  return (
    <div data-testid="social-account-inline-form">
      <ConnectorSetupCard card={card} source="settings" phone={{ manual, blocked }}
        onCardUpdated={next => {
          setCard(next);
          if (next.status === "connected") refreshPhoneConnections();
        }} />
    </div>
  );
}
