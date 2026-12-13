import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { OsCaptureDriver, detectPortalSession, resolveLinuxGuiEnv, type OsCaptureDeps } from '../src/portal/osCapture.ts';
import { runComputerUseDoctor } from '../src/computerUseRuntime.ts';
import { PortalManager } from '../src/portal/index.ts';

const runtime = '/run/user/1200';
const standard = [`${runtime}/gdm/Xauthority`, '/home/fixture/.Xauthority', `${runtime}/Xauthority`, `${runtime}/.mutter-Xwaylandauth.TEST01`];
function fixture(paths = standard): OsCaptureDeps {
  return {
    platform: 'linux', env: { HOME: '/home/fixture' }, uid: () => 1200,
    pathExists: p => [runtime, '/tmp/.X11-unix', ...paths].includes(p),
    readDir: dir => dir === '/tmp/.X11-unix' ? ['X0.lock','X3','X0','X10','X2'] : ['.mutter-Xwaylandauth.TEST01','wayland-7.lock'],
    hasCmd: () => false,
  };
}

test('ESM uses real directory reads and only current-user readable files without changing the process environment', async t => {
  if (process.platform === 'win32') return t.skip('Unix filesystem socket');
  const dir = mkdtempSync(join(tmpdir(), 'gui-'));
  t.after(() => rmSync(dir, {recursive:true,force:true}));
  const server = createServer();
  server.listen(join(dir, 'wayland-3'));
  await once(server,'listening');
  t.after(() => server.close());
  const env = { HOME:dir, DISPLAY:':1', XDG_RUNTIME_DIR:dir };
  mkdirSync(join(dir, 'gdm', 'Xauthority'), {recursive:true});
  writeFileSync(join(dir, '.Xauthority'), '', {mode:0o600});
  const info = detectPortalSession({platform:'linux',env});
  assert.equal(info.env.WAYLAND_DISPLAY, 'wayland-3');
  assert.equal(info.env.XAUTHORITY, join(dir, '.Xauthority'));
  assert.equal('XAUTHORITY' in env, false);
  assert.equal('WAYLAND_DISPLAY' in env, false);
});

test('linger finds X11 and each authority fallback in deterministic order, including XWayland with both displays set', () => {
  for (let i=0; i<standard.length; i++) {
    const deps = fixture(standard.slice(i));
    const env = resolveLinuxGuiEnv(deps);
    assert.equal(env.DISPLAY, ':0');
    assert.equal(env.XAUTHORITY, standard[i]);
    const mixed = detectPortalSession({...deps,env:{...deps.env,DISPLAY:':4',WAYLAND_DISPLAY:'wayland-4'}});
    assert.equal(mixed.env.DISPLAY, ':4');
    assert.equal(mixed.env.XAUTHORITY, standard[i]);
    assert.match(mixed.sessionType, /^wayland/);
  }
  const explicit = {DISPLAY:':9',XAUTHORITY:'/custom/auth', XDG_SESSION_TYPE:'x11'};
  assert.equal(resolveLinuxGuiEnv({...fixture(),env:explicit}).XAUTHORITY,explicit.XAUTHORITY);
  assert.equal(resolveLinuxGuiEnv({...fixture(),env:{DISPLAY:'other.example.com:5'}}).XAUTHORITY,undefined);
  assert.equal(resolveLinuxGuiEnv({...fixture(),readDir:()=>[]}).XAUTHORITY,undefined);
});

