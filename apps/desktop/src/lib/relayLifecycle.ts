import type { ServerFrame } from "@herdr-pocket/protocol";

/** Desktop concerns are optional for headless transports (e.g. file transfer).
 * The app installs both observers before pairing. They never own the socket. */
interface RelayLifecycle {
  onAssistantFrame(frame: ServerFrame): void;
  loadAssistant(options: { force: boolean }): Promise<void>;
  hydrateAssistantOnWelcome(): void;
  clearLocalHostCoUpgradeEntry(hostId: string): void;
  maybeAutoUpgradeLocalHost(): void;
  resetLocalHostCoUpgradeDedup(): void;
}

export let relayLifecycle: RelayLifecycle | undefined;
export function attachRelayLifecycle(observer: RelayLifecycle): void {
  relayLifecycle = observer;
}

export function resetLocalHostCoUpgradeDedup(): void {
  relayLifecycle?.resetLocalHostCoUpgradeDedup();
}
