import { isGenericLocalEngineLabel, resolveCleanHarnessDisplayLabel } from "./modelLabelPolish";
import {
  COMMON_ACP_HARNESS_CATALOG, acpCatalogIssue, invalidateAcpHarness,
  type AcpHarnessInfoView, type AcpModelOptionView, type AcpProbeStatus,
} from "@herdr-pocket/protocol";

export interface MergedAcpHarnessOption {
  id: string;
  label: string;
  shortLabel: string;
  cmdHint: string;
  tagline: string;
  featured: boolean;
  probed: boolean;
  available: boolean;
  supportsEffort?: boolean;
  version?: string;
  models?: readonly AcpModelOptionView[];
  authRequired?: boolean;
  probeStatus?: AcpProbeStatus;
  probeError?: string;
}

export function mergeAcpHarnessCatalog(incoming: readonly AcpHarnessInfoView[]): MergedAcpHarnessOption[] {
  const harnesses = incoming.map(h => {
    const issue = acpCatalogIssue(h);
    return issue ? invalidateAcpHarness(h, issue) : h;
  });
  const liveById = new Map(harnesses.map((h) => [h.id, h]));
  const hasLive = harnesses.length > 0;
  const merged: MergedAcpHarnessOption[] = COMMON_ACP_HARNESS_CATALOG.map((meta) => {
    const live = liveById.get(meta.id);
    return {
      id: meta.id,
      label: live?.label && !isGenericLocalEngineLabel(live.label) ? live.label : meta.label,
      shortLabel: meta.shortLabel,
      cmdHint: meta.cmdHint,
      tagline: meta.tagline,
      featured: Boolean(meta.featured),
      probed: hasLive && Boolean(live),
      available: Boolean(live?.available),
      ...(typeof live?.supportsEffort === "boolean" ? { supportsEffort: live.supportsEffort } : {}),
      version: live?.version,
      ...(live?.models?.length ? { models: live.models } : {}),
      ...(live?.authRequired ? { authRequired: true } : {}),
      ...(live?.probeStatus ? { probeStatus: live.probeStatus } : {}),
      ...(live?.probeError ? { probeError: live.probeError } : {}),
    };
  });
  for (const live of harnesses) {
    if (!merged.some((m) => m.id === live.id)) {
      const cleanLabel = resolveCleanHarnessDisplayLabel({ id: live.id, label: live.label, models: live.models, fallback: live.id });
      merged.push({
        id: live.id,
        label: cleanLabel,
        shortLabel: cleanLabel,
        cmdHint: live.command || live.id,
        tagline: live.command,
        featured: false,
        probed: true,
        available: live.available,
        ...(typeof live.supportsEffort === "boolean" ? { supportsEffort: live.supportsEffort } : {}),
        version: live.version,
        ...(live.models?.length ? { models: live.models } : {}),
        ...(live.authRequired ? { authRequired: true } : {}),
        ...(live.probeStatus ? { probeStatus: live.probeStatus } : {}),
        ...(live.probeError ? { probeError: live.probeError } : {}),
      });
    }
  }
  return merged.sort((a, b) => {
    if (a.available !== b.available) return a.available ? -1 : 1;
    if (a.featured !== b.featured) return a.featured ? -1 : 1;
    return 0;
  });
}
