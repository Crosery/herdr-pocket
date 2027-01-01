/** Composition root for interactive desktop, Harmony and H5.
 * Keep the network transport independent of its feature subscribers. */
import { loadAssistant, onAssistantFrame, hydrateAssistantOnWelcome } from "./assistant";
import { clearLocalHostCoUpgradeEntry, maybeAutoUpgradeLocalHost, resetLocalHostCoUpgradeDedup } from "./hostUpgrade";
import { attachRelayLifecycle } from "./relayLifecycle";

attachRelayLifecycle({
  loadAssistant, onAssistantFrame, hydrateAssistantOnWelcome,
  clearLocalHostCoUpgradeEntry, maybeAutoUpgradeLocalHost, resetLocalHostCoUpgradeDedup,
});
