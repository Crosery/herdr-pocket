/**
 * Universal Fast Action-Chain Decision Plugin entry point (Desktop Computer Use First-Class).
 */
import type { ActionChainRunParams, ActionChainRunResult } from "@herdr-pocket/protocol";
import { ActionChainValidationError } from "@herdr-pocket/protocol";
import type { ComputerUseEngine } from "../computerUseEngine.ts";
import type { OsCaptureDriver } from "../portal/osCapture.ts";
import { NativeDesktopActionDriver } from "./desktopDriver.ts";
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
export * from "./executor.ts";

export async function runHostActionChain(
  params: ActionChainRunParams,
  opts: {
    capture: OsCaptureDriver;
    cuEngine?: ComputerUseEngine;
    apiKey?: string;
    tier2Grounder?: ActionChainExecutorDeps["tier2Grounder"];
    signal?: AbortSignal;
  },
): Promise<ActionChainRunResult> {
  const driver = new NativeDesktopActionDriver({
    capture: opts.capture,
    cuEngine: opts.cuEngine,
    appName: params?.target?.appName,
    windowId: params?.target?.windowId,
  });
  try {
    return await runActionChain(params, {
      driver,
      apiKey: opts.apiKey,
      tier2Grounder: opts.tier2Grounder,
      abortRegistry: sharedActionChainAbortRegistry,
      signal: opts.signal,
    });
  } finally {
    driver.dispose();
  }
}

export function cancelHostActionChain(runId?: string): { ok: boolean; cancelled: number } {
  const cancelled = sharedActionChainAbortRegistry.cancel(runId?.trim() || undefined);
  return { ok: true, cancelled };
}

export { ActionChainValidationError };
