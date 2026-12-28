import {
  formatAcpHarnessLabel,
  formatUserModelDisplayName,
  getCommonAcpHarnessEntry,
} from "@herdr-pocket/protocol";

const GENERIC_ENGINE_LABEL_RE =
  /^(?:本地推理引擎|本地引擎|电脑智能体|推理引擎|local\s*(?:inference\s*)?engine|acp\s*engine)$/i;

/** Returns true when a label is generic engine jargon rather than a real brand or model name. */
export function isGenericLocalEngineLabel(label?: string | null): boolean {
  const clean = (label ?? "").trim();
  if (!clean) return true;
  return GENERIC_ENGINE_LABEL_RE.test(clean);
}

/**
 * Resolves a clean human-facing label for a local harness or model selector button.
 * Always prefers canonical product/model names and never renders generic jargon such as
 * "本地推理引擎" or "电脑智能体".
 */
export function resolveCleanHarnessDisplayLabel(input: {
  id?: string | null;
  label?: string | null;
  model?: string | null;
  models?: readonly { id: string; label?: string | null }[];
  fallback?: string;
}): string {
  const fallback = input.fallback ?? "选择模型";
  const id = (input.id ?? "").trim();
  const rawModel = (input.model ?? "").trim();
  const catalogLabel = id ? getCommonAcpHarnessEntry(id)?.label : undefined;
  const liveLabel = (input.label ?? "").trim();
  const firstNamedModel = input.models?.find((m) => {
    const candidate = (m.label || m.id || "").trim();
    return candidate.length > 0 && !isGenericLocalEngineLabel(candidate);
  });

  const formattedFirstModel = firstNamedModel
    ? formatUserModelDisplayName(firstNamedModel.label || firstNamedModel.id, {
        harnessId: id || undefined,
        fallback,
      })
    : undefined;

  const harnessName =
    catalogLabel ||
    (!isGenericLocalEngineLabel(liveLabel) ? liveLabel : undefined) ||
    (formattedFirstModel && !isGenericLocalEngineLabel(formattedFirstModel)
      ? formattedFirstModel
      : undefined) ||
    (id && !isGenericLocalEngineLabel(formatAcpHarnessLabel(id))
      ? formatAcpHarnessLabel(id)
      : undefined);

  if (rawModel && !isGenericLocalEngineLabel(rawModel)) {
    const formatted = formatUserModelDisplayName(rawModel, {
      harnessId: id || undefined,
      fallback: harnessName ?? fallback,
    });
    if (!isGenericLocalEngineLabel(formatted)) return formatted;
  }

  return harnessName ?? fallback;
}
