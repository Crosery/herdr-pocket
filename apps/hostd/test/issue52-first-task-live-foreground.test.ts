import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { HcAdapter, type HcTerminal } from '../src/hc.ts';
import { typeFirstTask } from '../src/firsttask.ts';

const address = 't1';
const task = 'first task';
function running(): HcTerminal {
  return {
    address, state: 'live', created_ms: 100, pid: 41, labels: { 'pocket.launcher': 'codex' },
    foreground: { pid: 42, argv: ['codex'], name: 'codex' }, status: { app: 'codex', state: 'idle' },
  };
}
function exited(): HcTerminal {
  return { ...running(), foreground: { pid: 41, argv: ['/bin/zsh', '-i'], name: 'zsh' } };
}

// Keep the subscription stale. Exercise the real paste implementation down to the framed write.
function fixture(t: TestContext, lookup: (index: number) => unknown) {
  const probes: number[] = [];
  const alive = new Set([41, 42]);
  t.mock.method(process, 'kill', (pid: number, signal: number) => {
    assert.equal(signal, 0);
    probes.push(pid);
    if (!alive.has(pid)) throw Object.assign(new Error('gone'), { code: 'ESRCH' });
    return true;
  });
  const hc = new HcAdapter('unused-hc-fixture');
  t.after(() => hc.stop());
  hc.terminals.set(address, running());
  hc.dismissSubscreens = async () => 'none';
  const events: string[] = [];
  let reads = 0;
  hc['oneShot'] = async (method, params) => {
    events.push(method);
    assert.equal(method, 'terminal.get');
    assert.deepEqual(params, { terminal: address });
    return lookup(++reads);
  };
  const screens = hc['screens'];
  screens['activeRaw'].set(address, new Set([
    { channel: 7, cols: 80, rows: 24, bracketedPaste: false, automaticInput: false },
  ]));
  screens['send'] = (channel, kind, data) => {
    assert.equal(channel, 7);
    assert.equal(kind, 0);
    events.push(data.toString());
    return true;
  };
  const firstTask = () => typeFirstTask(task, {
    terminal: async () => hc.terminals.get(address), screen: async () => 'ready',
    type: (text, target) => hc.send(address, text, true, { harness: 'codex' }, target),
    now: () => 0, sleep: async () => { throw new Error('unexpected retry'); },
  }, { minMs: 0, stableMs: 0 });
  return { hc, screens, events, firstTask, alive, probes };
}

test('first task fails before any text when a stale subscription still shows the exited CLI', async t => {
  const { firstTask, events } = fixture(t, () => ({ result: exited() }));
  assert.equal((await firstTask()).ok, false);
  assert.deepEqual(events, ['terminal.get']);
});

test('a separate live lookup blocks Enter if the CLI quit after receiving the text', async t => {
  const { firstTask, events } = fixture(t, n => ({ result: n === 1 ? running() : exited() }));
  assert.equal((await firstTask()).ok, false);
  assert.deepEqual(events, ['terminal.get', task, 'terminal.get']);
});

test('a stable CLI receives the first task and Enter exactly once', async t => {
  const { firstTask, events } = fixture(t, () => ({ result: running() }));
  assert.equal((await firstTask()).ok, true);
  assert.deepEqual(events, ['terminal.get', task, 'terminal.get', '\r']);
});

test('an absent or ambiguous live target never falls back to cached foreground or a replay', async t => {
  const replies = [
    undefined, { error: { message: 'timeout' }, result: running() }, { result: null },
    ...[
      { state: 'finished' }, { state: undefined }, { address: 'other' }, { pid: 40 }, { created_ms: 101 },
      { foreground: null }, { foreground: { argv: ['codex'] } }, { foreground: { pid: 42 } },
      { foreground: { pid: 43, argv: ['codex'] } }, { foreground: { pid: 42, argv: ['zsh'] } },
      { foreground: { pid: 42, argv: ['other'] } },
    ].map(overrides => ({ result: { ...running(), ...overrides } })),
  ];
  for (const reply of replies) {
    const { hc, events } = fixture(t, () => reply);
    await assert.rejects(hc.send(address, task, false), /foreground/);
    assert.deepEqual(events, ['terminal.get']);
  }
});

test('custom session and editor checks cannot replace or run after the live Enter gate', async t => {
  let stillRunning = true;
  const { hc, events } = fixture(t, () => ({ result: stillRunning ? running() : exited() }));
  await assert.rejects(hc.send(address, task, true, {
    checkTarget: () => { events.push('session'); },
    beforeEnter: async () => { events.push('editor'); stillRunning = false; },
  }), /foreground/);
  assert.deepEqual(events, ['terminal.get', 'session', task, 'editor', 'terminal.get']);
});

test('clearing a slash prompt does not authorize typing after the foreground changes', async t => {
  const { hc, events } = fixture(t, n => ({ result: n === 1 ? running() : exited() }));
  await assert.rejects(hc.send(address, '/status', false, { clearPrompt: true }), /foreground/);
  assert.deepEqual(events, ['terminal.get', '\x05\x15', 'terminal.get']);
});

test('a raw channel detached during a live lookup cannot receive text', async t => {
  const { hc, screens, events } = fixture(t, () => {
    screens['activeRaw'].delete(address);
    return { result: running() };
  });
  await assert.rejects(hc.send(address, task, false), /closed/);
  assert.deepEqual(events, ['terminal.get']);
});

test('a retired agent cannot receive text even when hc get and subscription agree', async t => {
  const { firstTask, events, alive, probes } = fixture(t, () => ({ result: running() }));
  alive.delete(42);
  assert.equal((await firstTask()).ok, false);
  assert.deepEqual(events, ['terminal.get']);
  assert.ok(probes.includes(42));
});

test('the OS also has to confirm the foreground PID after the text, immediately before Enter', async t => {
  const { firstTask, events, alive, probes } = fixture(t, n => {
    if (n === 2) alive.delete(42);
    return { result: running() };
  });
  assert.equal((await firstTask()).ok, false);
  assert.deepEqual(events, ['terminal.get', task, 'terminal.get']);
  assert.deepEqual(probes.filter(pid => pid === 42), [42, 42]);
});

test('the inspected prompt cannot be retargeted to a replacement process while reading its screen', async t => {
  const replacement = { ...running(), foreground: { pid: 43, argv: ['codex'] } };
  const { hc, events, alive } = fixture(t, () => ({ result: replacement }));
  alive.add(43);
  const result = await typeFirstTask(task, {
    terminal: async () => hc.terminals.get(address),
    screen: async () => { hc.terminals.set(address, replacement); return 'ready'; },
    type: (text, target) => hc.send(address, text, true, { harness: 'codex' }, target),
    now: () => 0, sleep: async () => { throw new Error('unexpected retry'); },
  }, { minMs: 0, stableMs: 0 });
  assert.equal(result.ok, false);
  assert.deepEqual(events, ['terminal.get']);
});
