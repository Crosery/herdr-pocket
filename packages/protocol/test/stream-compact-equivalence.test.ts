import assert from 'node:assert/strict';
import test from 'node:test';
import { seeded } from '../../../tests/_seed.ts';
import {
  applyRows, createRotatingUtf8StreamDecoder, diffRows, endsOnCompleteUtf8Boundary,
  matchesOptimisticCommand, matchesOptimisticCommandInNotes, rowsChange,
  type OptimisticCommandCandidate, type RowsChange,
} from '../src/index.ts';

// Independent exhaustive scorer: only the first four occurrences of each sampled
// non-empty line are eligible. Equal score must always choose the smaller shift.
function expectedDelta(prev: string[], next: string[]): RowsChange {
  const candidates = new Set([0]);
  for (let i = 0; i < next.length; i += Math.max(1, Math.floor(next.length / 16))) {
    if (!next[i]) continue;
    let occurrences = 0;
    for (let j = 0; j < prev.length && occurrences < 4; j++) {
      if (prev[j] !== next[i]) continue;
      occurrences++;
      if (j > i) candidates.add(j - i);
    }
  }
  const ranked = [...candidates].map(shift => ({
    shift, hits: next.filter((line, i) => prev[i + shift] === line).length,
  })).sort((a, b) => b.hits - a.hits || a.shift - b.shift);
  const { shift } = ranked[0]!;
  const set: [number, string][] = [];
  next.forEach((line, i) => {
    if ((prev[shift + i] ?? '') !== line) set.push([i, line]);
  });
  return { length: next.length, ...(shift ? { shift } : {}), ...(set.length ? { set } : {}) };
}

test('terminal deltas preserve candidate eligibility, smallest-shift ties, full frame cutoff and replay', () => {
  const random = seeded(0x1e956e);
  const row = () => ['', ' ', 'a', 'b', 'c', 'a', `\x1b[31m行${random(160)}\x1b[0m`][random(7)]!;
  for (let trial = 0; trial < 4000; trial++) {
    const prev = Array.from({ length: random(160) }, row);
    const shift = random(10);
    const next = prev.slice(shift);
    next.push(...Array.from({ length: random(20) }, row));
    for (let i = 0; i < trial % 6 && next.length; i++) next[random(next.length)] = row();
    const delta = expectedDelta(prev, next);
    assert.deepEqual(diffRows(prev, next), delta, `delta, trial ${trial}`);
    const patch = 24 + (delta.set ?? []).reduce((n, [, line]) => n + line.length + 8, 0);
    const full = next.reduce((n, line) => n + line.length + 3, 0);
    const same = !delta.shift && !delta.set && prev.length === next.length;
    const wire = rowsChange(prev, next);
    assert.deepEqual(wire, same ? null : patch < full ? delta : { lines: next }, `wire, trial ${trial}`);
    assert.deepEqual(wire ? applyRows(prev, wire) : prev, next);
  }
});

test('UTF-8 suffix decisions agree with pending decoder state for valid and invalid byte classes', () => {
  // Represent an unrestricted pending count with a legal two-, three- or four-byte lead.
  const prefixes = [[], [0xc2], [0xe1], [0xf1]];
  const alphabet = [0, 0x7f, 0x80, 0x8f, 0x90, 0x9f, 0xa0, 0xbf, 0xc0, 0xc2, 0xe0, 0xed, 0xf0, 0xf4, 0xf5, 0xff];
  const decoder = new TextDecoder();
  function check(tail: number[]) {
    for (const [pending, lead] of prefixes.entries()) {
      decoder.decode(Uint8Array.from([...lead, ...tail]), { stream: true });
      const complete = decoder.decode() === '';
      assert.equal(endsOnCompleteUtf8Boundary(Uint8Array.from(tail), pending), complete, `${pending}: ${tail}`);
    }
    if (tail.length < 3) for (const b of alphabet) check([...tail, b]);
  }
  check([]);
});

test('decoder keeps restricted first continuations and split scalars across resets and rotations', () => {
  const mixed = Uint8Array.from([
    0xf0, 0x9f, 0x94, 0xa5, 0xe0, 0xa0, 0x80, 0xed, 0xa0, 0x80,
    0xf4, 0x8f, 0xbf, 0xbf, 0xf4, 0x90, 0x81, 0xc2, 0x80, 0xe0, 0x9f, 0x81, 0x61,
    ...new TextEncoder().encode('a'.repeat(4096) + '字幕 🎶 done'),
  ]);
  const expected = new TextDecoder().decode(mixed);
  for (const size of [1, 2, 3, 4, 5, 8, 256, 4096]) {
    const decoder = createRotatingUtf8StreamDecoder(size);
    for (const stride of [1, 2, 3, 7, 8, 1024, 4097]) {
      decoder.reset();
      let text = '';
      for (let i = 0; i < mixed.length; i += stride) {
        text += decoder.decode(mixed.subarray(i, i + stride));
        assert.equal(decoder.decode(mixed.subarray(i, i)), '');
      }
      assert.equal(text, expected, `rotate ${size}, stride ${stride}`);
    }
  }
});

test('folded commands match individual notes with default kind, whitespace, tags and status precedence', () => {
  const cases: [string, Partial<OptimisticCommandCandidate>, boolean][] = [
    [' /review   A\tB ', { summary: '命令 /REVIEW A B' }, true],
    ['/review x', { text: '<command-name>review</command-name><command-args> X </command-args>' }, true],
    // A case-ignorable BOM is also whitespace. Folding case before splitting
    // the argument changes the final sigma adjacent to the BOM.
    ['/IX\u2003ΣaΣ\ufeffIX\tΣ𤭢', { text: '<command-name>IX</command-name><command-args>ΣaΣ\ufeffIX\tΣ𤭢</command-args>' }, true],
    ['/review', { kind: 'tool_call', summary: '/review' }, false],
    ['/review x', { summary: '已取消 /review' }, true],
    ['/review', { subtype: 'command_error', summary: '/review failed' }, true],
    ['/model beta', { subtype: 'model_switch', label: 'other model' }, true],
    ['/effort high', { kind: 'model_switch', label: '高' }, true],
    ['/effort', { kind: 'compact_notice', subtype: 'model_switch' }, true],
    ['/fresh', { kind: 'system', subtype: 'session_reset' }, true],
    ['/compact', { subtype: 'checkpoint' }, true],
    ['/cost', { subtype: 'compact', summary: '/cost' }, false],
    ['prose', { summary: 'prose' }, false],
  ];
  const other = Array.from({ length: 5000 }, () => ({ kind: 'tool_call', text: 'irrelevant' }));
  for (const [sent, note, expected] of cases) {
    assert.equal(matchesOptimisticCommand(sent, { kind: 'system', ...note }), expected);
    assert.equal(matchesOptimisticCommandInNotes(sent, [...other, note]), expected);
  }
});
