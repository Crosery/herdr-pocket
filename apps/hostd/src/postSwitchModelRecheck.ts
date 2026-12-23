import {
  isModelSelectionCurrent,
  parseTerminalModelAndThinking,
  sameModelId,
  type Agent,
} from "@herdr-pocket/protocol";
import {
  binding,
  reconcilePostSwitchObservedModel,
  type ObservedModels,
} from "./observedModels.ts";

export const POST_SWITCH_MODEL_RECHECK_DELAYS_MS = [350, 900, 1800] as const;
export const RECENT_SEND_RESCAN_WINDOW_MS = 15_000;

export interface PostSwitchModelRecheckRequest {
  agent: Agent;
  originalBinding: string;
  version: symbol | undefined;
  requested: { modelId?: string; thinkingLevel?: string };
  requestedModel?: string;
  requestedThinking?: string;
  previousModel?: string;
  previousThinking?: string;
  exactProvider: boolean;
}

export interface PostSwitchModelRecheckEntry {
  binding: string;
  version: symbol | undefined;
  requested: { modelId?: string; thinkingLevel?: string };
  requestedModel?: string;
  requestedThinking?: string;
  previousModel?: string;
  previousThinking?: string;
  exactProvider: boolean;
  timer: NodeJS.Timeout | null;
}

export interface PostSwitchModelRecheckerDeps {
  isStopped: () => boolean;
  resolve: (agentKey: string) => Agent;
  readModelText: (agent: Agent) => Promise<string>;
  observedModels: ObservedModels;
  onObserved: (agent: Agent) => void;
}

type Selection = { currentModel?: string; currentThinking?: string };

/**
 * Tracks bounded async terminal-footer rechecks after `agent.setModel` returns
 * `application: "submitted"` (when the initial ~160ms receipt window missed a
 * slower TUI repaint). Keeps background screen scans from prematurely latching
 * a stale pre-switch footer and rotating `ObservedModels` generation before the
 * delayed repaint arrives.
 */
export class PostSwitchModelRechecker {
  private readonly entries = new Map<string, PostSwitchModelRecheckEntry>();
  private readonly deps: PostSwitchModelRecheckerDeps;

  constructor(deps: PostSwitchModelRecheckerDeps) {
    this.deps = deps;
  }

  get size(): number {
    return this.entries.size;
  }

  has(agentKey: string): boolean {
    return this.entries.has(agentKey);
  }

  get(agentKey: string): PostSwitchModelRecheckEntry | undefined {
    return this.entries.get(agentKey);
  }

  clear(agentKey: string): void {
    const entry = this.entries.get(agentKey);
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    this.entries.delete(agentKey);
  }

  clearAll(): void {
    for (const entry of this.entries.values()) {
      if (entry.timer) clearTimeout(entry.timer);
    }
    this.entries.clear();
  }

  prune(liveKeys: ReadonlySet<string>): void {
    for (const key of [...this.entries.keys()]) {
      if (!liveKeys.has(key)) this.clear(key);
    }
  }

  /**
   * Reconciles a background screen-scan footer observation against any active
   * post-switch recheck for the same agent binding. Returns `shouldObserve: false`
   * when a stale or partial pre-switch footer would otherwise bump generation.
   */
  reconcileScreenObservation(
    agent: Agent,
    rawObs: Selection,
  ): { observation: Selection; shouldObserve: boolean; confirmed: boolean } {
    const entry = this.entries.get(agent.key);
    if (!entry || entry.binding !== binding(agent)) {
      return { observation: rawObs, shouldObserve: true, confirmed: false };
    }
    const observation = reconcilePostSwitchObservedModel({
      exactProvider: entry.exactProvider,
      observed: rawObs,
      requestedModel: entry.requestedModel,
      requestedThinking: entry.requestedThinking,
      previousModel: entry.previousModel,
      previousThinking: entry.previousThinking,
    });
    const confirmed = isModelSelectionCurrent(entry.requested, observation);
    return { observation, shouldObserve: confirmed, confirmed };
  }

