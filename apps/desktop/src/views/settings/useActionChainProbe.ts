import { useCallback, useMemo, useRef, useState } from "react";
import {
  actionChainModelLabel, sanitizeDecisionBackendConfig,
  type ActionChainProbeResult, type AssistantSettings, type DecisionBackendConfig,
} from "@herdr-pocket/protocol";
import { assistantStore, probeActionChainBackend } from "../../lib/assistant";

/** Only a test of the current saved route may change its card. A draft, temporary
 * key, stale result, host switch or inherited model change invalidates the evidence. */
export function useActionChainProbe(settings: AssistantSettings, deviceId: string, server?: string | null) {
  const model = assistantStore.use(s => s.model);
  const route = useMemo(() => ({ settings, model, deviceId, server }), [settings, model, deviceId, server]);
  const generation = useRef(0);
  const [last, setLast] = useState<{ route: typeof route; result: ActionChainProbeResult }>();
  const probe = useCallback(async (backend: DecisionBackendConfig | null, apiKey?: string, timeoutMs?: number) => {
    const ticket = ++generation.current;
    const result = await probeActionChainBackend({
      deviceId: route.deviceId || undefined, timeoutMs, ...(backend ? { backend, apiKey } : { backend: null }),
    });
    const savedRoute = backend === null ? route.settings.actionChainInheritedFromAssistant === true :
      JSON.stringify(sanitizeDecisionBackendConfig(backend)) === JSON.stringify(route.settings.actionChainBackend);
    if (!apiKey && savedRoute && ticket === generation.current) setLast({ route, result });
    return result;
  }, [route]);
  const result = last?.route === route ? last.result : undefined;
  return { probe, result, label: actionChainModelLabel(settings, result) };
}
