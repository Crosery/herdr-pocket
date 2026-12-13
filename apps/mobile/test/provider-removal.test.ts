import test from 'node:test';
import assert from 'node:assert/strict';
// Metro and tsconfig alias the shared package; standalone node:test needs the same resolution.
const moduleId = 'node:module';
const { registerHooks } = await import(moduleId);
const proto = new URL('../../../packages/protocol/src/index.ts', import.meta.url).href;
registerHooks({ resolve(id: string, context: object, next: (id: string, ctx: object) => unknown) {
  return next(id === '@herdr-pocket/protocol' ? proto : id, context);
} });
const { mockConfig } = await import('../src/lib/mockConfig.ts');

test('mobile mock hides a removed server provider and supports server reset', async () => {
  mockConfig.restart();
  const original = await mockConfig.view();
  const hidden = await mockConfig.change({rev:original.rev, providers:[{id:'custom',remove:true}],models:[]});
  assert.equal(hidden.providers.some(p => p.id==='custom'),false);
  assert.deepEqual(hidden.models,[]);
  const restored = await mockConfig.change({rev:hidden.rev,providers:[{id:'custom',reset:true}]});
  assert.deepEqual(restored.models,original.models);
  assert.deepEqual(restored.providers,original.providers);
});
