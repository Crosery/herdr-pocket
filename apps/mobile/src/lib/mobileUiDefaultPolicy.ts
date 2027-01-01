/**
 * The phone has one layout. These fields describe historical payloads only.
 * Persisted snapshots and new patches are stripped before reaching the store.
 */
export const MOBILE_UI_DEFAULT_POLICY_VERSION = 2;
export const DEFAULT_MOBILE_UI_V3 = true;

export interface MobileUiDefaultPolicyInput {
  readonly savedMobileUiV3?: unknown;
  readonly explicitClassicLocked?: unknown;
  readonly policyVersion?: unknown;
  readonly urlOverride?: boolean | null;
}

export interface MobileUiTogglePatch {
  readonly mobileUiV3: typeof DEFAULT_MOBILE_UI_V3;
  readonly mobileUiClassicLocked: false;
  readonly mobileUiDefaultPolicyVersion: number;
}

export interface MobileUiDefaultPolicyResolution extends MobileUiTogglePatch {
  readonly migratedFromLegacyDefault: boolean;
}

export function resolveMobileUiDefaultPolicy(input: MobileUiDefaultPolicyInput): MobileUiDefaultPolicyResolution {
  const version = typeof input.policyVersion === "number" && Number.isFinite(input.policyVersion)
    ? Math.trunc(input.policyVersion)
    : MOBILE_UI_DEFAULT_POLICY_VERSION;
  return {
    mobileUiV3: DEFAULT_MOBILE_UI_V3,
    mobileUiClassicLocked: false,
    mobileUiDefaultPolicyVersion: Math.max(version, MOBILE_UI_DEFAULT_POLICY_VERSION),
    migratedFromLegacyDefault: input.savedMobileUiV3 === false || input.explicitClassicLocked === true,
  };
}

/** @deprecated Normalize patches sent by older clients; the layout is no longer selectable. */
export function buildMobileUiTogglePatch(savedMobileUiV3: boolean): MobileUiTogglePatch {
  const { migratedFromLegacyDefault: _migrated, ...patch } = resolveMobileUiDefaultPolicy({ savedMobileUiV3 });
  return patch;
}

/** Discard only the retired layout choice, preserving every other setting unchanged. */
export function migrateMobileLayoutSettings<T extends object>(saved: T) {
  const {
    mobileUiV3: _layout,
    mobileUiClassicLocked: _lock,
    mobileUiDefaultPolicyVersion: _version,
    ...settings
  } = saved as T & Partial<Record<keyof MobileUiTogglePatch, unknown>>;
  return settings;
}

/** @deprecated Read-only description for consumers of the former switch; no commands remain. */
export interface MobileUiLayoutCopy {
  readonly title: string;
  readonly activeValueLabel: string;
  readonly switchSubtitle: string;
  readonly rollbackActionLabel: string;
}

export function resolveMobileUiLayoutCopy(_savedMobileUiV3: boolean): MobileUiLayoutCopy {
  return { title: "手机布局", activeValueLabel: "默认", switchSubtitle: "", rollbackActionLabel: "" };
}