test('systemd session values are selective and shared across concurrent captures and OpenCU doctor', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'linux-doctor-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  for (const sub of ['src','.build/linux']) mkdirSync(join(dir,sub),{recursive:true});
  writeFileSync(join(dir,'src/server.mjs'),'');
  writeFileSync(join(dir,'.build/linux/opencu-engine'),'');
  const sessionAuth = `${runtime}/session/auth-file`;
  let calls = 0;
  const seen: NodeJS.ProcessEnv[] = [];
  const deps: OsCaptureDeps = {
    ...fixture([sessionAuth, `${runtime}/bus`, '/tmp/.X11-unix/X3']),
    hasCmd: name => ['systemctl','wmctrl'].includes(name),
    execBin: async (cmd,args,_timeout,env) => {
      if (cmd === 'systemctl') {
        calls++;
        assert.deepEqual(args, ['--user','show-environment']);
        const stdout = `PATH=/wrong\nOTHER=ignored\nDISPLAY=:3\nXAUTHORITY=${sessionAuth}\n`;
        return {code:0,stdout:Buffer.from(stdout),stderr:''};
      }
      if (cmd === 'wmctrl') seen.push(env!);
      return {code:0, stdout:Buffer.from('0x01 0 321 0 0 1024 768 fixture host Sample\n'),stderr:''};
    },
  };
  const drivers = Array.from({length:64},()=>new OsCaptureDriver(deps));
  t.after(() => { for (const d of drivers) d.dispose(); });
  await Promise.all(drivers.map(d=>d.listWindows()));
  assert.equal(calls,1);
  assert.ok(seen.length >= drivers.length);
  let doctorEnv: NodeJS.ProcessEnv | undefined;
  const doctor = await runComputerUseDoctor({enabled:true,deps:{
    platform:'linux', arch:'x64', homeDir:dir, installDir:dir, env:{}, captureDeps:deps,
    execBin:async (_cmd,args,_timeout,env) => {
      if (args.includes('--doctor')) doctorEnv=env;
      return { code:0,stdout:'{}',stderr:'' };
    },
  }});
  assert.equal(doctor.checks.find(c=>c.id==='linux_display')?.status,'ok');
  assert.ok(doctorEnv);
  for(const env of [...seen,doctorEnv]) {
    assert.equal(env.DISPLAY,':3');
    assert.equal(env.XAUTHORITY,sessionAuth);
    assert.equal(env.OTHER,undefined);
    assert.notEqual(env.PATH,'/wrong');
  }
  assert.equal(calls,1);
});

test('a process that starts headless detects a later login on the next capabilities read', async () => {
  let login = false;
  const manager = Object.create(PortalManager.prototype) as PortalManager;
  Object.assign(manager, {
    browser:{hasBrowser:async()=>false},
    deps:{captureDeps:{...fixture(),readDir:(p:string)=>login&&p==='/tmp/.X11-unix'?['X0']:[]}, getDirectInfo:()=>({port:null})},
    capture:{checkPermissionNote:async()=>null,checkInputPermissionNote:async()=>null},
  });
  assert.equal((await manager.capabilities()).sessionType,'headless');
  login=true;
  assert.equal((await manager.fastCapabilities()).sessionType,'x11');
  assert.equal((await manager.capabilities()).sessionType,'x11');
});

test('a stale Wayland name pointing at a regular file must not disable native X11', t => {
  const runtimeDir = mkdtempSync(join(tmpdir(), 'stale-gui-'));
  t.after(() => rmSync(runtimeDir,{recursive:true,force:true}));
  writeFileSync(join(runtimeDir,'wayland-0'), '');
  const session = detectPortalSession({platform:'linux',env:{DISPLAY:':4', XDG_RUNTIME_DIR:runtimeDir}});
  assert.equal(session.sessionType, 'x11');
  assert.equal(session.env.WAYLAND_DISPLAY, undefined);
});

test('systemd lookup failure or stale values do not override a current display, inject arbitrary variables or suppress discovery',async()=>{
  const { detectActivePortalSession } = await import('../src/portal/osCapture.ts');
  for (const failure of ['error','empty','stale','invalid','wrong-display']) {
    const deps = fixture([...standard,`${runtime}/bus`, '/tmp/.X11-unix/X3','/unrelated']);
    deps.env!.DISPLAY = ':0';
    deps.hasCmd = name=>name==='systemctl';
    deps.execBin = async()=>{
      if(failure==='error') throw new Error('no user manager');
      const display = failure==='invalid'?'remote.example.com:5':failure==='stale'?':9':':3';
      return { code:failure==='empty'?1:0, stdout:Buffer.from(`DISPLAY=${display}\nXAUTHORITY=/unrelated\nWAYLAND_DISPLAY=wayland-99\nPATH=/wrong\n`), stderr:'' };
    };
    const {env} = await detectActivePortalSession(deps);
    assert.equal(env.DISPLAY,':0');
    assert.equal(env.XAUTHORITY,standard[0]);
    assert.equal(env.WAYLAND_DISPLAY,undefined);
    assert.equal(env.PATH,undefined);
  }
});

test('pre-login discovery does not cache a missing manager before the session bus appears', async()=>{
  const {detectActivePortalSession} = await import('../src/portal/osCapture.ts');
  const deps = fixture([]);
  let login = false, checks = 0;
  deps.hasCmd = () => { checks++; return login; };
  deps.pathExists = path => login && [runtime, `${runtime}/bus`, '/tmp/.X11-unix','/tmp/.X11-unix/X3'].includes(path);
  deps.execBin = async () => ({code:0,stdout:Buffer.from('DISPLAY=:3\n'),stderr:''});
  assert.equal((await detectActivePortalSession(deps)).sessionType,'headless');
  assert.equal(checks,0);
  login=true;
  assert.equal((await detectActivePortalSession(deps)).env.DISPLAY, ':3');
  assert.equal(checks,1);
});
