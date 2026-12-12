import {readFileSync} from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
const src=(file:string)=>readFileSync(new URL(`../src/${file}`,import.meta.url),'utf8');

test('incoming correspondence hugs content, mirrors the outgoing corner, and is not a panel',()=>{
  const rule=src('styles/chat-tools.css').match(/\.peer-row\s*\{([^}]+)\}/)?.[1] ?? '';
  assert.match(rule,/width: fit-content/);
  assert.match(rule,/border-bottom-left-radius: 6px/);
  assert.doesNotMatch(rule,/border-inline-start|box-shadow|gradient/);
});

test('temporarily opening usage details cannot register a second handoff for a tucked browser',()=>{
  const s=src('components/AiBrowserFloatingPiP.tsx');
  assert.match(s,/if \(modalOpen \|\| overlaysOpen > 0 \|\| selection\.occludedByNative\) return;/);
  assert.match(s,/clearFloatingAiBrowserLayer\(registeredDock\.current\)/);
});
