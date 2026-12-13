import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PortalManager } from '../src/portal/index.ts';
import { OsCaptureDriver, detectActivePortalSession, type CaptureWindowResult, type OsCaptureDeps } from '../src/portal/osCapture.ts';

const runtime = '/run/user/1001';
const x11 = '/tmp/.X11-unix';
const env = { HOME: '/home/user', XDG_RUNTIME_DIR: runtime };

function session() {
  let calls = 0;
  const directories: Record<string, string[]> = { [runtime]: ['bus'], [x11]: [] };
  let output = '';
  const deps: OsCaptureDeps = {
    env: { ...env }, platform: 'linux', hasCmd: c => c === 'systemctl',
    pathExists: path => Object.hasOwn(directories,path) || Object.entries(directories)
      .some(([dir, names]) => names.some(name => path === `${dir}/${name}`)),
    readDir: path => [...(directories[path] ?? [])],
    execBin: async () => { calls++; return { code: 0, stdout: Buffer.from(output), stderr: '' }; },
  };
  return { deps, directories, calls: () => calls, set: (value: string) => { output = value; },
    sample: () => Promise.all(Array.from({ length: 256 }, () => detectActivePortalSession(deps))) };
}

test('linger user bus predates login, display socket changes invalidate both successful and empty manager snapshots immediately', async () => {
  const f = session();
  assert.ok((await f.sample()).every(s => s.sessionType === 'headless'));
  assert.equal(f.calls(), 1);
  f.directories[runtime]!.push('active-session');
  f.directories[x11] = ['X0', 'X7'];
  f.set(`DISPLAY=:7\nXAUTHORITY=${runtime}/active-session\n`);
  for (const s of await f.sample()) {
    assert.equal(s.env.DISPLAY, ':7');
    assert.equal(s.env.XAUTHORITY, `${runtime}/active-session`);
  }
  assert.equal(f.calls(), 2);
  f.directories[runtime]!.push('wayland-2.lock', 'other-file');
  f.directories[x11] = ['X7','X0','X3.lock'];
  await f.sample();
  assert.equal(f.calls(), 2);
  f.directories[runtime]!.push('wayland-1','wayland-2');
  f.set('DISPLAY=:0\nWAYLAND_DISPLAY=wayland-2\n');
  for (const s of await f.sample()) {
    assert.equal(s.env.DISPLAY, ':0');
    assert.equal(s.env.WAYLAND_DISPLAY, 'wayland-2');
  }
  assert.equal(f.calls(), 3);
  f.directories[x11] = [];
  f.directories[runtime] = ['bus'];
  f.set('');
  assert.ok((await f.sample()).every(s => s.sessionType === 'headless'));
  assert.equal(f.calls(), 4);
});

test('an empty cached window list and the previous desktop capabilities are invalidated on a socket transition', async () => {
  const f = session();
  const deps = f.deps;
  const exec = deps.execBin!;
  deps.hasCmd = name => name === 'systemctl' || name === 'wmctrl';
  let windowReads = 0;
  deps.execBin = async (cmd,args,timeout,env) => {
    if (cmd === 'systemctl') return exec(cmd,args,timeout,env);
    assert.equal(cmd, 'wmctrl');
    windowReads++;
    return { code: 0, stdout: Buffer.from(`0x07 0 321 0 0 1280 800 QA.Desktop fixture ${env?.DISPLAY}\n`), stderr: '' };
  };
  const driver = new OsCaptureDriver(deps);
  const manager = Object.create(PortalManager.prototype) as PortalManager;
  Object.assign(manager,{ deps: {captureDeps: deps, getDirectInfo: () => ({ port:null })},
    browser: {hasBrowser:async()=>false}, capture:driver });
  try {
    assert.deepEqual(await manager.listWindows(),[]);
    f.directories[x11] = ['X0','X7'];
    f.set('DISPLAY=:7\n');
    const lists = await Promise.all(Array.from({length:256},()=>manager.listWindows()));
    assert.ok(lists.every(rows => rows.some(row => row.title === ':7')));
    assert.equal(windowReads,1);
    assert.equal((await manager.capabilities()).sessionType,'x11');
    f.directories[x11] = [];
    f.set('');
    assert.deepEqual(await manager.listWindows(),[]);
    assert.equal((await manager.fastCapabilities()).sessionType,'headless');
    assert.equal((await manager.capabilities()).sessionType,'headless');
  } finally { driver.dispose(); }
});

for (const oldFirst of [true, false]) {
  test(`a late capture cannot replace a new desktop's ${oldFirst ? 'pending' : 'cached'} frame`, async t => {
    const f = session();
    const driver = new OsCaptureDriver(f.deps);
    t.after(() => driver.dispose());
    t.mock.method(Date, 'now', () => 12345);
    const pending: Array<(frame: CaptureWindowResult) => void> = [];
    Object.assign(driver, {
      captureWindowUncached: () => new Promise<CaptureWindowResult>(resolve => pending.push(resolve)),
    });
    const frame = (data: string): CaptureWindowResult => ({ data, mime: 'image/png', width: 1, height: 1 });
    const read = () => driver.captureWindow('screen:0');
    f.directories[x11] = ['X0'];
    const old = read();
    f.directories[x11] = ['X7'];
    const active = read();
    assert.equal(pending.length, 2);
    if (!oldFirst) {
      pending[1]!(frame('new'));
      assert.equal((await active)?.data, 'new');
    }
    pending[0]!(frame('old'));
    assert.equal(await old, null);
    const following = read();
    assert.equal(pending.length, 2);
    if (oldFirst) pending[1]!(frame('new'));
    assert.equal((await active)?.data, 'new');
    assert.equal((await following)?.data, 'new');
  });
}
