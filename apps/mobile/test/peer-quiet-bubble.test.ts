import assert from "node:assert/strict";
import test from "node:test";

test("mobile keeps verified sender navigation and long press reply without an inline arrow", async () => {
  const spec: string = "node:fs";
  const fs = await import(spec);
  const source = fs.readFileSync(new URL("../src/components/PeerMessageRow.tsx", import.meta.url), "utf8");
  assert.ok(!/reply-outline/.test(source));
  assert.ok(/onLongPress=/.test(source));
  assert.ok(/router.push/.test(source));
  assert.ok(/setOpen\(!open\)/.test(source));
});

test("loss of the verified sender closes the composer, preserves its draft and keeps send guarded", async () => {
  const spec: string = "node:fs";
  const fs = await import(spec);
  const source = fs.readFileSync(new URL("../src/components/PeerMessageRow.tsx", import.meta.url), "utf8");
  assert.ok(/if \(!target\) setReply\(false\)/.test(source));
  assert.equal(source.match(/setDraft\(""\)/g)?.length, 1);
  assert.ok(/!target \|\| !current\(\)/.test(source));
});
