/** Retire only the old phone-layout flags. H5 auto/mobile/desktop, session
 * defaults, and unrelated preferences still belong to the user. Both local
 * storage and the Harmony preference bridge pass through this migration. */
interface LegacyMobileLayout {
  mobileUiV3?: unknown;
  mobileUiClassicLocked?: unknown;
  mobileUiDefaultPolicyVersion?: unknown;
}

export function withoutLegacyMobileLayout<T extends object>(values: T) {
  const {
    mobileUiV3: _revision,
    mobileUiClassicLocked: _locked,
    mobileUiDefaultPolicyVersion: _policy,
    ...retained
  } = values as T & LegacyMobileLayout;
  return retained;
}
