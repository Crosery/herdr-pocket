import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agentPtyArgv, launcherName, returnedShell } from '../src/agentPty.ts';
import { NoDesktopApp } from '../src/create.ts';
import { typeFirstTask } from '../src/firsttask.ts';
import { HcAdapter, type HcTerminal } from '../src/hc.ts';
import { Host } from '../src/host.ts';
import { isActualBareShell } from '../src/sessionRestore.ts';

const shells = [String.raw`C:\Windows\System32\CMD.EXE`, 'powershell.exe', String.raw`C:\Program Files\PowerShell\7\pwsh.exe`];
const address = 't2';
const ownerPid = 41;
const childPid = 42;
function snapshot(shell: string, phase: 'owner' | 'child' | 'shim' | 'unknown'): HcTerminal {
  const argv = agentPtyArgv([String.raw`C:\Tools\claude.cmd`], 'win32', shell);
  const foreground = phase === 'owner' ? { pid: ownerPid, argv } : phase === 'child'
    ? { pid: childPid, argv: [String.raw`C:\Tools\node.exe`, 'fake-agent.mjs'] }
    : phase === 'shim' ? { pid: 43, argv: ['cmd.exe', '/c', 'claude.cmd'] } : null;
  return { address, state: 'live', created_ms: 123, pid: ownerPid, labels: { 'pocket.launcher': 'claude' }, argv, foreground };
}

for (const shell of shells) {
  const name = launcherName(shell).toLowerCase();
  test(`${name}: a wrapper is not an exited agent until this PTY has shown a non-shell foreground`, t => {
    const hc = new HcAdapter('unused');
    t.after(() => hc.stop());
    function update(term: HcTerminal) {
      hc['setAll']([term]);
      return hc.terminals.get(address)!;
    }
    for (const phase of ['owner', 'shim', 'unknown', 'owner'] as const) {
      const term = update(snapshot(shell, phase));
      const agent = HcAdapter.toAgent(term, 'device');
      assert.equal(returnedShell(term), undefined);
      assert.equal(agent.harness, 'claude');
      assert.ok(!agent.exitedToShell && !agent.isShell);
      assert.equal(agent.programPid, undefined);
      assert.equal(hc.isShell(address), false);
      assert.equal(isActualBareShell(term, agent), false);
    }
    const running = HcAdapter.toAgent(update(snapshot(shell, 'child')), 'device');
    assert.equal(running.harness, 'claude');
    assert.equal(running.programPid, childPid);
    update(snapshot(shell, 'unknown'));
    for (const status of [null, { app: 'claude', state: 'working' }, null]) {
      const term = update({ ...snapshot(shell, 'owner'), status });
      const agent = HcAdapter.toAgent(term, 'device');
      assert.equal(returnedShell(term), name);
      assert.equal(agent.harness, 'claude');
      assert.equal(agent.exitedToShell, true);
      assert.equal(agent.status, 'idle');
      assert.equal(agent.programPid, undefined);
      assert.equal(hc.isShell(address), true);
      assert.equal(isActualBareShell(term, agent), true);
    }
    assert.equal(HcAdapter.toAgent(update(snapshot(shell, 'child')), 'device').programPid, childPid);
    const fresh = { ...snapshot(shell, 'owner'), created_ms: 124 };
    assert.equal(returnedShell(update(fresh)), undefined);
    update(snapshot(shell, 'child'));
    const restarted = { ...snapshot(shell, 'owner'), pid: 77, foreground: { pid: 77, argv: fresh.argv } };
    assert.equal(returnedShell(update(restarted)), undefined);
    update(snapshot(shell, 'child'));
    hc['setAll']([]);
    assert.equal(returnedShell(update(snapshot(shell, 'owner'))), undefined);
  });

  test(`${name}: stable shell text and an idle hook cannot receive a task during a slow launch`, async () => {
    let clock = 0;
    const writes: number[] = [];
    const result = await typeFirstTask('fixture', {
      terminal: async () => ({ ...snapshot(shell, clock < 4900 ? 'owner' : clock < 7000 ? 'shim' : 'child'),
        status: { app: 'claude', state: 'idle' } }),
      screen: async () => 'ready\n> ',
      type: async (_text, target) => { writes.push(target.foreground!.pid!); },
      now: () => clock, sleep: async ms => { clock += ms; },
    });
    assert.equal(result.ok, true);
    assert.deepEqual(writes, [childPid]);
  });

  test(`${name}: observed child exit stops the first task even if hc returns separate objects`, async () => {
    let clock = 0;
    const writes: string[] = [];
    const result = await typeFirstTask('fixture', {
      terminal: async () => snapshot(shell, clock === 0 ? 'child' : clock === 700 ? 'unknown' : 'owner'),
      screen: async () => 'ready', type: async text => { writes.push(text); },
      now: () => clock, sleep: async ms => { clock += ms; },
    });
    assert.equal(result.ok, false);
    assert.equal(result.waitedMs, 1400);
    assert.match(!result.ok ? result.reason : '', /退出/);
    assert.deepEqual(writes, []);
  });
}

