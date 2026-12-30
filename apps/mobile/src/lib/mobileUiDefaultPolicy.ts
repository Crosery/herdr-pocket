/**
 * Default-layout policy & reversible migration for Mobile minimal focused UI (`mobileUiV3`).
 *
 * Fresh installs and legacy installs that never explicitly locked Classic layout
 * automatically receive the focused minimal layout (`mobileUiV3 = true`).
 * Switching back to Classic from Settings records `mobileUiClassicLocked = true`
 * so the user's explicit choice is always respected across restarts and upgrades.
 */

export const MOBILE_UI_DEFAULT_POLICY_VERSION = 1;
export const DEFAULT_MOBILE_UI_V3 = true;

export interface MobileUiDefaultPolicyInput {
  readonly savedMobileUiV3?: unknown;
  readonly explicitClassicLocked?: unknown;
  readonly policyVersion?: unknown;
  readonly urlOverride?: boolean | null;
}

export interface MobileUiDefaultPolicyResolution {
  readonly mobileUiV3: boolean;
  readonly mobileUiClassicLocked: boolean;
  readonly mobileUiDefaultPolicyVersion: number;
  readonly migratedFromLegacyDefault: boolean;
}

export interface MobileUiTogglePatch {
  readonly mobileUiV3: boolean;
  readonly mobileUiClassicLocked: boolean;
  readonly mobileUiDefaultPolicyVersion: number;
}

export interface MobileUiLayoutCopy {
  readonly title: string;
  readonly activeValueLabel: string;
  readonly switchSubtitle: string;
  readonly rollbackActionLabel: string;
}

export function resolveMobileUiDefaultPolicy(
  input: MobileUiDefaultPolicyInput,
): MobileUiDefaultPolicyResolution {
  const lockedClassic = input.explicitClassicLocked === true;
  const savedVersion =
    typeof input.policyVersion === "number" && Number.isFinite(input.policyVersion)
      ? Math.trunc(input.policyVersion)
      : 0;

  if (input.urlOverride === true || input.urlOverride === false) {
    return {
      mobileUiV3: input.urlOverride,
      mobileUiClassicLocked: input.urlOverride ? false : lockedClassic,
      mobileUiDefaultPolicyVersion: Math.max(savedVersion, MOBILE_UI_DEFAULT_POLICY_VERSION),
      migratedFromLegacyDefault: false,
    };
  }

  if (input.savedMobileUiV3 === true) {
    return {
      mobileUiV3: true,
      mobileUiClassicLocked: false,
      mobileUiDefaultPolicyVersion: Math.max(savedVersion, MOBILE_UI_DEFAULT_POLICY_VERSION),
      migratedFromLegacyDefault: false,
    };
  }

  if (input.savedMobileUiV3 === false) {
    if (lockedClassic || savedVersion >= MOBILE_UI_DEFAULT_POLICY_VERSION) {
      return {
        mobileUiV3: false,
        mobileUiClassicLocked: true,
        mobileUiDefaultPolicyVersion: Math.max(savedVersion, MOBILE_UI_DEFAULT_POLICY_VERSION),
        migratedFromLegacyDefault: false,
      };
    }
    return {
      mobileUiV3: DEFAULT_MOBILE_UI_V3,
      mobileUiClassicLocked: false,
      mobileUiDefaultPolicyVersion: MOBILE_UI_DEFAULT_POLICY_VERSION,
      migratedFromLegacyDefault: true,
    };
  }

  return {
    mobileUiV3: DEFAULT_MOBILE_UI_V3,
    mobileUiClassicLocked: false,
    mobileUiDefaultPolicyVersion: MOBILE_UI_DEFAULT_POLICY_VERSION,
    migratedFromLegacyDefault: false,
  };
}

export function buildMobileUiTogglePatch(nextMinimalEnabled: boolean): MobileUiTogglePatch {
  return {
    mobileUiV3: nextMinimalEnabled,
    mobileUiClassicLocked: !nextMinimalEnabled,
    mobileUiDefaultPolicyVersion: MOBILE_UI_DEFAULT_POLICY_VERSION,
  };
}

export function resolveMobileUiLayoutCopy(minimalEnabled: boolean): MobileUiLayoutCopy {
  return minimalEnabled
    ? {
        title: "聚焦极简布局",
        activeValueLabel: "极简默认",
        switchSubtitle: "关闭即刻切回经典界面",
        rollbackActionLabel: "切回经典布局",
      }
    : {
        title: "经典布局",
        activeValueLabel: "经典版",
        switchSubtitle: "开启后切回聚焦对话、清晰会话列表与精简设置",
        rollbackActionLabel: "启用极简布局",
      };
}
