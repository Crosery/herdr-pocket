/**
 * Universal Fast Action-Chain Decision Plugin entry point.
 *
 * Routes execution onto real production drivers:
 * - `target.mode === "browser"` -> `BrowserActionDriver` (`AiBrowserEngine` + real CDP)
 * - `target.mode === "desktop"` (default) -> `OpenCuActionDriver` (`ComputerUseEngine` + optional
 *   `OsCaptureDriver` fallback) when OpenCU is active, otherwise `NativeDesktopActionDriver`.
 *
 * Supports optional production Dual-Layer Tactical Planning when `params.tacticalPlanner?.enabled`
 * is requested on `"actionChain.run"`, running the upper-tier planner over the live observed frame
 * and compiling into lower-tier `executeTacticalGoalWithActionChain` with real backends & safety policy.
 */
import {
  ActionChainValidationError,
  validateAndNormalizeActionChainParams,
  type ActionChainRunParams,
  type ActionChainRunResult,
} from "@herdr-pocket/protocol";
import type { AiBrowserEngine } from "../aiBrowserEngine.ts";
import type { ComputerUseEngine } from "../computerUseEngine.ts";
import type { OsCaptureDriver } from "../portal/osCapture.ts";
import { resolvePlannerKey } from "./decisionCredentials.ts";
import { BrowserActionDriver } from "./browserDriver.ts";
import {
  NativeDesktopActionDriver,
  OpenCuActionDriver,
  type ActionChainObservation,
  type ActionChainTargetDriver,
  type OpenCuCoordSpace,
} from "./desktopDriver.ts";
import {
  executeTacticalGoalWithActionChain,
  LiveLlmTacticalPlanner,
  resolveLiveLlmPlannerConfigFromEnv,
  type ShortHorizonPlanner,
  type ShortHorizonTacticalGoal,
} from "./dualLayerPlanner.ts";
import { runActionChain, type ActionChainExecutorDeps } from "./executor.ts";
import { sharedActionChainAbortRegistry } from "./safetyGuard.ts";

export * from "./coordinateSpace.ts";
export * from "./latestFrameSlot.ts";
export * from "./candidateRanker.ts";
export * from "./visualGrid.ts";
export * from "./safetyGuard.ts";
export * from "./decisionBackend.ts";
export * from "./discovery.ts";
export * from "./desktopDriver.ts";
export * from "./browserDriver.ts";
export * from "./dualLayerPlanner.ts";
export * from "./executor.ts";

