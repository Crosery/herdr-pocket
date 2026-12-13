import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { HcAdapter } from '../src/hc.ts';
import { isActualBareShell } from '../src/sessionRestore.ts';
import { ptyLauncher } from '../src/agentPty.ts';

async function launch(t: TestContext, args: string[], shell: string) {
  const hc = new HcAdapter('unused-hc-fixture');
  t.after(() => hc.stop());
  let actual: string[] = [];
  hc['oneShot'] = async (method, params) => {
    assert.equal(method, 'terminal.run');
    actual = (params as { argv: string[] }).argv;
    return { result: { address: 't1' } };
  };
  await hc.spawnTerminal(args, tmpdir(), { SHELL: shell }, { returnToShell: true });
  return actual;
}

test('interactive launches catch SIGINT in the owner without ignoring it in the child', { skip: process.platform === 'win32' }, async t => {
  const args = ['codex', 'resume', 'two words', "O'Brien"];
  const argv = await launch(t, args, '/bin/bash');
  assert.match(argv[2]!, /trap ':' INT/);
  assert.deepEqual(argv.slice(3), ['/bin/bash', ...args]);
  assert.equal(ptyLauncher({ address: 't1', argv }), 'codex');
  assert.equal(ptyLauncher({ address: 't1', argv: ['/bin/herdr-pocket-exec', ...argv] }), 'codex');
});

// Exercise the line discipline and interactive dash, not a child that exits
// normally after reading a literal Ctrl+C in raw mode. The child must be in
// the foreground, receive SIGINT and return the same PTY owner to bash -i.
test('Linux PTY SIGINT execs the requested interactive owner and clears programPid', {
  skip: process.platform !== 'linux' || spawnSync('python3', ['--version']).status !== 0,
}, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pty-interrupt-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const args = ['python3', '-c', 'import signal; signal.signal(signal.SIGINT,signal.SIG_DFL); print("READY",flush=True); signal.pause()'];
  const argv = await launch(t, args, '/bin/bash');
  const probe = spawnSync('python3', ['-c', String.raw`
import json, os, pty, signal, sys
from pathlib import Path
argv = json.loads(sys.argv[1])
pid, fd = pty.fork()
if not pid:
    os.execvpe(argv[0], argv, dict(HOME=os.getcwd(), PATH=os.environ['PATH'], TERM='dumb', PS1='INTERACTIVE> '))
try:
    buf = b''
    while b'READY' not in buf:
        buf += os.read(fd, 4096)
    assert os.tcgetpgrp(fd) != pid
    os.write(fd, b'\x03')
    buf = b''
    while b'INTERACTIVE> ' not in buf and not buf.endswith((b'$ ', b'# ')):
        buf += os.read(fd, 4096)
    assert os.tcgetpgrp(fd) == pid
    cmd = Path('/proc', str(pid), 'cmdline').read_bytes().decode().split('\0')[:2]
    print(json.dumps(cmd))
finally:
    os.close(fd)
    try: os.kill(pid, signal.SIGKILL)
    except ProcessLookupError: pass
    os.waitpid(pid, 0)
`, JSON.stringify(argv)], { encoding: 'utf8', timeout: 10000, cwd: dir });
  assert.equal(probe.status, 0, probe.error?.message ?? probe.stderr);
  const owner = JSON.parse(probe.stdout) as string[];
  assert.deepEqual(owner, ['/bin/bash', '-i']);
  const term = { address: 't1', argv, pid: 31, state: 'live', foreground: { pid: 31, argv: owner } };
  const agent = HcAdapter.toAgent(term, 'test');
  assert.equal(agent.exitedToShell, true);
  assert.equal(agent.programPid, undefined);
  assert.equal(isActualBareShell(term), true);
});
