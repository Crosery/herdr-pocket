/**
 * Unified 1-click Quick-Connect panel embedded in Desktop Settings -> Connections
 * for all non-IM services (`github`, `rss`, `webhook`, `email`, `calendar`, `slack`,
 * `discord`, `telegram`, `custom_api`), keeping a single folded manual fallback.
 */
import { useMemo, useState } from "react";
import { Sparkles } from "lucide-react";
import {
  getConnectorQuickAuthMeta,
  getConnectorSetupTemplate,
  resolveDefaultConnectorQuickAuthMode,
  sanitizeConnectorSetupCard,
  type AssistantConnectorKind,
  type ConnectorSetupCardPayload,
} from "@herdr-pocket/protocol";
import { loadAssistantConfig } from "../lib/assistant";
import { ConnectorSetupCard } from "./ConnectorSetupCard";
import { PocketButton, useToast } from "./PocketUI";

const QUICK_SERVICE_KINDS: readonly AssistantConnectorKind[] = ["github", "rss", "calendar", "custom_api"] as const;

export function buildSettingsQuickSetupCard(kind: AssistantConnectorKind): ConnectorSetupCardPayload {
  const tpl = getConnectorSetupTemplate(kind);
  const meta = getConnectorQuickAuthMeta(kind);
  return sanitizeConnectorSetupCard({
    setupId: `csetup_settings_${kind}`,
    connectorKind: kind,
    title: tpl.title,
    reason: tpl.defaultReason,
    requiredPermissions: [...tpl.requiredPermissions],
    fields: tpl.fields.map((f) => ({ ...f })),
    quickAuthMode: resolveDefaultConnectorQuickAuthMode(kind),
    quickAuthActionLabel: meta.quickAuthActionLabel,
    ...(meta.quickAuthUrl ? { quickAuthUrl: meta.quickAuthUrl } : {}),
    ...(meta.quickAuthPresets?.length ? { quickAuthPresets: meta.quickAuthPresets } : {}),
    status: "pending",
    createdAt: Date.now(),
  });
}

export interface SettingsNonImConnectorDetailProps {
  kind: AssistantConnectorKind;
  name: string;
  onConnected?: () => void;
}

export function SettingsNonImConnectorDetail({ kind, name, onConnected }: SettingsNonImConnectorDetailProps) {
  const toast = useToast();
  const [card, setCard] = useState<ConnectorSetupCardPayload>(() => buildSettingsQuickSetupCard(kind));

  return (
    <div className="stack" style={{ gap: 10 }} data-testid="social-account-inline-form">
      <ConnectorSetupCard
        key={kind}
        source="settings"
        card={card}
        onCardUpdated={(next) => {
          setCard(next);
          if (next.status === "connected") {
            toast(`已一键接入「${name}」`);
            void loadAssistantConfig();
            onConnected?.();
          }
        }}
      />
    </div>
  );
}

export function SettingsQuickServiceStrip({ disabled }: { disabled: boolean }) {
  const toast = useToast();
  const [activeKind, setActiveKind] = useState<AssistantConnectorKind | null>(null);
  const activeCard = useMemo(() => (activeKind ? buildSettingsQuickSetupCard(activeKind) : null), [activeKind]);

  return (
    <div className="stack" style={{ gap: 8 }} data-testid="settings-quick-connect-strip">
      <div className="row" style={{ justifyContent: "space-between", alignItems: "center", gap: 8 }}>
        <span className="v3-social-section-label">常用外部服务一键接入</span>
        {activeKind ? (
          <PocketButton size="sm" variant="ghost" onClick={() => setActiveKind(null)}>收起</PocketButton>
        ) : null}
      </div>
      <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
        {QUICK_SERVICE_KINDS.map((kind) => {
          const tpl = getConnectorSetupTemplate(kind);
          return (
            <PocketButton
              key={kind}
              size="sm"
              variant={activeKind === kind ? "primary" : "soft"}
              disabled={disabled}
              data-testid={`settings-quick-connect-${kind}`}
              onClick={() => setActiveKind((cur) => (cur === kind ? null : kind))}
            >
              <Sparkles size={12} aria-hidden="true" />
              <span>{tpl.title}</span>
            </PocketButton>
          );
        })}
      </div>
      {activeCard ? (
        <ConnectorSetupCard
          key={activeCard.setupId}
          source="settings"
          card={activeCard}
          onCardUpdated={(next) => {
            if (next.status === "connected") {
              toast(`已一键接入「${activeCard.title.replace(/^接入\s*/, "")}」`);
              void loadAssistantConfig();
              setActiveKind(null);
            }
          }}
        />
      ) : null}
    </div>
  );
}