export async function runHostActionChain(
  params: ActionChainRunParams,
  opts: {
    capture?: OsCaptureDriver;
    cuEngine?: ComputerUseEngine;
    browserEngine?: AiBrowserEngine;
    browserAgentKey?: string;
    apiKey?: string;
    backend?: ActionChainExecutorDeps["backend"];
    mockPolicy?: ActionChainExecutorDeps["mockPolicy"];
    tier2Grounder?: ActionChainExecutorDeps["tier2Grounder"];
    takeoverGuard?: ActionChainExecutorDeps["takeoverGuard"];
    coordSpace?: OpenCuCoordSpace;
    signal?: AbortSignal;
    settleOptions?: ActionChainExecutorDeps["settleOptions"];
    env?: NodeJS.ProcessEnv;
  },
): Promise<ActionChainRunResult> {
  const normalized = validateAndNormalizeActionChainParams(params);
  const mode = normalized.target.mode;
  let driver: ActionChainTargetDriver;

  if (mode === "browser") {
    if (!opts.browserEngine) {
      throw new ActionChainValidationError(
        "target.mode",
        'mode "browser" requires a live AiBrowserEngine instance',
      );
    }
    driver = new BrowserActionDriver({
      engine: opts.browserEngine,
      spaceId: normalized.target.spaceId,
      page: normalized.target.page,
      url: normalized.target.url,
      ...(opts.browserAgentKey ? { agentKey: opts.browserAgentKey } : {}),
    });
  } else if (opts.cuEngine) {
    driver = new OpenCuActionDriver({
      cuEngine: opts.cuEngine,
      capture: opts.capture,
      appName: normalized.target.appName,
      windowId: normalized.target.windowId,
      target: normalized.target.target,
      coordSpace: opts.coordSpace,
      nonFocusStealing: true,
    });
  } else if (opts.capture) {
    driver = new NativeDesktopActionDriver({
      capture: opts.capture,
      appName: normalized.target.appName,
      windowId: normalized.target.windowId,
    });
  } else {
    throw new ActionChainValidationError(
      "target.mode",
      'mode "desktop" requires either ComputerUseEngine or OsCaptureDriver',
    );
  }

  try {
    if (normalized.tacticalPlanner?.enabled) {
      const env = opts.env ?? process.env;
      const obs = await driver.observe({ includeVisual: true });
      const baselinePlanner: ShortHorizonPlanner<ActionChainObservation> = {
        name: "host-default-tactical-baseline",
        async plan(): Promise<ShortHorizonTacticalGoal> {
          return {
            id: `host_tactical_${normalized.runId}`,
            objective: normalized.goal.objective,
            rationale: `baseline tactical plan for ${obs.appName || mode}`,
            actions: normalized.actions,
            chosenActionId: normalized.actions[0]!.id,
            completeAfterAction: false,
            plannerSource: "strategy",
            plannerMs: 0,
          };
        },
      };

      const envLlm = resolveLiveLlmPlannerConfigFromEnv(env);
      const explicitBaseUrl = normalized.tacticalPlanner.baseUrl || envLlm?.baseUrl || "";
      const explicitApiKey = resolvePlannerKey(
        { baseUrl: explicitBaseUrl, apiKeyEnv: normalized.tacticalPlanner.apiKeyEnv },
        normalized.backend, opts.apiKey, envLlm, opts.env,
      );
      const explicitModel = normalized.tacticalPlanner.model || envLlm?.model || "gpt-4o-mini";

      const planner: ShortHorizonPlanner<ActionChainObservation> =
        explicitBaseUrl && explicitApiKey
          ? new LiveLlmTacticalPlanner<ActionChainObservation>({
              config: {
                baseUrl: explicitBaseUrl,
                apiKey: explicitApiKey,
                model: explicitModel,
                timeoutMs: normalized.tacticalPlanner.timeoutMs ?? envLlm?.timeoutMs,
                bypassProxy: normalized.tacticalPlanner.bypassProxy ?? envLlm?.bypassProxy,
                fallbackOnError: normalized.tacticalPlanner.fallbackOnError ?? envLlm?.fallbackOnError,
              },
              fallback: baselinePlanner,
              stateSummarizer: (o) =>
                `App=${o.appName} Title=${o.windowTitle}${o.url ? ` URL=${o.url}` : ""}\nVisible=${o.visibleText.slice(0, 400)}`,
              env,
            })
          : baselinePlanner;

      try {
        const tacticalGoal = await planner.plan({
          state: obs,
          frameJpegBase64: obs.latestFrame?.jpegBytes?.toString("base64"),
          history: [],
          signal: opts.signal,
        });
        return await executeTacticalGoalWithActionChain({
          goal: tacticalGoal,
          driver,
          target: normalized.target,
          backend: normalized.backend,
          backendInstance: opts.backend,
          apiKey: opts.apiKey,
          safetyPolicy: normalized.goal.safetyPolicy,
          textSlots: normalized.goal.textSlots,
          tier2Grounder: opts.tier2Grounder,
          takeoverGuard: opts.takeoverGuard,
          abortRegistry: sharedActionChainAbortRegistry,
          signal: opts.signal,
          maxSteps: normalized.budgets.maxSteps,
          maxWallMs: normalized.budgets.maxWallMs,
          settleOptions: opts.settleOptions,
        });
      } finally {
        planner.close?.();
      }
    }

    return await runActionChain(params, {
      driver,
      backend: opts.backend,
      mockPolicy: opts.mockPolicy,
      apiKey: opts.apiKey,
      tier2Grounder: opts.tier2Grounder,
      takeoverGuard: opts.takeoverGuard,
      abortRegistry: sharedActionChainAbortRegistry,
      signal: opts.signal,
      settleOptions: opts.settleOptions,
    });
  } finally {
    await driver.close?.();
    driver.dispose?.();
  }
}

export function cancelHostActionChain(runId?: string): { ok: boolean; cancelled: number } {
  const cancelled = sharedActionChainAbortRegistry.cancel(runId?.trim() || undefined);
  return { ok: true, cancelled };
}

export { ActionChainValidationError };
