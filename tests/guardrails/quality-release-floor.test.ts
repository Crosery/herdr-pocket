import assert from "node:assert/strict";
import { test } from "node:test";
import { aggregate, releaseTargets } from "../../scripts/verify/quality/score.mjs";

const perfect = aggregate(aggregate([]).dimensions.map(({id}) => ({id,score:100})));
function scored(assignment: Record<string,number>) {
  return aggregate(perfect.dimensions.map(({id}) => ({id,score:assignment[id] ?? 100})));
}

test("不能用高总分抵消低于发布目标的任一组；等于目标且无退步可过分数门", () => {
  for (const name of Object.keys(perfect.families)) {
    const keys = perfect.dimensions.filter(d=>d.family===name).map(d=>d.id);
    const familyAt = (score:number) => scored(Object.fromEntries(keys.map(k=>[k,score])));
    const exact = familyAt(95);
    assert.deepEqual(releaseTargets(exact,exact),[]);
    const below = familyAt(94.99);
    assert.ok(below.score > 95);
    assert.ok(releaseTargets(below,below).some(v=>v.includes(name)));
  }
});

test("即使高于目标且总分提高，组内单项退步也不能抵消；缺测无条件阻断", () => {
  const a = scored({geometry:96});
  const b = scored({geometry:100,journey:99});
  assert.ok(b.score > a.score);
  assert.ok(releaseTargets(a,b).some(v=>v.includes("journey")));
  assert.ok(releaseTargets(b,aggregate([])).length);
  assert.ok(releaseTargets(aggregate([]),perfect).length);
});
