import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { WORKSPACE_PATH } from '@herdr-pocket/protocol';
import { liveStore, settingsStore } from '../src/lib/store.ts';
import { startRelayLink, stopRelayLink } from '../src/lib/relay.ts';
import { createTaskCard, deleteTaskCard, recordTaskExecutionResult, syncTaskBoard, taskBoardStore } from '../src/lib/taskBoardStore.ts';
import { addAssistantSource, assistantSourcesStore, removeAssistantSource, setPocketInternalSourceEnabled } from '../src/lib/assistantSourcesStore.ts';

// Resolve relay persistence modules directly (pure node:sqlite + node:crypto; zero `ws` dependency
// so isolated apps/desktop CI runs without installing root workspace packages).
const storeModule = '../../relay/src/store.ts';
const configStoreModule = '../../relay/src/assistant/configstore.ts';

test('two viewer profiles share a sealed task, linked releases feed and deletes over real loopback HTTP', async t => {
  const { Store } = await import(storeModule);
  const { Sealer, ConfigError } = await import(configStoreModule);
  const store = new Store(':memory:');
  const sealer = new Sealer(null);
  const workspace = store.workspace(sealer);

  const httpServer = createServer(async (req, res) => {
    const authHeader = req.headers.authorization ?? '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const device = token ? store.deviceByToken(token) : null;
    if (!device || device.kind !== 'viewer') {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname !== WORKSPACE_PATH) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not_found' }));
      return;
    }
    try {
      if (req.method === 'GET') {
        const after = Number(url.searchParams.get('after') ?? '0') || 0;
        const page = workspace.page(after);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(page));
        return;
      }
      if (req.method === 'POST') {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.from(c));
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const { receipt } = workspace.write(body);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(receipt));
        return;
      }
      res.writeHead(405).end();
    } catch (err) {
      const status = err instanceof ConfigError ? err.status : 500;
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: (err as Error).message }));
    }
  });
  await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', resolve));
  const port = (httpServer.address() as AddressInfo).port;
  const server = `http://127.0.0.1:${port}`;
  const storage = new Map<string, string>();
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, v),
      removeItem: (k: string) => storage.delete(k),
    },
  });
  const settings = settingsStore.get();
  t.after(async () => {
    stopRelayLink();
    settingsStore.set(settings);
    await new Promise<void>(resolve => httpServer.close(() => resolve()));
    store.close();
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  });
  const viewer = () => store.createDevice({ kind: 'viewer', name: 'test' });
  const a = viewer(), b = viewer();
  const connect = async (profile: typeof a) => {
    stopRelayLink();
    settingsStore.set({ server, deviceId: profile.device.id });
    startRelayLink(server, profile.token);
    await syncTaskBoard();
  };
  await connect(a);
  const card = createTaskCard({ title: 'profile test', goal: 'deliver', trace: { sessionSnapshot: { agentKey: 'fixture/hc:t', title: 'archived', capturedAt: 1 }, messages: [] } });
  recordTaskExecutionResult(card.id, 'done', { role: 'result', messageText: 'saved' });
  setPocketInternalSourceEnabled(false);
  const src = addAssistantSource({ kind: 'github', name: 'upstream', target: 'owner/project', feedKind: 'github-releases' });
  await syncTaskBoard();
  const first = taskBoardStore.get().tasks[0]!;
  assert.ok(first.trace?.cloudSyncedAt, JSON.stringify(taskBoardStore.get().sync));
  assert.equal(taskBoardStore.get().sync?.pending, 0);
  await connect(b);
  assert.deepEqual(taskBoardStore.get().tasks[0], first);
  assert.equal(assistantSourcesStore.get().pocketInternalEnabled, false);
  assert.equal(taskBoardStore.get().feeds[0]?.kind, 'github-releases');
  deleteTaskCard(card.id); removeAssistantSource(src.id); await syncTaskBoard();
  await connect(a);
  assert.equal(taskBoardStore.get().tasks.length, 0);
  assert.equal(taskBoardStore.get().feeds.length, 0);
  assert.equal(assistantSourcesStore.get().sources.length, 0);
  assert.ok(['online', 'connecting'].includes(liveStore.get().link));
});
