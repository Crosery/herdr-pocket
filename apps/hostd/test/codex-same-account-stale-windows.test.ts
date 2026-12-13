import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { clearUsageCachesForTest, getDefaultOmpQuotas, getHostOAuthQuotas, refreshHostOAuthQuotas } from '../src/usage.ts';

test('WHAM transient failures keep the last verified windows only for the active Codex identity', async t => {
  const home = mkdtempSync(join(tmpdir(), 'pocket-stale-'));
  const dir = join(home, '.codex');
  mkdirSync(dir);
  const env = { HOME: home, USERPROFILE: home, CODEX_HOME: dir, GH_CONFIG_DIR: join(home, '.gh'), CLAUDE_CONFIG_DIR: join(home, '.claude') };
  const original = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
  clearUsageCachesForTest();
  Object.assign(process.env, env);
  t.after(() => {
    clearUsageCachesForTest();
    for (const [key, value] of Object.entries(original)) value === undefined ? delete process.env[key] : process.env[key] = value;
    rmSync(home, { recursive: true, force: true });
  });
  let reply = 200;
  const login = (id: string, generation: number) => {
    const path = join(dir, 'auth.json');
    writeFileSync(path + '.new', JSON.stringify({ auth_mode: 'chatgpt', email: 'same@example.com', tokens: { account_id: id, access_token: ['unit', generation].join('.') } }));
    renameSync(path + '.new', path);
  };
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (!String(url).endsWith('/wham/usage')) return new Response(null, {status: 503});
    if (!reply) throw new TypeError('offline');
    if (reply === 204) return Response.json({});
    return reply === 200 ? Response.json({ rate_limit: { primary: { used_percent: 11 }, secondary: { used_percent: 6 } } }) : new Response(null, {status: reply});
  });
  const bars = async () => (await refreshHostOAuthQuotas()).quotas.filter(b => b.source === 'codex');
  login('one', 1);
  assert.deepEqual((await bars()).map(b => b.usedPct), [11, 6]);
  for (reply of [429, 500, 503, 0, 204]) {
    const old = await bars();
    assert.deepEqual(old.map(b => [b.usedPct, b.stale]), [[11, true], [6, true]]);
    assert.equal(getHostOAuthQuotas().accounts?.find(a => a.source === 'codex')?.stale, true);
    assert.equal((await getDefaultOmpQuotas()).filter(b => b.source === 'codex' && b.stale).length, 2);
  }
  login('one', 2);
  assert.deepEqual((await bars()).map(b => [b.usedPct, b.stale]), [[11, true], [6, true]]);
  reply = 200;
  assert.equal((await bars()).filter(b => !b.stale).length, 2);
  reply = 429;
  login('two', 3);
  for (let i = 0; i < 1024; i++) assert.equal(getHostOAuthQuotas().quotas.some(b => b.source === 'codex'), false);
  assert.deepEqual(await bars(), []);
  reply = 200;
  assert.equal((await bars()).length, 2);
  reply = 401;
  assert.deepEqual(await bars(), []);
  assert.equal(getHostOAuthQuotas().accounts?.find(a => a.source === 'codex')?.status, 'expired');
  reply = 503;
  assert.deepEqual(await bars(), []);
});
