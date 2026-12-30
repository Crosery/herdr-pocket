/**
 * Standalone external panels rendered inside `AssistantDrawer` without EVER opening or mounting
 * the Companion Phone shell (`AssistantPhoneSurface`).
 *
 * Every external entry (topbar Memo, right-card Memory, Sources/Connections, Partners) uses the
 * exact same underlying data stores (`phoneMemoStore`, `assistantPhoneStore`, `teaHouseStore`)
 * while strictly upholding the rule: ONLY explicit user activation of the phone trigger opens the phone.
 */
import { memo, useMemo, useState } from "react";
import { assistantConfigStore, assistantStore } from "../lib/assistant";
import { assistantPhoneStore, extractSocialPhoneAccounts } from "../lib/assistantPhoneState";
import { AssistantPhoneAccountRoster, type PhoneSourceSetup } from "./AssistantPhoneAccountRoster";
import { AssistantPhoneMemoTab } from "./AssistantPhoneMemoTab";
import { TeaHouseFullStage } from "./TeaHouseSurface";

export const AssistantStandaloneMemoPanel = memo(function AssistantStandaloneMemoPanel({
  onOpenAdvancedMemories,
  onEditingModeChange,
  onCloseStandalone,
}: {
  onOpenAdvancedMemories: (ctx?: { assistantId?: string; assistantName?: string; memoId?: string }) => void;
  onEditingModeChange?: (editing: boolean) => void;
  onCloseStandalone?: () => void;
}) {
  const assistantName = assistantStore.use((s) => s.settings.customName?.trim() || "小羊");
  return (
    <div
      className="v3-asst-inline-page v3-asst-standalone-memo"
      data-testid="assistant-standalone-memo-panel"
      style={{ display: "flex", flexDirection: "column", height: "100%", minHeight: 0 }}
    >
      <AssistantPhoneMemoTab
        assistantId="main"
        assistantName={assistantName}
        onOpenAdvancedMemories={onOpenAdvancedMemories}
        onEditingModeChange={onEditingModeChange}
        onCloseStandalone={onCloseStandalone}
      />
    </div>
  );
});

export const AssistantStandaloneSourcesPanel = memo(function AssistantStandaloneSourcesPanel({
  focus,
}: {
  focus: "accounts" | "subscriptions";
}) {
  const assistantName = assistantStore.use((s) => s.settings.customName?.trim() || "小羊");
  const connectors = assistantConfigStore.use((s) => s.config?.connectors);
  const phoneAccounts = assistantPhoneStore.use((s) => s.accounts);
  const serverBacked = assistantPhoneStore.use((s) => s.serverBacked || s.previewActive);
  const [setup, setSetup] = useState<PhoneSourceSetup | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const accounts = useMemo(
    () => (serverBacked ? phoneAccounts.filter((a) => a.assistantId === "main") : extractSocialPhoneAccounts(connectors, "main", [])),
    [connectors, phoneAccounts, serverBacked],
  );
  return (
    <div
      className="v3-asst-inline-page v3-asst-standalone-sources"
      data-testid="assistant-standalone-sources-panel"
      style={{ display: "flex", flexDirection: "column", height: "100%", minHeight: 0 }}
    >
      <AssistantPhoneAccountRoster
        assistantName={assistantName}
        assistantId="main"
        accounts={accounts}
        focus={focus}
        setup={setup}
        onSetup={setSetup}
        onOpenMainSetup={() => setSetup("connection")}
        activeAccountId={null}
        searchQuery={searchQuery}
        onSearchChange={setSearchQuery}
      />
    </div>
  );
});

export const AssistantStandalonePartnersPanel = memo(function AssistantStandalonePartnersPanel({
  onClose,
}: {
  onClose: () => void;
}) {
  return (
    <div
      className="v3-asst-inline-page v3-asst-standalone-partners"
      data-testid="assistant-standalone-partners-panel"
      style={{ display: "flex", flexDirection: "column", height: "100%", minHeight: 0 }}
    >
      <TeaHouseFullStage onShrinkToSideCard={onClose} />
    </div>
  );
});
