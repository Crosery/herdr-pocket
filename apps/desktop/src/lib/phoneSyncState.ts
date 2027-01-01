/** Public sync controls. The network client only observes the status and ownership epoch. */
import { phoneSyncEpoch } from "./phoneSyncStatus";
export * from "./phoneSyncStatus";

export async function retryPhoneSync(): Promise<boolean> {
  const owner = phoneSyncEpoch();
  const { loadSocialPhoneState } = await import("./assistantPhoneClient");
  return owner === phoneSyncEpoch() && loadSocialPhoneState({ manual: true });
}
