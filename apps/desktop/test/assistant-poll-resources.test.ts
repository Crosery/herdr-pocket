import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import * as questions from '../src/lib/askQuestion.ts';

test('unrelated conversation rows do not reset the choice poll and new calls still refresh immediately', () => {
  const src = readFileSync(new URL('../src/views/AgentsView.tsx', import.meta.url), 'utf8');
  const deps = src.split('\n').find(line => line.includes('choiceRefreshNonce,') && line.includes('shouldPollAskChoices'));
  assert.ok(deps);
  assert.doesNotMatch(deps, /events\.length|displayedEvents/);
  assert.match(deps, /openQuestionCall\?\.callId/);
});

test('a slow terminal can have only one outstanding poll, and detached or unchanged screens do not repaint', async () => {
  const rows: string[][] = [];
  let resolve!: (value: string) => void;
  const response = new Promise<string>(done => { resolve = done; });
  let reads = 0;
  const reader = questions.createChoiceReader(async () => {
    reads++;
    return reads <= 2 ? response : 'changed';
  }, lines => rows.push(lines));
  const burst = Array.from({ length: 8192 }, () => reader.refresh());
  assert.equal(reads, 1);
  resolve('prompt\noption');
  await Promise.all(burst);
  await reader.refresh();
  const late = reader.refresh();
  reader.close();
  await late;
  await reader.refresh();
  assert.equal(reads, 3);
  assert.deepEqual(rows, [['prompt', 'option']]);
});

test('inactive or hidden browser panes do not poll status, network or native CEF tabs', () => {
  const pane = readFileSync(new URL('../src/components/AiBrowserTabPane.tsx', import.meta.url), 'utf8');
  for (const marker of ['45_000);', 'fetchNetworkList(), 1_600)', 'setInterval(poll, 1200)']) {
    const end = pane.indexOf(marker);
    assert.ok(end > 0);
    const effect = pane.slice(pane.lastIndexOf('useEffect(', end), end);
    assert.match(effect, /!active \|\| docHidden/);
  }
});

test('an empty chat queue does not create a heartbeat or scan live agents; queued work still drains on timer', async (t) => {
  const { ensureChatQueueWatcher, chatQueueStore } = await import('../src/lib/chatQueue.ts');
  const timers = new Set<() => void>();
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: {
    setInterval(fn: () => void) { timers.add(fn); return fn; },
    clearInterval(fn: () => void) { timers.delete(fn); },
  } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'window', previous);
    else Reflect.deleteProperty(globalThis, 'window');
  });
  const empty = chatQueueStore.get();
  ensureChatQueueWatcher();
  assert.equal(timers.size, 0);
  for (let n = 0; n < 512; n++) {
    chatQueueStore.set({ ...empty, queuedByAgent: { fixture: [{} as any] } });
    assert.equal(timers.size, 1);
    chatQueueStore.set(empty);
    assert.equal(timers.size, 0);
  }
});
