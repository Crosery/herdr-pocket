import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { HcAdapter } from '../src/hc.ts';

// Match the real hc 0.1.23 parser: uppercase keys fold to lowercase, and
// unsupported names reject the entire key list before the first write.
function core(t: TestContext, failure = '') {
  const home = mkdtempSync(join(tmpdir(), 'hp-literal-'));
  const bin = join(home, 'mock-core');
  const log = join(home, 'events.jsonl');
  writeFileSync(log, '');
  writeFileSync(bin, `#!/usr/bin/env node
const log = value => require('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(value)+'\\n');
const [verb, terminal, ...keys] = process.argv.slice(2);
const failure = ${JSON.stringify(failure)};
if (verb === 'keys') {
  const bad = keys.find(k => ['%', '中', '+', '_'].includes(k));
  if (bad) {
    log({rejected: bad});
    console.error(JSON.stringify({error:{kind:failure === 'io' ? 'unavailable' : 'invalid_params',message:'unknown key '+JSON.stringify(bad)+' (try enter, esc, up, ctrl+c, alt+x, f5, a)'}}));
    process.exit(6);
  }
  log({typed:keys.map(k => k === 'space' ? ' ' : k === 'enter' ? '\\r' : k.startsWith('shift+') ? k.slice(6).toUpperCase() : k.toLowerCase()).join('')});
} else if (verb === 'connect') {
  require('node:readline').createInterface({input:process.stdin}).on('line', line => {
    const {id,method,params} = JSON.parse(line);
    if (method === 'terminal.list') {
      console.log(JSON.stringify({id,result:{terminals:[{address:'pane',state:'live',pid:12,foreground:{name:'zsh',argv:['-zsh'],pid:12}}]}}));
      return;
    }
    log({method,params});
    if (failure === 'lost-reply') process.exit(1);
    console.log(JSON.stringify({id,result:{status:null,turn:0,started:null}}));
  });
} else { log({unexpected:verb}); process.exit(1); }
`, { mode: 0o755 });
  const hc = new HcAdapter(bin);
  hc.terminals.set('pane', { address: 'pane', state: 'live', pid: 12, foreground: { name: 'zsh', argv: ['-zsh'], pid: 12 } });
  hc['screens'].paste = async () => { throw new Error('attach unavailable'); };
  t.after(() => { hc.stop(); rmSync(home, { recursive: true, force: true }); });
  return { hc, events: () => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) };
}

const unavailable = { skip: process.platform === 'win32' };
const text = "printf '%s\\n' 'MiXeD 100% 中 文 + _'";

test('rejected shell key names use the exact literal payload once without a peer caller or force', unavailable, async t => {
  const { hc, events } = core(t);
  await hc.sendShell('pane', text);
  const writes = events().filter(e => !e.rejected);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].method, 'terminal.send');
  assert.deepEqual(writes[0].params, { terminal: 'pane', text, caller: null });
});

test('letter keys preserve case for case-sensitive paths and identifiers', unavailable, async t => {
  const { hc, events } = core(t);
  await hc.sendShell('pane', 'echo AaZ');
  assert.deepEqual(events(), [{ typed: 'echo AaZ\r' }]);
});

for (const failure of ['io', 'lost-reply', 'no-enter']) {
  test(`literal shell recovery does not replay or append Enter after ${failure}`, unavailable, async t => {
    const { hc, events } = core(t, failure);
    await assert.rejects(hc.sendShell('pane', text, failure !== 'no-enter'));
    assert.equal(events().filter(e => !e.rejected).length, failure === 'lost-reply' ? 1 : 0);
  });
}
