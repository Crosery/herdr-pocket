import assert from 'node:assert/strict';
import { test } from 'node:test';
import { interactiveAgentPtyArgv, launcherName } from '../src/agentPty.ts';
import { NoDesktopApp } from '../src/create.ts';
import type { HcTerminal } from '../src/hc.ts';
import { Host } from '../src/host.ts';

const address = 't2';
const owner = 41;
const shells = [String.raw`C:\Windows\System32\CMD.EXE`, 'powershell.exe', 'pwsh.exe'];
const boundaries = ['run', 'list', 'paste', 'enter'] as const;
type Boundary = typeof boundaries[number];
type Change = 'unchanged' | 'recreated' | 'other-owner' | 'other-launcher' | 'other-label' | 'other-argv';

async function replay(shell: string, boundary: Boundary, change: Change) {
  const h = new Host({ config: { server: 'http://localhost:9', token: 'fixture', deviceId: 'd', name: 'test' }, autoStartUniflo: false, log() {} });
  const hc = h.hc;
  function snapshot(phase: 'owner' | 'child', changed = false): HcTerminal {
    const other = changed && change === 'other-launcher';
    const program = other || (changed && change === 'other-argv') ? 'codex' : 'claude';
    const label = other || (changed && change === 'other-label') ? 'codex' : 'claude';
    const argv = interactiveAgentPtyArgv([`${program}.cmd`], 'win32', shell);
    return {
      address, pid: owner + Number(changed && change === 'other-owner'),
      created_ms: changed && change === 'recreated' ? 12 : 11,
      argv, state: 'live', labels: { 'pocket.launcher': label },
      foreground: phase === 'owner' ? { pid: owner, argv } : { pid: process.pid, argv: ['node.exe', 'fixture.mjs'] },
    };
  }
  h.sources = ['hc'];
  h.app.create = async () => { throw new NoDesktopApp(); };
  h['refreshNames'] = async () => {};
  Object.assign(h, { launchersCache: { at: Date.now(), list: Promise.resolve([{ id: 'claude', label: 'Claude', takesTask: true }]) } });
  h.firstTaskOptions = { minMs: 0, stableMs: 0, pollMs: 1, timeoutMs: 1500 };
  let lists = 0;
  let gets = 0;
  let starts = 0;
  const writes: string[] = [];
  hc['oneShot'] = async method => {
    if (method === 'terminal.run') {
      starts++;
      // A legacy launch only has an address. The first post-create list is then authoritative.
      return { result: boundary === 'run' ? snapshot('owner') : { address } };
    }
    if (method === 'terminal.list') {
      ++lists;
      const waiting = boundary === 'list' && lists === 1;
      return { result: { terminals: [waiting ? snapshot('owner') : snapshot('child', boundary === 'list' || boundary === 'run')] } };
    }
    assert.equal(method, 'terminal.get');
    return { result: snapshot('child', ++gets === 2 || boundary !== 'enter') };
  };
  hc.read = async () => ({ text: 'ready\n> ' });
  hc.dismissSubscreens = async () => 'none';
  const screens = hc['screens'];
  screens['activeRaw'].set(address, new Set([{ channel: 5, cols: 80, rows: 24, bracketedPaste: false, automaticInput: false }]));
  screens['send'] = (_channel, _kind, data) => { writes.push(data.toString()); return true; };
  try {
    const result = await h['handlers']['agent.create']!({ launcher: 'claude', task: 'fixture' }, 'phone') as { task: string };
    assert.equal(starts, 1);
    assert.deepEqual(writes, change === 'unchanged' ? ['fixture', '\r'] : boundary === 'enter' ? ['fixture'] : []);
    assert.equal(result.task, change === 'unchanged' ? 'typed' : 'failed');
    if (change !== 'unchanged' && (boundary === 'run' || boundary === 'list')) assert.equal(gets, 0);
  } finally {
    h.stop();
  }
}

for (const shell of shells) {
  for (const boundary of boundaries) {
    test(`${launcherName(shell)}: bind identity before ${boundary} and reject independent PTY and launcher changes`, async () => {
      const changes: Change[] = ['unchanged', 'recreated', 'other-owner', 'other-launcher', 'other-label', 'other-argv'];
      await Promise.all(changes.map(change => replay(shell, boundary, change)));
    });
  }
}

test('a different known foreground must not receive the initial task under a stale original launcher label', async () => {
  const { typeFirstTask } = await import('../src/firsttask.ts');
  const initial = { address, pid: owner, created_ms: 11, labels: { 'pocket.launcher': 'claude' } };
  for (const argv of [['codex.exe'], ['node.exe', 'C:/Tools/node_modules/@openai/codex/bin/codex.js']]) {
    let now = 0;
    const writes: string[] = [];
    const result = await typeFirstTask('fixture', {
      initial, launcher: 'claude',
      terminal: async () => ({ ...initial, foreground: { pid: 78, argv } }),
      screen: async () => 'ready', type: async text => { writes.push(text); },
      now: () => now, sleep: async ms => { now += ms; },
    }, { stableMs: 0, minMs: 0 });
    assert.deepEqual(writes, []);
    assert.equal(result.ok, false);
  }
});