  /**
   * Observes a background screen-scan footer (unless suppressed by a pending
   * recheck) and clears the recheck entry once the requested selection matches.
   */
  observeScreenFooter(
    agent: Agent,
    footerText: string,
    inPanel: boolean,
    modelVersion: symbol | undefined,
  ): boolean {
    if (inPanel) return false;
    const rawObs = parseTerminalModelAndThinking(agent.harness, footerText);
    const { observation, shouldObserve, confirmed } = this.reconcileScreenObservation(agent, rawObs);
    if (!shouldObserve) return false;
    const updated = this.deps.observedModels.observe(agent, observation, modelVersion);
    if (updated && confirmed) this.clear(agent.key);
    return updated;
  }

  schedule(opts: PostSwitchModelRecheckRequest): void {
    const agentKey = opts.agent.key;
    this.clear(agentKey);
    if (this.deps.isStopped()) return;
    const entry: PostSwitchModelRecheckEntry = {
      binding: opts.originalBinding,
      version: opts.version,
      requested: opts.requested,
      requestedModel: opts.requestedModel,
      requestedThinking: opts.requestedThinking,
      previousModel: opts.previousModel,
      previousThinking: opts.previousThinking,
      exactProvider: opts.exactProvider,
      timer: null,
    };
    this.entries.set(agentKey, entry);

    const resolveLive = (): Agent | null => {
      if (this.deps.isStopped() || this.entries.get(agentKey) !== entry) return null;
      let live: Agent;
      try {
        live = this.deps.resolve(agentKey);
      } catch {
        if (this.entries.get(agentKey) === entry) this.clear(agentKey);
        return null;
      }
      if (binding(live) !== entry.binding || this.deps.observedModels.version(live) !== entry.version) {
        if (this.entries.get(agentKey) === entry) this.clear(agentKey);
        return null;
      }
      return live;
    };

    const scheduleStep = (attempt: number): void => {
      const delayMs = POST_SWITCH_MODEL_RECHECK_DELAYS_MS[attempt];
      if (delayMs === undefined || this.deps.isStopped() || this.entries.get(agentKey) !== entry) {
        if (this.entries.get(agentKey) === entry) this.clear(agentKey);
        return;
      }
      entry.timer = setTimeout(() => {
        entry.timer = null;
        void runStep(attempt);
      }, delayMs);
      entry.timer.unref?.();
    };

    const runStep = async (attempt: number): Promise<void> => {
      const live = resolveLive();
      if (!live) return;
      const text = await this.deps.readModelText(live).catch(() => "");
      const liveAfter = resolveLive();
      if (!liveAfter) return;
      const raw = parseTerminalModelAndThinking(liveAfter.harness, text);
      const reconciled = reconcilePostSwitchObservedModel({
        exactProvider: entry.exactProvider,
        observed: raw,
        requestedModel: entry.requestedModel,
        requestedThinking: entry.requestedThinking,
        previousModel: entry.previousModel,
        previousThinking: entry.previousThinking,
      });
      if (reconciled.currentModel || reconciled.currentThinking) {
        const matched = isModelSelectionCurrent(entry.requested, reconciled);
        const sameAsPreviousModel =
          Boolean(reconciled.currentModel && entry.previousModel) &&
          sameModelId(reconciled.currentModel, entry.previousModel);
        const progressed =
          matched ||
          Boolean(reconciled.currentModel && !sameAsPreviousModel) ||
          Boolean(
            reconciled.currentThinking &&
              reconciled.currentThinking.toLowerCase() !== entry.previousThinking?.toLowerCase(),
          );
        if (progressed) {
          const observed = this.deps.observedModels.observe(liveAfter, reconciled, entry.version);
          if (observed || matched) this.deps.onObserved(liveAfter);
          if (matched) {
            if (this.entries.get(agentKey) === entry) this.clear(agentKey);
            return;
          }
          if (observed) entry.version = this.deps.observedModels.version(liveAfter);
        }
      }
      scheduleStep(attempt + 1);
    };

    scheduleStep(0);
  }
}
