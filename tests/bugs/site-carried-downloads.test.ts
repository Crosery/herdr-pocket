import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { stripTypeScriptTypes } from 'node:module';
import { SITE, releaseAssetUrl } from '../../apps/site/src/config.ts';

test('site keeps the pinned per-platform filename if GitHub cannot return the latest release', async () => {
  const source = readFileSync(new URL('../../apps/site/src/sections.ts', import.meta.url), 'utf8');
  const fn = source.slice(source.indexOf('function initDownloads()'), source.indexOf('export function initDesktopShowcase'));
  const pinned = releaseAssetUrl('-macos-arm64.dmg', '1.2.3');
  const link = { href: pinned, dataset: { asset: '-macos-arm64.dmg' } };
  const payload = { SITE: { ...SITE, latestVersion: '1.2.4' }, releaseAssetUrl,
    $: () => null, $$: () => [link], detectVisitorOs: () => null, fetch: async () => ({ ok: false }) };
  runInNewContext(stripTypeScriptTypes(fn) + '\ninitDownloads()', payload);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(link.href, pinned);
});
