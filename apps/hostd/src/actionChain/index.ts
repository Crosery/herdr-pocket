/**
 * Universal Fast Action-Chain Decision Plugin entry point.
 *
 * Routes execution onto real production drivers:
 * - `target.mode === "browser"` -> `BrowserActionDriver` (`AiBrowserEngine` + real CDP)
 * - `target.mode === "desktop"` (default) -> `OpenCuActionDriver` (`ComputerUseEngine` + optional
 *   `OsCaptureDriver` fallback) when OpenCU is active, otherwise `NativeDesktopActionDriver`.
 */
import type { ActionChainRunParams, ActionChainRunResult } from "@herdr-pocket/protocol";
import { ActionChainValidationError } from "@herdr-pocket/protocol";
import type { AiBrowserEngine } from "../aiBrowserEngine.ts";
import type { ComputerUseEngine } from "../computerUseEngine.ts";
import type { OsCaptureDriver } from "../portal/osCapture.ts";
import { BrowserActionDriver } from "./browserDriver.ts";
import {
  NativeDesktopActionDriver,
  OpenCuActionDriver,
  type ActionChainTargetDriver,
  type OpenCuCoordSpace,
} from "./desktopDriver.ts";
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
    apiKey?: string;
    backend?: ActionChainExecutorDeps["backend"];
    mockPolicy?: ActionChainExecutorDeps["mockPolicy"];
    tier2Grounder?: ActionChainExecutorDeps["tier2Grounder"];
    coordSpace?: OpenCuCoordSpace;
    signal?: AbortSignal;
    settleOptions?: ActionChainExecutorDeps["settleOptions"];
  },
): Promise<ActionChainRunResult> {
  const mode = params?.target?.mode ?? "desktop";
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
      spaceId: params?.target?.spaceId,
      page: params?.target?.page,
      url: params?.target?.url,
    });
  } else if (opts.cuEngine) {
    driver = new OpenCuActionDriver({
      cuEngine: opts.cuEngine,
      capture: opts.capture,
      appName: params?.target?.appName,
      windowId: params?.target?.windowId,
      target: params?.target?.target,
      coordSpace: opts.coordSpace,
    });
  } else if (opts.capture) {
    driver = new NativeDesktopActionDriver({
      capture: opts.capture,
      appName: params?.target?.appName,
      windowId: params?.target?.windowId,
    });
  } else {
    throw new ActionChainValidationError(
      "target.mode",
      'mode "desktop" requires either ComputerUseEngine or OsCaptureDriver',
    );
  }

  try {
    return await runActionChain(params, {
      driver,
      backend: opts.backend,
      mockPolicy: opts.mockPolicy,
      apiKey: opts.apiKey,
      tier2Grounder: opts.tier2Grounder,
      abortRegistry: sharedActionChainAbortRegistry,
      signal: opts.signal,
      settleOptions: opts.settleOptions,
    });
  } finally {
    driver.dispose?.();
  }
}

export function cancelHostActionChain(runId?: string): { ok: boolean; cancelled: number } {
  const cancelled = sharedActionChainAbortRegistry.cancel(runId?.trim() || undefined);
  return { ok: true, cancelled };
}

export { ActionChainValidationError };
