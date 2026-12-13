import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { clearUsageCachesForTest, getHostOAuthQuotas } from '../src/usage.ts';

test('a stalled WHAM cannot starve the Issue #42 cold local quota deadline', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'hp-offline-'));
  const previous = { ...process.env };
  Object.assign(process.env, { HOME: root, USERPROFILE: root, CODEX_HOME: root, CLAUDE_CONFIG_DIR: join(root, 'claude'), GH_TOKEN: 'fixture' });
  clearUsageCachesForTest();
  t.after(() => {
    clearUsageCachesForTest();
    for (const k of ['HOME', 'USERPROFILE', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'GH_TOKEN']) {
      if (previous[k] === undefined) delete process.env[k];
      else process.env[k] = previous[k];
    }
    rmSync(root, { recursive: true, force: true });
  });
  mkdirSync(join(root, 'sessions'));
  writeFileSync(join(root, 'auth.json'), JSON.stringify({ tokens: { account_id: 'current', access_token: 'fixture' } }));
  writeFileSync(join(root, 'sessions', 'rollout-test.jsonl'), JSON.stringify({ type: 'token_count', rate_limits: { primary: { used_percent: 28 } } }));
  let signal: AbortSignal | null | undefined;
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    if (!String(url).endsWith('/wham/usage')) return new Response(null, { status: 503 });
    signal = options.signal;
    return new Promise<Response>(() => {}); // Intentionally ignore cancellation.
  });
  const read = () => getHostOAuthQuotas().quotas.find((q) => q.source === 'codex');
  assert.equal(read(), undefined);
  await t.waitFor(() => assert.equal(read()?.usedPct, 28), { timeout: 2_000 });
  assert.equal(signal?.aborted, true);
});
