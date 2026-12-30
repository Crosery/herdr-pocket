import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

const { WorkspaceStore } = await import(new URL("../../../apps/relay/src/assistant/workspace.ts", import.meta.url).href);
const { Sealer } = await import(new URL("../../../apps/relay/src/assistant/configstore.ts", import.meta.url).href);
const { createStore } = await import(new URL("../node_modules/zustand/vanilla.js", import.meta.url).href);

export function createInMemoryRelayWorkspace() {
  const db = new DatabaseSync(":memory:");
  const store = new WorkspaceStore(db, new Sealer(null));
  return { store, close: () => db.close() };
}

export { createStore, randomUUID };
