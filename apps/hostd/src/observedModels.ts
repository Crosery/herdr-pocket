import type { Agent } from "@herdr-pocket/protocol";

export const binding = (a: Agent) =>
  JSON.stringify([a.key, a.harness, a.programPid, a.sessionKey, a.sessionClearedAt, a.isShell, a.exitedToShell]);

type Selection = { currentModel?: string; currentThinking?: string };
type RecordEntry = { identity: string; rawModel?: string; rawThinking?: string; screen: Selection; generation: symbol };

/** Raw session metadata is the baseline. Only observations, never requested commands, override it. */
export class ObservedModels {
  private records = new Map<string, RecordEntry>();

  prune(keys: Set<string>) {
    for (const k of this.records.keys()) if (!keys.has(k)) this.records.delete(k);
  }

  private record(a: Agent) {
    const r = this.records.get(a.key);
    return r?.identity === binding(a) ? r : undefined;
  }

  version(a: Agent) {
    return this.record(a)?.generation;
  }
  selection(a: Agent) {
    return this.record(a)?.screen;
  }
  invalidate(a: Agent) {
    const r = this.record(a);
    if (r) r.generation = Symbol();
  }

  observe(a: Agent, value: Selection, expected = this.version(a)): boolean {
    const r = this.record(a);
    if (!r || r.generation !== expected) return false;
    const model = value.currentModel ?? r.screen.currentModel;
    const thinking =
      value.currentThinking ??
      (value.currentModel && model !== r.screen.currentModel ? undefined : r.screen.currentThinking);
    if (model === r.screen.currentModel && thinking === r.screen.currentThinking) return false;
    r.screen = { currentModel: model, currentThinking: thinking };
    r.generation = Symbol();
    return true;
  }

  project(a: Agent): Agent {
    const identity = binding(a);
    let r = this.record(a);
    if (!r) {
      r = { identity, screen: {}, generation: Symbol() };
      this.records.set(a.key, r);
    }
    if (r.rawModel !== a.model || r.rawThinking !== a.thinkingLevel) r.generation = Symbol();
    if (r.rawModel !== a.model && a.model && a.model !== r.screen.currentModel) r.screen = {};
    if (r.rawThinking !== a.thinkingLevel && a.thinkingLevel) delete r.screen.currentThinking;
    r.rawModel = a.model;
    r.rawThinking = a.thinkingLevel;
    return {
      ...a,
      ...(r.screen.currentModel ? { model: r.screen.currentModel } : {}),
      ...(r.screen.currentThinking ? { thinkingLevel: r.screen.currentThinking } : {}),
    };
  }
}
