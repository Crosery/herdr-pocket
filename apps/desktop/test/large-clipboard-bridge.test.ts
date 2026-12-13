import test from 'node:test';
import assert from 'node:assert/strict';
import { copyToClipboard } from '../src/lib/bridge.ts';

const html = '<html lang="zh">\r\n' + '排期 <p>\\" 🟢</p>\n'.repeat(12000) + '</html>';

test('large macOS clipboard writes use one raw UTF-8 IPC without DOM selection or lossy JSON', async t => {
  const old = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const calls: unknown[][] = [];
  Object.defineProperty(globalThis, 'window', {configurable:true, value:{ __TAURI_INTERNALS__:{invoke: async (...args: unknown[])=>{calls.push(args); return true;}} }});
  const platform = Object.getOwnPropertyDescriptor(navigator,'platform');
  Object.defineProperty(navigator,'platform',{configurable:true,value:'MacIntel'});
  t.after(() => {
    if (old) Object.defineProperty(globalThis, 'window',old); else Reflect.deleteProperty(globalThis,'window');
    if (platform) Object.defineProperty(navigator,'platform',platform); else Reflect.deleteProperty(navigator,'platform');
  });
  assert.equal(await copyToClipboard(html),true);
  assert.equal(calls.length,1);
  assert.equal(calls[0]?.[0],'write_plain_clipboard');
  assert.ok(calls[0]?.[1] instanceof Uint8Array);
  assert.equal(new TextDecoder().decode(calls[0][1]),html);
});

test('denied clipboard permission never creates a full-size textarea or leaks a copy listener', async t => {
  let oncopy: ((event: unknown)=>void) | undefined;
  let data = '';
  const original = Object.getOwnPropertyDescriptor(globalThis,'document');
  Object.defineProperty(globalThis,'document',{configurable:true,value:{
    createElement:()=>{throw new Error('no temporary selection');},
    addEventListener(type:string, cb:typeof oncopy){if(type==='copy') oncopy=cb;},
    removeEventListener(type:string, cb:typeof oncopy){if(type==='copy' && oncopy===cb) oncopy=undefined;},
    execCommand(){oncopy?.({preventDefault(){},stopImmediatePropagation(){},clipboardData:{setData(type:string,value:string){assert.equal(type,'text/plain'); data=value;}}});return true;},
  }});
  t.after(()=>{if(original) Object.defineProperty(globalThis,'document',original);else Reflect.deleteProperty(globalThis,'document');});
  assert.equal(await copyToClipboard(html), true);
  assert.equal(data,html);
  assert.equal(oncopy,undefined);
});
