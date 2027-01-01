/** Setup is a typed settings flow, not a general-purpose patch. */
export type PluginVerificationLevel = "unverified" | "static_config" | "local_ready" | "live_verified";

export interface PluginOptionalEnhancement {
  dependencyId: string;
  label: string;
  mayIncurCost?: boolean;
}

/** Safe UI metadata only. The relay resolves inherited credentials at call time. */
export interface AssistantPluginInheritanceView {
  inheritedFromAssistant?: boolean;
  effectiveProviderLabel?: string;
}

/** Optional on legacy health replies. An absent level is never proof of a live check. */
export interface PluginVerification {
  verificationLevel?: PluginVerificationLevel;
  optionalEnhancement?: PluginOptionalEnhancement;
  evidence?: "model_catalog";
  checkedAt?: number;
}
