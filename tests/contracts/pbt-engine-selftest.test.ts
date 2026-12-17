import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  PbtCoverageError,
  PbtFailureError,
  Rng,
  assertAsyncModel,
  assertAsyncProperty,
  assertModel,
  assertProperty,
  gen,
  type AsyncModelCommand,
  type ModelCommand,
} from "../_pbt.ts";

describe("PBT engine self-test: determinism, shrinking minimality, ddmin, and coverage gates", () => {
  test("Mulberry32 Rng is 100% deterministic for identical seeds and diverges across distinct seeds", () => {
    const a = new Rng(0x12345678);
    const b = new Rng(0x12345678);
    const c = new Rng(0x87654321);

    const seqA = Array.from({ length: 64 }, () => a.nextUint32());
    const seqB = Array.from({ length: 64 }, () => b.nextUint32());
    const seqC = Array.from({ length: 64 }, () => c.nextUint32());

    assert.deepEqual(seqA, seqB);
    assert.notDeepEqual(seqA, seqC);

    // Forking does not break reproducibility
    const f1 = new Rng(42).fork(7).int(0, 1_000_000);
    const f2 = new Rng(42).fork(7).int(0, 1_000_000);
    assert.equal(f1, f2);
  });

  test("integrated RoseTree shrinking minimizes integer, array, and dependent chain counterexamples to exact minima", () => {
    // 1. Integer shrinks directly to exact threshold 10
    let caughtInt: unknown;
    try {
      assertProperty(
        gen.int(0, 1000),
        (n) => {
          assert.ok(n < 10, `expected n < 10, got ${n}`);
        },
        { name: "int-threshold", seed: 101, runs: 80 },
      );
    } catch (err) {
      caughtInt = err;
    }
    assert.ok(caughtInt instanceof PbtFailureError);
    assert.equal(caughtInt.counterexample, 10);
    assert.match(caughtInt.message, /PBT_SEED=101/);

    // 2. Array shrinks to exact minimal 2-element pair [5, 5] for "sum < 10"
    let caughtArr: unknown;
    try {
      assertProperty(
        gen.array(gen.int(0, 20), { minLength: 0, maxLength: 15 }),
        (arr) => {
          const sum = arr.reduce((acc, v) => acc + v, 0);
          assert.ok(sum < 10 || arr.length < 2, `sum=${sum} len=${arr.length}`);
        },
        { name: "array-min-sum", seed: 202, runs: 100 },
      );
    } catch (err) {
      caughtArr = err;
    }
    assert.ok(caughtArr instanceof PbtFailureError);
    const minArr = caughtArr.counterexample as number[];
    assert.equal(minArr.length, 2);
    assert.equal(minArr[0]! + minArr[1]!, 10);

    // 3. Monadic chain preserves dependent structural invariant (y >= x) throughout shrinking!
    const dependentGen = gen.int(0, 50).chain((x) => gen.int(x, x + 50).map((y) => ({ x, y })));
    let caughtChain: unknown;
    try {
      assertProperty(
        dependentGen,
        ({ x, y }) => {
          // Invariant guaranteed by chain must hold even during shrinking
          assert.ok(y >= x, `chain violated y >= x: ${x}, ${y}`);
          assert.ok(y - x < 7, `gap too large: ${y - x}`);
        },
        { name: "chain-preserves-invariant", seed: 303, runs: 100 },
      );
    } catch (err) {
      caughtChain = err;
    }
    assert.ok(caughtChain instanceof PbtFailureError);
    const minPair = caughtChain.counterexample as { x: number; y: number };
    assert.equal(minPair.x, 0);
    assert.equal(minPair.y, 7);
  });

  test("2-phase stateful model shrinking (ddmin + payload shrink) isolates minimal failing 2-step sequence", () => {
    interface BuggyModel {
      armed: boolean;
      value: number;
    }
    type Cmd = ModelCommand<BuggyModel, BuggyModel, number>;

    const cmdGen = gen.oneOf<Cmd>(
      gen.int(0, 100).map((n) => ({
        name: "noop",
        payload: n,
        run() {},
      })),
      gen.int(1, 50).map((n) => ({
        name: "arm",
        payload: n,
        run(m) {
          if (n >= 5) m.armed = true;
        },
      })),
      gen.int(1, 50).map((n) => ({
        name: "trigger",
        payload: n,
        run(m) {
          if (m.armed && n >= 3) {
            m.value = -1; // planted invariant violation
          }
        },
      })),
    );

    let caughtModel: unknown;
    try {
      assertModel(cmdGen, {
        name: "ddmin-2-step-bug",
        seed: 404,
        runs: 120,
        minCommands: 10,
        maxCommands: 22,
        setup: () => {
          const s: BuggyModel = { armed: false, value: 0 };
          return { model: s, sut: s };
        },
        invariant: (m) => {
          assert.ok(m.value >= 0, "value must stay non-negative");
        },
      });
    } catch (err) {
      caughtModel = err;
    }

    assert.ok(caughtModel instanceof PbtFailureError);
    const trace = caughtModel.counterexample as Array<{ step: number; name: string; payload: number }>;
    assert.equal(trace.length, 2, `ddmin must shrink trace to exactly 2 steps, got ${JSON.stringify(trace)}`);
    assert.equal(trace[0]!.name, "arm");
    assert.equal(trace[0]!.payload, 5);
    assert.equal(trace[1]!.name, "trigger");
    assert.equal(trace[1]!.payload, 3);
  });

  test("coverage gate enforces minimum bucket percentages and rejects vacuous generators", () => {
    // Passing coverage gate
    const okRes = assertProperty(
      gen.int(-10, 10),
      (n) => {
        assert.ok(Number.isInteger(n));
      },
      {
        name: "coverage-pass",
        seed: 505,
        runs: 100,
        classify: (n) => (n < 0 ? "neg" : n === 0 ? "zero" : "pos"),
        coverage: { neg: 20, pos: 20 },
      },
    );
    assert.equal(okRes.runs, 100);
    assert.ok((okRes.coverage.neg ?? 0) >= 20);
    assert.ok((okRes.coverage.pos ?? 0) >= 20);

    // Failing coverage gate (never produces "rare" bucket)
    assert.throws(
      () =>
        assertProperty(
          gen.int(0, 10),
          (n) => {
            assert.ok(n >= 0);
          },
          {
            name: "coverage-fail",
            seed: 606,
            runs: 50,
            classify: (n) => (n < 0 ? "rare_neg" : "non_neg"),
            coverage: { rare_neg: 5 },
          },
        ),
      (err) => err instanceof PbtCoverageError && /rare_neg/.test(err.message),
    );
  });

  test("pinned examples, regressionSeeds, assertAsyncProperty, and assertAsyncModel all work deterministically", async () => {
    // Pinned example fails even if generator never produces it
    assert.throws(
      () =>
        assertProperty(
          gen.constant(1),
          (n) => {
            assert.ok(n > 0);
          },
          { name: "pinned-example-fail", examples: [-1] },
        ),
      (err) => err instanceof PbtFailureError && err.counterexample === -1,
    );

    // Async property + async model
    const asyncPropRes = await assertAsyncProperty(
      gen.int(0, 50),
      async (n) => {
        await Promise.resolve();
        assert.equal(n + 0, n);
      },
      { name: "async-prop-ok", seed: 707, runs: 40 },
    );
    assert.equal(asyncPropRes.runs, 40);

    type AsyncCmd = AsyncModelCommand<{ count: number }, { count: number }, number>;
    const asyncCmdGen = gen.int(1, 5).map<AsyncCmd>((delta) => ({
      name: "inc",
      payload: delta,
      async run(m, s) {
        await Promise.resolve();
        m.count += delta;
        s.count += delta;
      },
    }));
    const asyncModelRes = await assertAsyncModel(asyncCmdGen, {
      name: "async-model-ok",
      seed: 808,
      runs: 25,
      minCommands: 2,
      maxCommands: 8,
      setup: () => ({ model: { count: 0 }, sut: { count: 0 } }),
      invariant: (m, s) => {
        assert.equal(s.count, m.count);
      },
    });
    assert.equal(asyncModelRes.runs, 25);
  });
});
