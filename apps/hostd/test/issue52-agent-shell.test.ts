import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { HerdrApp, NoDesktopApp } from '../src/create.ts';
import { HcAdapter, type HcTerminal } from '../src/hc.ts';
import { Host } from '../src/host.ts';
import { isActualBareShell } from '../src/sessionRestore.ts';
import { typeFirstTask } from '../src/firsttask.ts';

const unix = { skip: process.platform === 'win32' && 'POSIX executable fixtures' };
function directory(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'pty-52-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function hostFixture(t: TestContext) {
  const h = new Host({ config: { server: 'http://localhost:9', token: 'fixture', deviceId: 'test', name: 'fixture' }, autoStartUniflo: false, log() {} });
  t.after(() => h.stop());
  h.sources = ['hc'];
  h.app.create = h.app.open = async () => { throw new NoDesktopApp(); };
  h.hc.list = async () => {};
  h['refreshNames'] = async () => {};
  const starts: Array<{argv: string[]; labels?: Record<string,string>; cwd: string; keep: boolean; env?: Record<string,string>}> = [];
  Object.assign(h.hc, { oneShot: async (method: string, params: typeof starts[number]) => {
    assert.equal(method, 'terminal.run');
    starts.push(params);
    return { result: { address: `t${starts.length}` } };
  } });
  Object.assign(h, { launchersCache: { at: Date.now(), list: Promise.resolve([
    { id: 'codex', label: 'Codex', takesTask: true }, { id: 'shell', label: 'Shell', takesTask: false },
  ]) } });
  return { h, starts };
}

test('host agent.create and recovery spawn the agent inside a kept PTY, plain shells stay empty', async t => {
  const { h, starts } = hostFixture(t);
  const folder = directory(t);
  h.portal.isHookRunning = () => true;
  h.portal.childEnv = () => ({ BROWSER: 'fixture' });
  await h['handlers']['agent.create']!({ launcher: 'codex', folder }, 'phone');
  const resume = ['codex', 'resume', 'sample-session-id'];
  await h['sessionRestorer']['deps'].respawnTerminal({ argv: resume, folder });
  await h['handlers']['agent.create']!({ launcher: 'shell', folder }, 'phone');
  assert.equal(starts.length, 3);
  for (const [index, expected] of [['codex'], resume].entries()) {
    const start = starts[index]!;
    assert.equal(start.keep, true);
    assert.equal(start.cwd, folder);
    assert.deepEqual(start.env, { BROWSER: 'fixture' });
    assert.equal(start.labels?.['pocket.launcher'], 'codex');
    assert.notEqual(start.argv[0], expected[0]);
    if (process.platform !== 'win32') assert.deepEqual(start.argv.slice(4), expected);
  }
  assert.deepEqual(starts[2]!.argv, []);
  assert.equal(starts[2]!.labels, undefined);
});

test('a foreground CLI keeps its identity; a returned shell drops stale status, PID and accepts a new foreground', () => {
  const hc = new HcAdapter('unused');
  for (const shell of ['bash', 'zsh', 'fish', 'dash', 'sh', 'pwsh.exe', 'powershell.exe', 'cmd.exe']) {
    const term: HcTerminal = {
      address: 't1', state: 'live', pid: 20, labels: { 'pocket.launcher': 'codex' },
      argv: ['/bin/sh', '-ic', 'command "$@"; exec "$0" -i', `/bin/${shell}`, 'codex', 'resume', 'fixture'],
      foreground: { argv: ['node', 'launcher.js', 'resume', 'fixture'], pid: 21 },
    };
    hc.terminals.set('t1', term);
    const running = HcAdapter.toAgent(term, 'test');
    assert.equal(running.harness, 'codex');
    assert.equal(running.programPid, 21);
    assert.equal(hc.isShell('t1'), false);
    term.foreground = { argv: [shell, '-i'], pid: 20 };
    for (const status of [null, { app: 'codex', state: 'working' }]) {
      term.status = status;
      const ended = HcAdapter.toAgent(term, 'test');
      assert.equal(ended.harness, 'codex');
      assert.equal(ended.exitedToShell, true);
      assert.equal(ended.isShell, false);
      assert.equal(ended.programPid, undefined);
      assert.equal(ended.status, 'idle');
      assert.equal(hc.isShell('t1'), true);
      assert.equal(isActualBareShell(term), true);
    }
    term.status = null;
    term.foreground = { argv: ['omp', '--resume', 'another'], pid: 23 };
    const next = HcAdapter.toAgent(term, 'test');
    assert.equal(next.harness, 'omp');
    assert.equal(next.programPid, 23);
    assert.ok(!next.exitedToShell);
    assert.ok(!HcAdapter.toAgent({ address: 't2', argv: [shell] }, 'test').exitedToShell);
  }
});