test('headless agent.create refreshes a cached owner even without a foreground event and verifies both writes', async t => {
  const h = new Host({ config: { server: 'http://localhost:9', token: 'fixture', deviceId: 'd', name: 'test' }, autoStartUniflo: false, log() {} });
  t.after(() => h.stop());
  h.sources = ['hc'];
  h.app.create = async () => { throw new NoDesktopApp(); };
  h.hc.docGet = async () => null;
  h['refreshNames'] = async () => {};
  Object.assign(h, { launchersCache: { at: Date.now(), list: Promise.resolve([{ id: 'claude', label: 'Claude', takesTask: true }]) } });
  h.firstTaskOptions = { minMs: 0, stableMs: 0, pollMs: 1, timeoutMs: 1500 };
  h.hc.spawnTerminal = async () => address;
  const owner = () => snapshot('cmd.exe', 'owner');
  const child = () => snapshot('cmd.exe', 'child');
  let polls = 0;
  const writes: string[] = [];
  h.hc['oneShot'] = async method => {
    if (method === 'terminal.list') return { result: { terminals: [++polls < 4 ? owner() : child()] } };
    assert.equal(method, 'terminal.get');
    writes.push(method);
    return { result: child() };
  };
  h.hc.read = async () => ({ text: 'fake agent ready\n> ' });
  h.hc.dismissSubscreens = async () => 'none';
  const screens = h.hc['screens'];
  screens['activeRaw'].set(address, new Set([{ channel: 7, cols: 80, rows: 24, bracketedPaste: false, automaticInput: false }]));
  screens['send'] = (_channel, _kind, data) => { writes.push(data.toString()); return true; };
  t.mock.method(process, 'kill', (pid: number, signal: number) => {
    assert.equal(pid, childPid);
    assert.equal(signal, 0);
    return true;
  });
  const result = await h['handlers']['agent.create']!({ launcher: 'claude', task: 'fixture' }, 'phone') as { task: string };
  assert.equal(result.task, 'typed');
  assert.deepEqual(writes, ['terminal.get', 'fixture', 'terminal.get', '\r']);
});

test('a reused terminal address cannot retarget the first task while waiting for the initial child', async () => {
  for (const change of [{ created_ms: 122 }, { pid: 777 }, { address: 't4' }]) {
    let clock = 0;
    const writes: string[] = [];
    const result = await typeFirstTask('fixture', {
      terminal: async () => clock ? { ...snapshot('cmd.exe', 'child'), ...change } : snapshot('cmd.exe', 'owner'),
      screen: async () => 'ready', type: async text => { writes.push(text); },
      now: () => clock, sleep: async ms => { clock += ms; },
    }, { minMs: 0, stableMs: 0 });
    assert.deepEqual(writes, []);
    assert.equal(result.ok, false);
  }
});

test('label-free desktop wrappers keep their launcher, ordinary shell commands do not acquire one', t => {
  const hc = new HcAdapter('unused');
  t.after(() => hc.stop());
  for (const shell of shells) {
    hc['setAll']([]);
    for (const phase of ['owner', 'child', 'owner'] as const) {
      const term = snapshot(shell, phase);
      delete term.labels;
      hc['setAll']([term]);
      assert.equal(HcAdapter.toAgent(hc.terminals.get(address)!, 'device').harness, 'claude');
    }
    assert.equal(hc.isShell(address), true);
    const plain = agentPtyArgv(['echo', 'fixture'], 'win32', shell);
    hc['setAll']([{ address, pid: ownerPid, argv: plain, foreground: { argv: plain, pid: ownerPid } }]);
    assert.equal(hc.isShell(address), true);
    assert.equal(returnedShell(hc.terminals.get(address)!), undefined);
  }
});

test('a Windows profile helper cannot impersonate the agent, complete the launch or receive a first task', async t => {
  const hc = new HcAdapter('unused');
  t.after(() => hc.stop());
  let clock = 0;
  const writes: number[] = [];
  const result = await typeFirstTask('fixture', {
    terminal: async () => {
      const owner = snapshot('pwsh.exe', 'owner');
      const helper = { ...owner, foreground: { pid: 46, argv: ['where.exe', 'claude'] } };
      hc['setAll']([clock === 0 ? helper : clock === 700 ? owner : snapshot('pwsh.exe', 'child')]);
      return hc.terminals.get(address);
    },
    screen: async () => 'ready', type: async (_, target) => { writes.push(target.foreground!.pid!); },
    now: () => clock, sleep: async ms => { clock += ms; },
  }, { minMs: 0, stableMs: 0 });
  assert.deepEqual(writes, [childPid]);
  assert.equal(result.ok, true);
});
