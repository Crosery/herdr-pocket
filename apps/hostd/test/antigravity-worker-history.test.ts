import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { UnifloAdapter } from '../src/uniflo.ts';

const parent = 'antigravity:team';
const worker = (i: number) => ({ key: `antigravity:child-${i}`, parent, title: 'self', harness: 'antigravity', status: 'work', updated_at: i });
const call = (i: number) => ({ name: 'invoke_subagent', args: JSON.stringify({ Role: `Reviewer ${i}`, Prompt: `Review ${i}`, TypeName: 'self' }) });
const planner = (step_index: number, tool_calls: unknown[], status = 'DONE') => ({ step_index, source: 'MODEL', type: 'PLANNER_RESPONSE', status, tool_calls });
const result = (step_index: number, i: number, status = 'DONE') => ({ step_index, source: 'MODEL', type: 'GENERIC', status,
  content: `Created At: 2030\nCompleted At: 2010\n\nCreated the following subagent:\n{"conversationId":"child-${i}"}\nInstructions` });

async function fixture(t: TestContext, list: number[]) {
  const home = await mkdtemp(join(tmpdir(), 'pocket-identity-'));
  const savedHome = process.env.HOME;
  const savedProfile = process.env.USERPROFILE;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  const dir = join(home, '.gemini', 'antigravity', 'brain', 'team', '.system_generated', 'logs');
  await mkdir(dir, { recursive: true });
  const path = join(dir, 'transcript.jsonl');
  const api = new UnifloAdapter('http://127.0.0.1:1');
  t.after(async () => {
    api.stop();
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    if (savedProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = savedProfile;
    await rm(home, { recursive: true, force: true });
  });
  let pages = 0;
  api['get'] = async url => {
    if (url.startsWith('/v1/sessions?')) return list.map(worker);
    if (url.includes('/events?')) { pages++; return { events: [] }; }
    return { key: parent, source: path };
  };
  return { api, path, home, pages: () => pages, save: (lines: unknown[]) => writeFile(path, lines.map(x => JSON.stringify(x)).join('\n') + '\n') };
}

test('the bound local parent transcript links early mixed tool calls despite later history and rewritten steps', async t => {
  const f = await fixture(t, [0, 1, 2]);
  await f.save([
    planner(1, [call(8)], 'RUNNING'), planner(1, [call(8)], 'CANCELLED'),
    planner(2, [{ name: 'read_file' }, call(0), call(1)]),
    { step_index: 3, source: 'MODEL', type: 'SYSTEM_MESSAGE' },
    result(4, 1), result(5, 0, 'RUNNING'), result(5, 0), result(6, 1),
    planner(7, [call(2)]), result(8, 2),
    ...Array.from({ length: 8192 }, (_, i) => ({ type: 'USER_INPUT', step_index: i + 9, content: result(1, 0).content })),
  ]);
  const batches = await Promise.all(Array.from({ length: 64 }, () => f.api.children(parent)));
  for (const rows of batches) {
    assert.deepEqual(rows.map(c => c.role), ['Reviewer 0', 'Reviewer 1', 'Reviewer 2']);
    assert.deepEqual(rows.map(c => c.parentCall), ['s2:1', 's2:2', 's7:0']);
    assert.deepEqual(rows.map(c => c.preview), ['Review 0', 'Review 1', 'Review 2']);
  }
  assert.equal(f.pages(), 0);
});

test('a missing tool call is re-read after arrival without a new roster, restart or clock advance', async t => {
  const f = await fixture(t, [0, 1]);
  const initial = [planner(1, [call(0)]), result(2, 0)];
  await f.save(initial);
  assert.deepEqual((await f.api.children(parent)).map(c => c.role), ['Reviewer 0', undefined]);
  await f.save([...initial, planner(3, [call(1)]), result(4, 1)]);
  assert.deepEqual((await f.api.children(parent)).map(c => c.role), ['Reviewer 0', 'Reviewer 1']);
});

test('never attribute failed results, spoofed user output, oversized lines or symlinked transcripts', async t => {
  const f = await fixture(t, [0, 1, 2]);
  await f.save([planner(1, [call(0), call(1), call(2)]), result(2, 0, 'ERROR'), { ...result(3, 1), source: 'USER_EXPLICIT' },
    { ...result(4, 2), padding: 'x'.repeat(4 * 1024 * 1024) }]);
  assert.ok((await f.api.children(parent)).every(c => !c.role && !c.title));
  const external = join(f.home, 'external.jsonl');
  await writeFile(external, [planner(1, [call(0)]), result(2, 0)].map(x => JSON.stringify(x)).join('\n') + '\n');
  await rm(f.path);
  await symlink(external, f.path);
  assert.ok((await f.api.children(parent)).every(c => !c.role && !c.title));
});

test('a delayed REST assignment after an incomplete read is picked up by the same live adapter', async () => {
  const api = new UnifloAdapter('http://127.0.0.1:1');
  let ready = false;
  let reads = 0;
  api['get'] = async url => {
    if (url.startsWith('/v1/sessions?')) return [worker(0), worker(1)];
    if (!url.includes('/events?')) return {};
    reads++;
    return { events: [0, 1].flatMap(i => [
      ...(i === 0 || ready ? [{ session: parent, kind: 'tool_call', name: 'invoke_subagent', input: call(i).args, call_id: `s1:${i}` }] : []),
      { session: parent, kind: 'tool_result', name: 'invoke_subagent', output: JSON.stringify({ conversationId: `child-${i}` }), call_id: `s1:${i}` },
    ]) };
  };
  const read = () => Promise.all(Array.from({ length: 32 }, () => api.children(parent)));
  assert.ok((await read()).every(rows => !rows[1]?.role && rows[0]?.role === 'Reviewer 0'));
  ready = true;
  assert.ok((await read()).every(rows => rows[1]?.role === 'Reviewer 1'));
  assert.equal(reads, 2);
  api.stop();
});

test('older parent logs can wrap the creation result in two date headers', async t => {
  const f = await fixture(t, [0]);
  const record = result(2, 0);
  await f.save([planner(1, [call(0)]), { ...record, content: `Created At: past\nCompleted At: later\n${record.content}` }]);
  assert.equal((await f.api.children(parent))[0]?.role, 'Reviewer 0');
  assert.equal(f.pages(), 0);
});

test('an abandoned tool from an earlier planner cannot consume the next planner’s worker result', async t => {
  const f = await fixture(t, [0, 1]);
  await f.save([planner(1, [call(0)]), planner(2, [call(1)]), result(3, 1)]);
  const rows = await f.api.children(parent);
  assert.equal(rows[0]?.role, undefined);
  assert.equal(rows[1]?.role, 'Reviewer 1');
  assert.equal(rows[1]?.parentCall, 's2:0');
});
