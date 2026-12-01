# Layer 5 — Deterministic Fault Simulation (`tests/simulation/`)

`tests/simulation/` hosts Deterministic Simulation Testing (DST) and seeded Property-Based Testing (PBT) suites covering fault injection, concurrency, reconnect storms, backpressure, and parser/codec invariants.

`scripts/verify/nightly.mjs` (`pnpm verify:nightly`) discovers and runs `tests/simulation/*.test.ts` automatically when present. Suites must also run directly via:

```sh
node --test tests/simulation/*.test.ts
```

## DST 3-Pillar Architecture & 2 Judges

Every simulation suite should follow the deterministic 3-pillar structure:

1. **Single-Threaded Discrete Event Loop**: drive scheduled events (frames, ticks, disconnects, reconnects, timeouts) from an explicit deterministic queue rather than OS thread/timer races.
2. **Virtual Clock**: advance simulated time explicitly (`clock.advance(ms)`) so reconnect backoffs, TTL expiries, and heartbeats execute in milliseconds with zero real wall-clock `setTimeout` sleeps.
3. **Seeded PRNG Fault Injector**: inject faults (packet drop, reorder, duplicate, torn/truncated frame, network partition, relay restart) strictly from a deterministic PRNG seed — NEVER unseeded `Math.random()`.

Assert **2 Judges** after every simulation run:

- **Safety Judge**: invariants that must NEVER be violated at any step (no silent data loss, no corrupted state/ownership spoofing, no uncaught crash, no unbounded buffer leak).
- **Liveness Judge**: invariants that must hold once faults heal (hosts reconnect and republish snapshots, streams recover via RPC polling, no reconnect livelock).

## PBT 4 Oracle-Free Laws

For seeded property fuzzing (`256–1000` cases per seed), prefer oracle-free laws:

1. **Roundtrip**: `decode(encode(x)) === x` (e.g., `rowsChange`/`applyRows`, binary portal frames, `DirectCipher`, pair/join links).
2. **Idempotence**: `f(f(x)) === f(x)` (e.g., normalization, deduplication, config parsing).
3. **Conservation / Structural Invariant**: counts, byte bounds, acyclic trees, and device ownership remain intact.
4. **Differential Oracle**: compare an optimized implementation against a simple reference model across identical seeded inputs.

## Regression-Seed Convention

- Always include a fixed default seed (overridable via `SIM_SEED`), and include `seed=<n> step=<k>` in every assertion message.
- When a seed uncovers a real bug, pin that exact failing seed in a permanent regression case (`REGRESSION_SEEDS = [...]`) or record it under `tests/bugs/<domain>-bugs.test.ts` until fixed.
- Zero live external network calls and zero interaction with real agents.

## Onboarding Template

```ts
import test from "node:test";
import assert from "node:assert/strict";

const DEFAULT_SEEDS = [20261201, 20261202] as const;

function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test("simulation: <safety and liveness invariant under seeded faults>", () => {
  const seeds = process.env.SIM_SEED
    ? [Number.parseInt(process.env.SIM_SEED, 10) >>> 0]
    : [...DEFAULT_SEEDS];

  for (const seed of seeds) {
    const rng = createRng(seed);
    let virtualNowMs = 1_700_000_000_000;

    for (let step = 0; step < 200; step++) {
      virtualNowMs += Math.floor(rng() * 1_000);
      // 1. Inject deterministic fault from rng() at virtualNowMs.
      // 2. Assert Safety invariant on every step.
      assert.ok(virtualNowMs > 0, `seed=${seed} step=${step}`);
    }
    // 3. Heal faults, advance virtual clock, and assert Liveness convergence.
  }
});
```
