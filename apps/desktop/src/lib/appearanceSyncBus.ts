import type { LiveAvatarRigConfigV1, StatusIndicatorSkin } from "@herdr-pocket/protocol";

export interface GlobalAppearanceSyncPatch {
  avatarId?: string;
  customName?: string;
  statusIndicatorSkin?: StatusIndicatorSkin;
  agentIconTheme?: string;
  liveAvatarDiyEnabled?: boolean;
  liveAvatarRig?: LiveAvatarRigConfigV1 | null;
}

export interface GlobalAppearanceSyncEmitOptions {
  /** True to push immediately (0ms debounce); false allows short typing debounce (customName). */
  immediate?: boolean;
}

export type GlobalAppearanceSyncPublisher = (
  patch: GlobalAppearanceSyncPatch,
  opts?: GlobalAppearanceSyncEmitOptions,
) => void;

let activePublisher: GlobalAppearanceSyncPublisher | null = null;

/**
 * Registers the outbound Relay appearance sync publisher (owned by `assistant.ts`)
 * without creating circular imports with leaf stores (`store.ts`, `assistantAvatarStore.ts`).
 */
export function registerGlobalAppearanceSyncPublisher(
  publisher: GlobalAppearanceSyncPublisher | null,
): void {
  activePublisher = publisher;
}

/** Emits a local user-initiated appearance change to the registered global sync publisher. */
export function emitLocalAppearanceChange(
  patch: GlobalAppearanceSyncPatch,
  opts?: GlobalAppearanceSyncEmitOptions,
): void {
  if (!activePublisher) return;
  try {
    activePublisher(patch, opts);
  } catch {
    // Best-effort background sync must never disrupt synchronous UI state updates.
  }
}