test('an outer shell must never receive an initial task even with a stale idle hook', async () => {
  const typed: string[] = [];
  let now = 0;
  const state: HcTerminal = { address: 't1', state: 'live', pid: 10, labels: { 'pocket.launcher': 'codex' },
    foreground: {pid: 10, argv: ['cmd.exe']}, status: {app: 'codex', state: 'idle'} };
  const result = await typeFirstTask('task', { terminal: async () => state, screen: async () => 'ready',
    type: async text => { typed.push(text); }, now: () => now, sleep: async ms => { now += ms; },
  }, { minMs: 0, timeoutMs: 3, pollMs: 1 });
  assert.equal(result.ok, false);
  assert.deepEqual(typed, []);
});

test('desktop app wrapper keeps the portal shim, argv boundaries, original task and an interactive prompt', unix, async t => {
  const dir = directory(t);
  const appBin = join(dir, 'app');
  const output = join(dir, 'args.json');
  writeFileSync(appBin, `#!/bin/sh\nprintf '%s' "$3" > '${output}'\necho '{"terminal":"t1"}'\n`, {mode:0o700});
  const app = new HerdrApp(appBin);
  app.execWrapper = join(dir, 'herdr-pocket-exec');
  writeFileSync(app.execWrapper, '#!/bin/sh\nexport BROWSER=test-portal\nexec "$@"\n', {mode:0o700});
  const cli = join(dir, 'codex');
  const args = ['resume', 'id with spaces', `quoted '" $HOME`, '; touch unexpected', '$(touch unexpected)', '中文'];
  writeFileSync(cli, `#!/bin/sh\nprintf '%s\\n' "$BROWSER" "$@" > args.txt\n`, {mode:0o700});
  await app.open({ argv: [cli, ...args], task: 'first task', folder: dir });
  const launch = JSON.parse(readFileSync(output, 'utf8')) as {argv: string[]; task: string};
  assert.equal(launch.task, 'first task');
  assert.equal(launch.argv[0], app.execWrapper);
  assert.deepEqual(launch.argv.slice(5), [cli, ...args]);
  const term = {address:'t1', argv:launch.argv, pid:8, foreground:{argv:['sh','-i'],pid:8}};
  assert.equal(HcAdapter.toAgent(term, 'test').exitedToShell, true);
  launch.argv[4] = '/bin/sh';
  const out = execFileSync(launch.argv[0]!, launch.argv.slice(1), {
    env: { HOME: dir, PATH: '/bin:/usr/bin' }, cwd:dir, timeout:5000, encoding:'utf8',
    input: 'printf "AFTER-%s\\n" "$((2+3))"\nexit\n', stdio: ['pipe', 'pipe', 'pipe'],
  });
  assert.match(out,/AFTER-5/);
  assert.equal(readFileSync(join(dir,'args.txt'),'utf8'), ['test-portal',...args,''].join('\n'));
  assert.equal(existsSync(join(dir,'unexpected')), false);
});

test('idle and done PTYs receive both ctrl+c key events with no status gate', async t => {
  const { h } = hostFixture(t);
  const keys: string[][] = [];
  h.hc.keys = async (_address, input) => { keys.push(input); };
  for (const state of ['idle','done']) {
    const a = HcAdapter.toAgent({ address: 't1', status: {app:'codex', state} }, 'test');
    h.agents = [a];
    h.collect = () => h.agents;
    for (let i = 0; i < 2; ++i) await h['handlers']['terminal.keys']!({agent:a.key, keys:['ctrl+c']}, 'phone');
  }
  assert.deepEqual(keys, Array.from({length:4}, () => ['ctrl+c']));
});

