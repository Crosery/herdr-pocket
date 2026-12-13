import assert from 'node:assert/strict';
import test from 'node:test';
import { CdpSession } from '../src/portal/cdpBrowser.ts';

function fixture() {
  const session = new CdpSession('fixture', 'page', 'about:blank');
  const commands: string[] = [];
  const state = Object.assign(session as any, {
    screencastActive: true,
    cdp: async (method: string) => { commands.push(method); },
  });
  return { session, state, commands };
}

test('an animation with no viewers cannot postpone the original stop deadline', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { session, state, commands } = fixture();
  t.after(() => session.close());
  const first = session.onFrame(() => {});
  first();
  t.mock.timers.tick(1_000);
  const second = session.onFrame(() => {});
  t.mock.timers.tick(1_000);
  assert.deepEqual(commands, []);
  second();
  for (let i = 0; i < 150; i++) {
    t.mock.timers.tick(10);
    state.scheduleScreencastStop();
  }
  assert.deepEqual(commands, ['Page.stopScreencast']);
  assert.equal(state.screencastStopTimer, null);
  t.mock.timers.tick(86_400_000);
  assert.equal(commands.length, 1);
});

test('a closed CDP session releases frame, page event, dialog and network buffers', () => {
  const { session, state } = fixture();
  state.latestFrame = { rawBytes: Buffer.alloc(1024 * 1024) };
  state.networkEntries.push({ requestId: 'request' });
  state.networkById.set('request', state.networkEntries[0]);
  state.pageEvents.push({ method: 'event' });
  state.activeDialog = { message: 'dialog' };
  session.close();
  session.close();
  assert.ok(!session.getLatestFrame());
  assert.equal(state.networkEntries.length + state.networkById.size + state.pageEvents.length, 0);
  assert.equal(state.activeDialog, null);
});

test('a sustained frame burst reuses one idle timer, while a quality change selects the new delay', async (t) => {
  const { session, state } = fixture();
  t.after(() => session.close());
  const drop = session.onFrame(() => {});
  state.scheduleIdleSharpFrame();
  const timer = state.settleSharpTimer;
  for (let i = 0; i < 4096; i++) state.scheduleIdleSharpFrame();
  assert.ok(state.settleSharpTimer === timer);
  state.screencastQuality = 88;
  state.scheduleIdleSharpFrame();
  assert.ok(state.settleSharpTimer !== timer);
  drop();
  assert.equal(state.settleSharpTimer, null);
});
