import assert from 'node:assert/strict';
import test from 'node:test';
import { AiBrowserEngine } from '../src/aiBrowserEngine.ts';

test('concurrent preview requests share captures, bound all spaces and discard a retired tab or blackout result', async () => {
  const sessions = new Map<string, any>();
  const pool = {
    onPopupCreated: () => () => {}, onTargetDestroyed: () => () => {},
    resolveBinaryInfo: async () => ({}), get: (key: string) => sessions.get(key),
  };
  const engine: any = new AiBrowserEngine({ pool: pool as any, profileRoot: 'fixture' });
  engine.summarizeSpace = (space: any) => ({ id: space.id });
  let resolve!: (value: string) => void;
  const release = new Promise<string>(done => { resolve = done; });
  const counts = new Map<string, number>();
  const spaces: any[] = [];
  for (let i = 0; i < 24; i++) {
    const key = `preview-${i}`;
    const session = { captureThumbnail() {
      counts.set(key, (counts.get(key) || 0) + 1);
      return release;
    } };
    sessions.set(key, session);
    const space = { id: key, activePage: key, pages: [{ label: key, portalKey: key }], pool };
    engine.spaces.set(key, space);
    spaces.push(space);
  }
  const requests = Array.from({ length: 256 }, () => engine.getStatus({ includePreviews: true }));
  await new Promise(resolve => setImmediate(resolve));
  engine.captureThumbnailAsync(spaces[0], sessions.get(spaces[0].id));
  engine.setSpaceAuthBlackout(spaces[0], true);
  engine.setSpaceAuthBlackout(spaces[0], false);
  sessions.delete(spaces[1].id);
  engine.spaces.delete(spaces[2].id);
  const jobs = [...counts.values()];
  resolve('data:image/jpeg;base64,AA==');
  await Promise.all(requests);
  assert.equal(jobs.length, 6);
  assert.ok(jobs.every(n => n === 1));
  assert.ok(spaces.slice(0, 3).every(s => !s.lastPreviewDataUrl));
  assert.ok(spaces.slice(3, 6).every(s => s.lastPreviewDataUrl));
  await engine.getStatus({ includePreviews: true });
  assert.ok(counts.size > 6, 'a later pass must service previously deferred sessions');
});