test('CLI fallback carries the identical PTY command and launcher through hc run --keep', unix, async t => {
  const dir = directory(t);
  const bin = join(dir, 'hc');
  writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' "$@" > '${dir}/arguments'\necho '{"address":"t3"}'\n`, {mode:0o700});
  const hc = new HcAdapter(bin);
  let expected: string[] = [];
  Object.assign(hc, { oneShot: async (_m:string, params:{argv:string[]}) => {
    expected = params.argv;
    throw new Error('detached');
  }});
  const argv = ['omp','--resume','test space'];
  assert.equal(await hc.spawnTerminal(argv,dir,undefined,{ returnToShell:true }), 't3');
  const actual = readFileSync(join(dir,'arguments'),'utf8').trim().split('\n');
  assert.ok(actual.includes('--keep'));
  assert.ok(actual.includes('pocket.launcher=omp'));
  assert.deepEqual(actual.slice(actual.indexOf('--') + 1), expected);
  assert.deepEqual(expected.slice(4), argv);
});

test('Windows shell launch uses an interactive owner and never evaluates an argument as shell syntax', async () => {
  const { agentPtyArgv } = await import('../src/agentPty.ts');
  const path = String.raw`C:\Agent Tools\O'Brien\claude.cmd`;
  const cmd = agentPtyArgv(['codex','resume','abc-123'], 'win32', 'cmd.exe');
  assert.deepEqual(cmd, ['cmd.exe','/D','/V:OFF','/K','codex','resume','abc-123']);
  for (const shell of ['pwsh.exe','powershell.exe']) {
    const ps = agentPtyArgv([path,'--resume','a b'], 'win32', shell);
    assert.equal(ps[0], shell);
    assert.ok(ps.includes('-NoExit'));
    assert.ok(ps.at(-1)?.includes("O''Brien"));
    assert.ok(ps.at(-1)?.includes("'a b'"));
  }
  for (const unsafe of ['a&whoami', '%TEMP%', 'a|dir', '"', 'a\r\n', '^', 'a>b']) {
    assert.throws(() => agentPtyArgv([path,unsafe], 'win32', 'cmd.exe'));
  }
  for (const shell of ['/usr/local/bin/fish','/bin/zsh','/bin/bash']) {
    const args = ['agy','--conversation=example id'];
    assert.deepEqual(agentPtyArgv(args,'linux',shell), ['/bin/sh','-ic','command "$@"; exec "$0" -i',shell,...args]);
  }
});

test('an npm launcher preserves the same canonical harness after the process exits', () => {
  const t: HcTerminal = { address:'t', pid:1, labels:{'pocket.launcher':'agy'},
    foreground:{pid:2,argv:['node','/fixture/bin/agy']} };
  const running = HcAdapter.toAgent(t, 'device');
  assert.equal(running.harness, 'antigravity');
  t.foreground = { pid:1,argv:['/bin/bash','-i'] };
  const exited = HcAdapter.toAgent(t, 'device');
  assert.equal(exited.harness, running.harness);
  assert.equal(exited.exitedToShell, true);
});

test('same-pane resume targets the actual cmd prompt and rejects expansions before sending', async () => {
  const { formatResumeShellCommand } = await import('../src/sessionRestore.ts');
  const argv = [String.raw`C:\Program Files\codex.exe`, 'resume', 'sample-id'];
  const dir = String.raw`D:\Work & Docs`;
  assert.equal(formatResumeShellCommand(argv, dir, true, 'cmd'),
    'cd /d "D:\\Work & Docs" && "C:\\Program Files\\codex.exe" "resume" "sample-id"');
  assert.match(formatResumeShellCommand(argv, dir, true, 'pwsh'), /^Set-Location -LiteralPath /);
  for (const bad of ['%PATH%', '"', '!', '\r', '\n']) {
    assert.throws(() => formatResumeShellCommand([...argv,bad], dir, true, 'cmd'));
  }
});

test('a wrapped first task cannot leak into a new foreground between screen verification and paste', async t => {
  const { h } = hostFixture(t);
  const address = 't1';
  const term: HcTerminal = {address, pid:20, labels:{'pocket.launcher':'codex'},
    foreground:{pid:21,argv:['codex']}, status:{app:'codex',state:'idle'}};
  h.hc.terminals.set(address, term);
  h.hc.dismissSubscreens = async () => 'none';
  const pasted: string[] = [];
  h.hc['screens'].paste = async (_addr,text,_cols,_rows,_enter,opts) => {
    term.foreground = {pid:20,argv:['bash','-i']};
    opts?.checkTarget?.();
    pasted.push(text);
  };
  await assert.rejects(h.hc.send(address,'task',true,{harness:'codex'}));
  assert.deepEqual(pasted,[]);
});
