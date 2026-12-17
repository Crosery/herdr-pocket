/**
 * Zero-dependency deterministic Property-Based Testing (PBT) and Stateful Model-Checking
 * engine with Mulberry32 PRNG, lazy RoseTree integrated shrinking, ddmin command-sequence
 * minimization, pinned regression seeds/examples, and anti-vacuity coverage gates.
 *
 * Intentionally uses zero Node-only module imports so root contract tests, Desktop tests,
 * and Mobile Expo tests can all share one strict-TypeScript engine.
 */

// ---------------------------------------------------------------------------
// Deterministic PRNG (Mulberry32 — strictly seeded, never uses system entropy)
// ---------------------------------------------------------------------------

const MULBERRY32_STEP = 0x6d2b79f5;
const UINT32_MOD = 0x1_0000_0000;
const FNV_OFFSET_BASIS = 2166136261;
const FNV_PRIME = 16777619;

export const DEFAULT_PBT_RUNS = 120;
export const DEFAULT_PBT_MAX_SHRINKS = 1200;
const DEFAULT_FILTER_MAX_ATTEMPTS = 64;

export function hashSeed(label: string, baseSeed = 0x517cc1b7): number {
  let h = (FNV_OFFSET_BASIS ^ (baseSeed >>> 0)) >>> 0;
  for (let i = 0; i < label.length; i += 1) {
    h ^= label.charCodeAt(i);
    h = Math.imul(h, FNV_PRIME) >>> 0;
  }
  return h >>> 0;
}

export class Rng {
  private state: number;

  constructor(seed: number) {
    this.state = seed >>> 0;
  }

  /** Next unsigned 32-bit integer in `[0, 2^32 - 1]`. */
  nextUint32(): number {
    let t = (this.state = (this.state + MULBERRY32_STEP) >>> 0);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (t ^ (t >>> 14)) >>> 0;
  }

  /** Uniform floating-point value in `[0, 1)`. */
  nextFloat(): number {
    return this.nextUint32() / UINT32_MOD;
  }

  /** Uniform integer in `[min, max]` inclusive. */
  int(min: number, max: number): number {
    const lo = Math.ceil(Math.min(min, max));
    const hi = Math.floor(Math.max(min, max));
    if (lo >= hi) return lo;
    const span = hi - lo + 1;
    if (span <= UINT32_MOD) {
      return lo + Math.floor(this.nextFloat() * span);
    }
    // 53-bit draw for spans wider than 2^32
    const hiBits = this.nextUint32() & 0x001f_ffff;
    const loBits = this.nextUint32();
    const frac = (hiBits * UINT32_MOD + loBits) / 0x0020_0000_0000_0000;
    return Math.min(hi, lo + Math.floor(frac * span));
  }

  bool(pTrue = 0.5): boolean {
    return this.nextFloat() < pTrue;
  }

  pick<T>(items: readonly T[]): T {
    if (items.length === 0) {
      throw new Error("Rng.pick() called with empty array");
    }
    return items[this.int(0, items.length - 1)]!;
  }

  /** Derives an independent child RNG stream without aliasing parent state. */
  fork(salt = 0): Rng {
    const mixed = (this.nextUint32() ^ Math.imul((salt >>> 0) + 1, 0x9e3779b1)) >>> 0;
    return new Rng(mixed);
  }

  clone(): Rng {
    return new Rng(this.state);
  }
}

// ---------------------------------------------------------------------------
// Environment Configuration (PBT_SEED / PBT_TRIAL / PBT_RUNS / PBT_MAX_SHRINKS)
// ---------------------------------------------------------------------------

interface EnvHost {
  process?: { env?: Record<string, string | undefined> };
}

function readEnvInt(key: string): number | undefined {
  const raw = (globalThis as EnvHost).process?.env?.[key];
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export interface ResolvedPbtConfig {
  seed: number;
  runs: number;
  maxShrinks: number;
  trialFilter?: number;
}

export function resolvePbtConfig(opts: {
  name?: string;
  seed?: number;
  runs?: number;
  maxShrinks?: number;
}): ResolvedPbtConfig {
  const envSeed = readEnvInt("PBT_SEED");
  const envRuns = readEnvInt("PBT_RUNS");
  const envMaxShrinks = readEnvInt("PBT_MAX_SHRINKS");
  const envTrial = readEnvInt("PBT_TRIAL");

  const defaultSeed = opts.seed !== undefined ? opts.seed >>> 0 : hashSeed(opts.name ?? "pbt");
  const seed = envSeed !== undefined ? envSeed >>> 0 : defaultSeed;
  const runs = Math.max(1, envRuns ?? opts.runs ?? DEFAULT_PBT_RUNS);
  const maxShrinks = Math.max(0, envMaxShrinks ?? opts.maxShrinks ?? DEFAULT_PBT_MAX_SHRINKS);
  const trialFilter = envTrial !== undefined && envTrial >= 0 ? envTrial : undefined;

  return { seed, runs, maxShrinks, ...(trialFilter !== undefined ? { trialFilter } : {}) };
}

// ---------------------------------------------------------------------------
// Lazy RoseTree<T> for Integrated Shrinking
// ---------------------------------------------------------------------------

export interface RoseTree<T> {
  readonly value: T;
  readonly children: () => Iterable<RoseTree<T>>;
}

const EMPTY_ITERABLE: Iterable<never> = {
  [Symbol.iterator]() {
    return { next: () => ({ done: true as const, value: undefined }) };
  },
};

export function roseLeaf<T>(value: T): RoseTree<T> {
  return { value, children: () => EMPTY_ITERABLE };
}

export function roseNode<T>(value: T, children: () => Iterable<RoseTree<T>>): RoseTree<T> {
  return { value, children };
}

export function roseMap<A, B>(tree: RoseTree<A>, fn: (a: A) => B): RoseTree<B> {
  return roseNode(fn(tree.value), function* () {
    for (const child of tree.children()) {
      yield roseMap(child, fn);
    }
  });
}

export function roseChain<A, B>(tree: RoseTree<A>, fn: (a: A) => RoseTree<B>): RoseTree<B> {
  const inner = fn(tree.value);
  return roseNode(inner.value, function* () {
    for (const childA of tree.children()) {
      yield roseChain(childA, fn);
    }
    for (const childB of inner.children()) {
      yield childB;
    }
  });
}

export function roseFilter<T>(tree: RoseTree<T>, pred: (t: T) => boolean): RoseTree<T> {
  return roseNode(tree.value, function* () {
    for (const child of tree.children()) {
      if (pred(child.value)) {
        yield roseFilter(child, pred);
      }
    }
  });
}

/** Generates monotonically shrinking integer steps from `value` toward `target` (binary halving). */
export function shrinkIntTowards(target: number, value: number): number[] {
  if (value === target) return [];
  const out: number[] = [];
  const seen = new Set<number>([value]);
  const push = (n: number) => {
    if (!seen.has(n)) {
      seen.add(n);
      out.push(n);
    }
  };
  push(target);
  let diff = value - target;
  while (Math.abs(diff) > 1) {
    diff = diff > 0 ? Math.floor(diff / 2) : Math.ceil(diff / 2);
    push(value - diff);
  }
  const stepOne = value > target ? value - 1 : value + 1;
  push(stepOne);
  return out;
}

export function roseInt(value: number, target = 0): RoseTree<number> {
  return roseNode(value, function* () {
    for (const next of shrinkIntTowards(target, value)) {
      yield roseInt(next, target);
    }
  });
}

/** Integrated shrinking for arrays: binary chunk removal (down to `minLen`) + per-element shrinks. */
export function roseArray<T>(trees: readonly RoseTree<T>[], minLen = 0): RoseTree<T[]> {
  return roseNode(
    trees.map((t) => t.value),
    function* () {
      const n = trees.length;
      if (n > minLen) {
        // 1. Try empty/min-length prefix first when possible
        if (minLen === 0 && n > 1) {
          yield roseArray([], 0);
        }
        // 2. Binary chunk deletion: remove half, quarter, ..., down to single elements
        let chunk = Math.floor((n - minLen) / 2);
        while (chunk >= 1) {
          for (let start = 0; start + chunk <= n; start += chunk) {
            if (n - chunk < minLen) break;
            const sliced = [...trees.slice(0, start), ...trees.slice(start + chunk)];
            yield roseArray(sliced, minLen);
          }
          if (chunk === 1) break;
          chunk = Math.floor(chunk / 2);
        }
        // Ensure single-element removals for indices missed when chunk > 1
        if (n - 1 >= minLen) {
          for (let i = 0; i < n; i += 1) {
            const without = [...trees.slice(0, i), ...trees.slice(i + 1)];
            yield roseArray(without, minLen);
          }
        }
      }
      // 3. Shrink individual elements in place
      for (let i = 0; i < n; i += 1) {
        const cur = trees[i]!;
        for (const child of cur.children()) {
          const next = trees.slice();
          next[i] = child;
          yield roseArray(next, minLen);
        }
      }
    },
  );
}

// ---------------------------------------------------------------------------
// Composable Generator<T> Interface & Built-in + Domain Generators
// ---------------------------------------------------------------------------

export interface Gen<T> {
  generate(rng: Rng, size: number): RoseTree<T>;
  map<B>(fn: (a: T) => B): Gen<B>;
  chain<B>(fn: (a: T) => Gen<B>): Gen<B>;
  filter(pred: (a: T) => boolean, maxAttempts?: number): Gen<T>;
}

export function makeGen<T>(generate: (rng: Rng, size: number) => RoseTree<T>): Gen<T> {
  const self: Gen<T> = {
    generate,
    map<B>(fn: (a: T) => B): Gen<B> {
      return makeGen((rng, size) => roseMap(self.generate(rng, size), fn));
    },
    chain<B>(fn: (a: T) => Gen<B>): Gen<B> {
      return makeGen((rng, size) => {
        const outerRng = rng.fork(1);
        const innerSeed = rng.nextUint32();
        const outerTree = self.generate(outerRng, size);
        return roseChain(outerTree, (a) => fn(a).generate(new Rng(innerSeed), size));
      });
    },
    filter(pred: (a: T) => boolean, maxAttempts = DEFAULT_FILTER_MAX_ATTEMPTS): Gen<T> {
      return makeGen((rng, size) => {
        for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
          const tree = self.generate(rng, size);
          if (pred(tree.value)) {
            return roseFilter(tree, pred);
          }
        }
        throw new Error(`Gen.filter() failed to satisfy predicate within ${maxAttempts} attempts`);
      });
    },
  };
  return self;
}

const UNICODE_CLUSTERS = [
  "a",
  "z",
  "0",
  " ",
  "-",
  "_",
  "/",
  ".",
  "中",
  "文",
  "测",
  "试",
  "λ",
  "é",
  "e\u0301", // combining acute
  "𝄞", // astral surrogate pair
  "👍🏽", // Fitzpatrick skin tone
  "🇨🇳", // regional indicator flag pair
  "🇺🇸",
  "1️⃣", // keycap sequence
  "👨‍👩‍👧‍👦", // ZWJ family emoji
  "\r\n",
  "\n",
] as const;

const SEMVER_PRE_WORDS = ["alpha", "beta", "rc", "nightly", "dev", "preview", "a1", "0a"] as const;
const SEMVER_HUGE_NUMS = [
  "9007199254740991",
  "9007199254740992",
  "9007199254740993",
  "9007199254740994",
  "18446744073709551615",
  "18446744073709551616",
  "999999999999999999999999999999",
] as const;

export const gen = {
  map<A, B>(g: Gen<A>, fn: (a: A) => B): Gen<B> {
    return g.map(fn);
  },

  chain<A, B>(g: Gen<A>, fn: (a: A) => Gen<B>): Gen<B> {
    return g.chain(fn);
  },

  filter<T>(g: Gen<T>, pred: (a: T) => boolean, maxAttempts = DEFAULT_FILTER_MAX_ATTEMPTS): Gen<T> {
    return g.filter(pred, maxAttempts);
  },

  constant<T>(value: T): Gen<T> {
    return makeGen(() => roseLeaf(value));
  },

  bool(pTrue = 0.5): Gen<boolean> {
    return makeGen((rng) => {
      const v = rng.bool(pTrue);
      return v ? roseNode(true, () => [roseLeaf(false)]) : roseLeaf(false);
    });
  },

  int(min: number, max: number): Gen<number> {
    const lo = Math.ceil(Math.min(min, max));
    const hi = Math.floor(Math.max(min, max));
    const target = lo <= 0 && hi >= 0 ? 0 : lo > 0 ? lo : hi;
    return makeGen((rng, size) => {
      if (lo === hi) return roseLeaf(lo);
      // 15% edge-case bias (min, max, 0, ±1) for fast boundary discovery
      if (rng.bool(0.15)) {
        const edges = [lo, hi];
        if (lo <= 0 && hi >= 0) edges.push(0);
        if (lo <= 1 && hi >= 1) edges.push(1);
        if (lo <= -1 && hi >= -1) edges.push(-1);
        return roseInt(rng.pick(edges), target);
      }
      // Mild size scaling on wide ranges so early trials stay compact while later trials reach full span
      const scale = Math.min(1, Math.max(0.1, size / 100));
      const span = hi - lo;
      const effSpan = span > 200 ? Math.max(20, Math.floor(span * scale)) : span;
      const center = target;
      const effLo = Math.max(lo, center - Math.floor(effSpan / 2));
      const effHi = Math.min(hi, effLo + effSpan);
      return roseInt(rng.int(effLo, effHi), target);
    });
  },

  nat(max = 100): Gen<number> {
    return gen.int(0, Math.max(0, max));
  },

  float(min = -1000, max = 1000): Gen<number> {
    const lo = Math.min(min, max);
    const hi = Math.max(min, max);
    const target = lo <= 0 && hi >= 0 ? 0 : lo;
    const makeFloatTree = (val: number, depth = 0): RoseTree<number> => {
      if (depth >= 8 || val === target) return roseLeaf(val);
      return roseNode(val, function* () {
        yield roseLeaf(target);
        const truncated = Math.trunc(val);
        if (truncated !== val && truncated >= lo && truncated <= hi) {
          yield makeFloatTree(truncated, depth + 1);
        }
        const mid = (val + target) / 2;
        if (mid !== val && mid !== target && Number.isFinite(mid)) {
          yield makeFloatTree(mid, depth + 1);
        }
      });
    };
    return makeGen((rng) => {
      if (rng.bool(0.12)) {
        const edges = [lo, hi];
        if (lo <= 0 && hi >= 0) edges.push(0);
        return makeFloatTree(rng.pick(edges));
      }
      return makeFloatTree(lo + rng.nextFloat() * (hi - lo));
    });
  },

  adversarialNumber(min = -1_000_000, max = 1_000_000): Gen<number> {
    const specials = [
      0,
      -0,
      1,
      -1,
      NaN,
      Infinity,
      -Infinity,
      1e-9,
      -1e-9,
      Number.MAX_SAFE_INTEGER,
      Number.MIN_SAFE_INTEGER,
      min,
      max,
    ];
    return gen.weighted<number>([
      [35, gen.constantFrom(...specials)],
      [35, gen.int(Math.max(-1_000_000, Math.trunc(min)), Math.min(1_000_000, Math.trunc(max)))],
      [30, gen.float(min, max)],
    ]);
  },

  constantFrom<T>(...values: readonly T[]): Gen<T> {
    if (values.length === 0) {
      throw new Error("gen.constantFrom() requires at least one value");
    }
    return gen.int(0, values.length - 1).map((idx) => values[idx]!);
  },

  oneOf<T>(...gens: readonly Gen<T>[]): Gen<T> {
    if (gens.length === 0) {
      throw new Error("gen.oneOf() requires at least one generator");
    }
    return makeGen((rng, size) => {
      const idx = rng.int(0, gens.length - 1);
      const chosen = gens[idx]!.generate(rng.fork(idx), size);
      if (idx === 0) return chosen;
      // Integrated shrink: try first generator's simpler value as fallback, then shrink chosen
      const firstFallback = gens[0]!.generate(rng.fork(0), Math.min(size, 10));
      return roseNode(chosen.value, function* () {
        yield firstFallback;
        yield* chosen.children();
      });
    });
  },

  weighted<T>(entries: readonly (readonly [number, Gen<T>])[]): Gen<T> {
    if (entries.length === 0) {
      throw new Error("gen.weighted() requires at least one [weight, gen] entry");
    }
    let totalWeight = 0;
    for (const [w] of entries) {
      if (w > 0) totalWeight += w;
    }
    if (totalWeight <= 0) {
      throw new Error("gen.weighted() requires positive total weight");
    }
    return makeGen((rng, size) => {
      let r = rng.nextFloat() * totalWeight;
      let chosenIdx = entries.length - 1;
      for (let i = 0; i < entries.length; i += 1) {
        const w = entries[i]![0];
        if (w <= 0) continue;
        r -= w;
        if (r < 0) {
          chosenIdx = i;
          break;
        }
      }
      const chosen = entries[chosenIdx]![1].generate(rng.fork(chosenIdx), size);
      if (chosenIdx === 0) return chosen;
      const baseFallback = entries[0]![1].generate(rng.fork(0), Math.min(size, 10));
      return roseNode(chosen.value, function* () {
        yield baseFallback;
        yield* chosen.children();
      });
    });
  },

  option<T>(inner: Gen<T>, pNone = 0.2): Gen<T | undefined> {
    return makeGen((rng, size) => {
      if (rng.bool(pNone)) return roseLeaf(undefined);
      const tree = inner.generate(rng, size);
      return roseNode<T | undefined>(tree.value, function* () {
        yield roseLeaf(undefined);
        for (const c of tree.children()) {
          yield c;
        }
      });
    });
  },

  nullable<T>(inner: Gen<T>, pNull = 0.2): Gen<T | null> {
    return makeGen((rng, size) => {
      if (rng.bool(pNull)) return roseLeaf(null);
      const tree = inner.generate(rng, size);
      return roseNode<T | null>(tree.value, function* () {
        yield roseLeaf(null);
        for (const c of tree.children()) {
          yield c;
        }
      });
    });
  },

  array<T>(elem: Gen<T>, opts?: { minLength?: number; maxLength?: number }): Gen<T[]> {
    const minLen = Math.max(0, Math.floor(opts?.minLength ?? 0));
    const maxLen = Math.max(minLen, Math.floor(opts?.maxLength ?? Math.max(minLen, 16)));
    return makeGen((rng, size) => {
      const scaledMax = Math.min(maxLen, minLen + Math.max(1, Math.ceil(((maxLen - minLen) * Math.max(10, size)) / 100)));
      const len = rng.int(minLen, scaledMax);
      const trees: RoseTree<T>[] = [];
      for (let i = 0; i < len; i += 1) {
        trees.push(elem.generate(rng.fork(i + 1), size));
      }
      return roseArray(trees, minLen);
    });
  },

  tuple<T extends readonly Gen<unknown>[]>(
    ...gens: T
  ): Gen<{ [K in keyof T]: T[K] extends Gen<infer U> ? U : never }> {
    type TupleOut = { [K in keyof T]: T[K] extends Gen<infer U> ? U : never };
    const buildTupleTree = (trees: readonly RoseTree<unknown>[]): RoseTree<TupleOut> =>
      roseNode(trees.map((t) => t.value) as unknown as TupleOut, function* () {
        for (let i = 0; i < trees.length; i += 1) {
          for (const child of trees[i]!.children()) {
            const next = trees.slice();
            next[i] = child;
            yield buildTupleTree(next);
          }
        }
      });
    return makeGen((rng, size) => {
      const trees = gens.map((g, i) => g.generate(rng.fork(i + 1), size));
      return buildTupleTree(trees);
    });
  },

  record<R extends Record<string, Gen<unknown>>>(
    shape: R,
  ): Gen<{ [K in keyof R]: R[K] extends Gen<infer U> ? U : never }> {
    type RecOut = { [K in keyof R]: R[K] extends Gen<infer U> ? U : never };
    const keys = Object.keys(shape) as Array<keyof R>;
    const gensList = keys.map((k) => shape[k]!);
    return gen.tuple(...gensList).map((vals) => {
      const out = {} as RecOut;
      for (let i = 0; i < keys.length; i += 1) {
        out[keys[i]!] = vals[i] as RecOut[keyof R];
      }
      return out;
    });
  },

  asciiString(opts?: { minLength?: number; maxLength?: number; alphabet?: string }): Gen<string> {
    const alphabet =
      opts?.alphabet ?? "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_./: ";
    const charGen = gen.int(0, alphabet.length - 1).map((i) => alphabet[i]!);
    return gen.array(charGen, { minLength: opts?.minLength ?? 0, maxLength: opts?.maxLength ?? 24 }).map((cs) => cs.join(""));
  },

  unicodeString(opts?: { minLength?: number; maxLength?: number }): Gen<string> {
    const unitGen = gen.int(0, UNICODE_CLUSTERS.length - 1).map((i) => UNICODE_CLUSTERS[i]!);
    return gen
      .array(unitGen, { minLength: opts?.minLength ?? 0, maxLength: opts?.maxLength ?? 20 })
      .map((parts) => parts.join(""));
  },

  semver(opts?: { allowHugeIds?: boolean; allowBuildMeta?: boolean; allowLeadingV?: boolean }): Gen<string> {
    const allowHuge = opts?.allowHugeIds ?? true;
    const allowBuild = opts?.allowBuildMeta ?? true;
    const allowV = opts?.allowLeadingV ?? true;

    const coreNum = allowHuge
      ? gen.weighted<string>([
          [85, gen.int(0, 50).map(String)],
          [15, gen.constantFrom(...SEMVER_HUGE_NUMS)],
        ])
      : gen.int(0, 50).map(String);

    const preId = allowHuge
      ? gen.weighted<string>([
          [40, gen.constantFrom(...SEMVER_PRE_WORDS)],
          [40, gen.int(0, 99).map(String)],
          [20, gen.constantFrom(...SEMVER_HUGE_NUMS)],
        ])
      : gen.oneOf<string>(gen.constantFrom(...SEMVER_PRE_WORDS), gen.int(0, 99).map(String));

    const preList = gen.option(gen.array(preId, { minLength: 1, maxLength: 3 }), 0.45);
    const buildMeta = allowBuild
      ? gen.option(gen.constantFrom("build.1", "20261217", "sha.abcdef", "exp.001"), 0.7)
      : gen.constant<string | undefined>(undefined);
    const prefixV = allowV ? gen.bool(0.25) : gen.constant(false);

    return gen
      .record({
        v: prefixV,
        major: coreNum,
        minor: coreNum,
        patch: coreNum,
        pre: preList,
        build: buildMeta,
      })
      .map((r) => {
        const core = `${r.v ? "v" : ""}${r.major}.${r.minor}.${r.patch}`;
        const pre = r.pre && r.pre.length > 0 ? `-${r.pre.join(".")}` : "";
        const build = r.build ? `+${r.build}` : "";
        return `${core}${pre}${build}`;
      });
  },

  fileUri(): Gen<string> {
    const schemeGen = gen.constantFrom(
      "file:///",
      "file://localhost/",
      "file://",
      "/",
      "~/",
      "./",
      "C:/",
      "file:///C:/",
    );
    const dirSeg = gen.constantFrom(
      "Users",
      "dev",
      "work_file",
      "repo",
      "src",
      "my%20folder",
      "dir%23hash",
      "%2e%2e",
      "..",
      "中文目录",
    );
    const fileName = gen.constantFrom(
      "index.ts",
      "app.tsx",
      "notes.md",
      "file%231.ts",
      "file%3Fq.ts",
      "my%20file.json",
      "README.md",
      "demo.rs",
    );
    const suffixGen = gen.constantFrom(
      "",
      "#L12",
      "#L12-L34",
      "#L5C2-L10C8",
      ":42",
      ":42:7",
      ":10-20",
      "(15,3)",
      "?v=1",
      "#section-1",
    );
    return gen
      .record({
        scheme: schemeGen,
        dirs: gen.array(dirSeg, { minLength: 1, maxLength: 4 }),
        file: fileName,
        suffix: suffixGen,
      })
      .map((r) => `${r.scheme}${r.dirs.join("/")}/${r.file}${r.suffix}`);
  },

  markdownDoc(opts?: { maxBlocks?: number }): Gen<string> {
    const maxBlocks = Math.max(1, opts?.maxBlocks ?? 6);
    const paraBlock = gen
      .array(
        gen.constantFrom(
          "Hello world",
          "这是中文段落 👨‍👩‍👧‍👦",
          "**Summary A****Summary B**",
          "`inline **code****kept**`",
          "Line with emoji 🇨🇳 and e\u0301 combining",
          "## Heading line",
        ),
        { minLength: 1, maxLength: 2 },
      )
      .map((ls) => ls.join("\n"));

    const fenceBlock = gen
      .record({
        indent: gen.constantFrom("", " ", "  ", "   ", "    ", "\t"),
        char: gen.constantFrom("`", "~"),
        len: gen.int(3, 5),
        info: gen.constantFrom("", "ts", "json", "md", "text"),
        bodyLines: gen.array(
          gen.constantFrom("const x = 1;", "", "  **not****split**", "echo hi", "```inner"),
          { minLength: 1, maxLength: 4 },
        ),
        closed: gen.bool(0.85),
      })
      .map((f) => {
        const delim = f.char.repeat(f.len);
        const open = `${f.indent}${delim}${f.info}`;
        const close = f.closed ? `\n${f.indent}${delim}` : "";
        return `${open}\n${f.bodyLines.join("\n")}${close}`;
      });

    const sigPrefix = gen.option(gen.constantFrom("<signature>abc123</signature>\n", "<signature>s1</signature><signature>s2</signature> "), 0.75);
    const blockGen = gen.oneOf(paraBlock, fenceBlock);
    return gen
      .record({
        sig: sigPrefix,
        blocks: gen.array(blockGen, { minLength: 1, maxLength: maxBlocks }),
      })
      .map((d) => `${d.sig ?? ""}${d.blocks.join("\n\n")}`);
  },

  viewport(): Gen<{ width: number; height: number; zoom: number; panX: number; panY: number }> {
    return gen.record({
      width: gen.weighted([
        [75, gen.int(320, 3840)],
        [25, gen.constantFrom(1, 2, 100, 1280, 1920, 4096)],
      ]),
      height: gen.weighted([
        [75, gen.int(240, 2160)],
        [25, gen.constantFrom(1, 2, 100, 720, 1080, 2160)],
      ]),
      zoom: gen.weighted([
        [70, gen.float(0.25, 4.0)],
        [30, gen.constantFrom(0.1, 0.5, 1, 1.5, 2, 3, 5)],
      ]),
      panX: gen.float(-800, 800),
      panY: gen.float(-800, 800),
    });
  },
};

// ---------------------------------------------------------------------------
// Safe Formatting & Rich Failure Errors
// ---------------------------------------------------------------------------

function formatValue(val: unknown, maxChars = 600): string {
  try {
    const json = JSON.stringify(
      val,
      (_k, v) => {
        if (typeof v === "number" && !Number.isFinite(v)) return String(v);
        if (typeof v === "bigint") return `${v.toString()}n`;
        if (v instanceof Uint8Array) return `Uint8Array(${v.length})`;
        return v;
      },
      2,
    );
    if (typeof json === "string") {
      return json.length > maxChars ? `${json.slice(0, maxChars)}…` : json;
    }
  } catch {
    // fallback
  }
  const s = String(val);
  return s.length > maxChars ? `${s.slice(0, maxChars)}…` : s;
}

export class PbtFailureError extends Error {
  readonly seed: number;
  readonly trial: number;
  readonly shrinkSteps: number;
  readonly counterexample: unknown;
  readonly originalError: unknown;

  constructor(info: {
    name: string;
    seed: number;
    trial: number;
    shrinkSteps: number;
    shrinkEvals: number;
    original: unknown;
    shrunk: unknown;
    error: unknown;
    sourceLabel?: string;
  }) {
    const errMsg = info.error instanceof Error ? info.error.message : String(info.error);
    const msg = [
      `PBT property failed: ${info.name}`,
      info.sourceLabel ? `Source: ${info.sourceLabel}` : `Seed: ${info.seed} | Trial: ${info.trial} | Repro: PBT_SEED=${info.seed} PBT_TRIAL=${info.trial}`,
      `Shrinking: ${info.shrinkSteps} step(s) (${info.shrinkEvals} evals)`,
      `Minimal counterexample:\n${formatValue(info.shrunk)}`,
      ...(info.shrinkSteps > 0 ? [`Original failing input:\n${formatValue(info.original)}`] : []),
      `Failure: ${errMsg}`,
    ].join("\n");
    super(msg);
    this.name = "PbtFailureError";
    this.seed = info.seed;
    this.trial = info.trial;
    this.shrinkSteps = info.shrinkSteps;
    this.counterexample = info.shrunk;
    this.originalError = info.error;
  }
}

export class PbtCoverageError extends Error {
  constructor(name: string, totalTrials: number, deficiencies: readonly string[]) {
    super(
      `PBT coverage gate failed for "${name}" across ${totalTrials} trials:\n  - ${deficiencies.join("\n  - ")}`,
    );
    this.name = "PbtCoverageError";
  }
}

// ---------------------------------------------------------------------------
// Property Runner (`assertProperty` / `assertAsyncProperty`)
// ---------------------------------------------------------------------------

export interface PropertyOptions<T> {
  name?: string;
  runs?: number;
  seed?: number;
  maxShrinks?: number;
  /** Explicit deterministic inputs checked before random generation. */
  examples?: readonly T[];
  /** Pinned historical failure seeds always replayed before main trials. */
  regressionSeeds?: readonly number[];
  /** Optional classifier tagging each generated input for anti-vacuity coverage gates. */
  classify?: (value: T) => string | readonly string[] | null | undefined;
  /** Minimum required percentage (0..100) for each classified label across generated trials. */
  coverage?: Readonly<Record<string, number>>;
}

function recordClassification<T>(
  counts: Map<string, number>,
  classify: PropertyOptions<T>["classify"],
  value: T,
): void {
  if (!classify) return;
  const tag = classify(value);
  if (!tag) return;
  if (typeof tag === "string") {
    counts.set(tag, (counts.get(tag) ?? 0) + 1);
    return;
  }
  const uniq = new Set(tag);
  for (const label of uniq) {
    if (label) counts.set(label, (counts.get(label) ?? 0) + 1);
  }
}

function verifyCoverage(
  name: string,
  totalGenerated: number,
  counts: ReadonlyMap<string, number>,
  coverage: Readonly<Record<string, number>> | undefined,
): void {
  if (!coverage || totalGenerated <= 0) return;
  const deficiencies: string[] = [];
  for (const [label, minPct] of Object.entries(coverage)) {
    const hit = counts.get(label) ?? 0;
    const pct = (hit * 100) / totalGenerated;
    if (pct < minPct) {
      deficiencies.push(`label "${label}": ${hit}/${totalGenerated} (${pct.toFixed(1)}% < required ${minPct}%)`);
    }
  }
  if (deficiencies.length > 0) {
    throw new PbtCoverageError(name, totalGenerated, deficiencies);
  }
}

function shrinkRoseSync<T>(
  failingTree: RoseTree<T>,
  initialError: unknown,
  predicate: (value: T) => void,
  maxShrinks: number,
): { shrunk: T; error: unknown; steps: number; evals: number } {
  let currentTree = failingTree;
  let currentError = initialError;
  let steps = 0;
  let evals = 0;

  while (evals < maxShrinks) {
    let shrunkThisRound = false;
    for (const child of currentTree.children()) {
      if (evals >= maxShrinks) break;
      evals += 1;
      try {
        predicate(child.value);
      } catch (err) {
        currentTree = child;
        currentError = err;
        steps += 1;
        shrunkThisRound = true;
        break;
      }
    }
    if (!shrunkThisRound) break;
  }

  return { shrunk: currentTree.value, error: currentError, steps, evals };
}

async function shrinkRoseAsync<T>(
  failingTree: RoseTree<T>,
  initialError: unknown,
  predicate: (value: T) => Promise<void> | void,
  maxShrinks: number,
): Promise<{ shrunk: T; error: unknown; steps: number; evals: number }> {
  let currentTree = failingTree;
  let currentError = initialError;
  let steps = 0;
  let evals = 0;

  while (evals < maxShrinks) {
    let shrunkThisRound = false;
    for (const child of currentTree.children()) {
      if (evals >= maxShrinks) break;
      evals += 1;
      try {
        await predicate(child.value);
      } catch (err) {
        currentTree = child;
        currentError = err;
        steps += 1;
        shrunkThisRound = true;
        break;
      }
    }
    if (!shrunkThisRound) break;
  }

  return { shrunk: currentTree.value, error: currentError, steps, evals };
}

export function assertProperty<T>(
  generator: Gen<T>,
  predicate: (value: T) => void,
  opts: PropertyOptions<T> = {},
): { runs: number; seed: number; coverage: Record<string, number> } {
  const name = opts.name ?? "unnamed property";
  const cfg = resolvePbtConfig(opts);

  // 1. Pinned explicit examples
  if (opts.examples && cfg.trialFilter === undefined) {
    for (let i = 0; i < opts.examples.length; i += 1) {
      const ex = opts.examples[i]!;
      try {
        predicate(ex);
      } catch (err) {
        throw new PbtFailureError({
          name,
          seed: cfg.seed,
          trial: -1,
          shrinkSteps: 0,
          shrinkEvals: 0,
          original: ex,
          shrunk: ex,
          error: err,
          sourceLabel: `pinned example[${i}]`,
        });
      }
    }
  }

  // 2. Pinned regression seeds
  if (opts.regressionSeeds && cfg.trialFilter === undefined) {
    for (const regSeed of opts.regressionSeeds) {
      const rng = new Rng(regSeed >>> 0);
      const tree = generator.generate(rng, 100);
      try {
        predicate(tree.value);
      } catch (err) {
        const res = shrinkRoseSync(tree, err, predicate, cfg.maxShrinks);
        throw new PbtFailureError({
          name,
          seed: regSeed >>> 0,
          trial: 0,
          shrinkSteps: res.steps,
          shrinkEvals: res.evals,
          original: tree.value,
          shrunk: res.shrunk,
          error: res.error,
          sourceLabel: `regressionSeed=${regSeed >>> 0}`,
        });
      }
    }
  }

  // 3. Main seeded trials
  const counts = new Map<string, number>();
  const startTrial = cfg.trialFilter ?? 0;
  const endTrial = cfg.trialFilter !== undefined ? cfg.trialFilter + 1 : cfg.runs;
  let executed = 0;

  for (let trial = startTrial; trial < endTrial; trial += 1) {
    const trialSeed = (cfg.seed ^ Math.imul(trial + 1, 0x9e3779b1)) >>> 0;
    const size = Math.min(100, Math.max(1, Math.floor(((trial + 1) * 100) / Math.max(1, cfg.runs))));
    const tree = generator.generate(new Rng(trialSeed), size);
    executed += 1;
    recordClassification(counts, opts.classify, tree.value);
    try {
      predicate(tree.value);
    } catch (err) {
      const res = shrinkRoseSync(tree, err, predicate, cfg.maxShrinks);
      throw new PbtFailureError({
        name,
        seed: cfg.seed,
        trial,
        shrinkSteps: res.steps,
        shrinkEvals: res.evals,
        original: tree.value,
        shrunk: res.shrunk,
        error: res.error,
      });
    }
  }

  if (cfg.trialFilter === undefined) {
    verifyCoverage(name, executed, counts, opts.coverage);
  }

  const coverageSummary: Record<string, number> = {};
  for (const [label, hit] of counts.entries()) {
    coverageSummary[label] = executed > 0 ? Number(((hit * 100) / executed).toFixed(2)) : 0;
  }
  return { runs: executed, seed: cfg.seed, coverage: coverageSummary };
}

export async function assertAsyncProperty<T>(
  generator: Gen<T>,
  predicate: (value: T) => Promise<void> | void,
  opts: PropertyOptions<T> = {},
): Promise<{ runs: number; seed: number; coverage: Record<string, number> }> {
  const name = opts.name ?? "unnamed async property";
  const cfg = resolvePbtConfig(opts);

  if (opts.examples && cfg.trialFilter === undefined) {
    for (let i = 0; i < opts.examples.length; i += 1) {
      const ex = opts.examples[i]!;
      try {
        await predicate(ex);
      } catch (err) {
        throw new PbtFailureError({
          name,
          seed: cfg.seed,
          trial: -1,
          shrinkSteps: 0,
          shrinkEvals: 0,
          original: ex,
          shrunk: ex,
          error: err,
          sourceLabel: `pinned example[${i}]`,
        });
      }
    }
  }

  if (opts.regressionSeeds && cfg.trialFilter === undefined) {
    for (const regSeed of opts.regressionSeeds) {
      const tree = generator.generate(new Rng(regSeed >>> 0), 100);
      try {
        await predicate(tree.value);
      } catch (err) {
        const res = await shrinkRoseAsync(tree, err, predicate, cfg.maxShrinks);
        throw new PbtFailureError({
          name,
          seed: regSeed >>> 0,
          trial: 0,
          shrinkSteps: res.steps,
          shrinkEvals: res.evals,
          original: tree.value,
          shrunk: res.shrunk,
          error: res.error,
          sourceLabel: `regressionSeed=${regSeed >>> 0}`,
        });
      }
    }
  }

  const counts = new Map<string, number>();
  const startTrial = cfg.trialFilter ?? 0;
  const endTrial = cfg.trialFilter !== undefined ? cfg.trialFilter + 1 : cfg.runs;
  let executed = 0;

  for (let trial = startTrial; trial < endTrial; trial += 1) {
    const trialSeed = (cfg.seed ^ Math.imul(trial + 1, 0x9e3779b1)) >>> 0;
    const size = Math.min(100, Math.max(1, Math.floor(((trial + 1) * 100) / Math.max(1, cfg.runs))));
    const tree = generator.generate(new Rng(trialSeed), size);
    executed += 1;
    recordClassification(counts, opts.classify, tree.value);
    try {
      await predicate(tree.value);
    } catch (err) {
      const res = await shrinkRoseAsync(tree, err, predicate, cfg.maxShrinks);
      throw new PbtFailureError({
        name,
        seed: cfg.seed,
        trial,
        shrinkSteps: res.steps,
        shrinkEvals: res.evals,
        original: tree.value,
        shrunk: res.shrunk,
        error: res.error,
      });
    }
  }

  if (cfg.trialFilter === undefined) {
    verifyCoverage(name, executed, counts, opts.coverage);
  }

  const coverageSummary: Record<string, number> = {};
  for (const [label, hit] of counts.entries()) {
    coverageSummary[label] = executed > 0 ? Number(((hit * 100) / executed).toFixed(2)) : 0;
  }
  return { runs: executed, seed: cfg.seed, coverage: coverageSummary };
}

// ---------------------------------------------------------------------------
// Stateful Model-Checking (`assertModel` / `assertAsyncModel`) with 2-Phase Shrinking
// ---------------------------------------------------------------------------

export interface ModelCommand<Model, Sut, Payload = unknown> {
  readonly name: string;
  readonly payload: Payload;
  check?(model: Readonly<Model>): boolean;
  run(model: Model, sut: Sut): void;
}

export interface AsyncModelCommand<Model, Sut, Payload = unknown> {
  readonly name: string;
  readonly payload: Payload;
  check?(model: Readonly<Model>): boolean;
  run(model: Model, sut: Sut): Promise<void> | void;
}

export interface ModelCheckOptions<Model, Sut, Cmd extends ModelCommand<Model, Sut>> {
  name?: string;
  runs?: number;
  seed?: number;
  maxShrinks?: number;
  minCommands?: number;
  maxCommands?: number;
  regressionSeeds?: readonly number[];
  setup: () => { model: Model; sut: Sut };
  teardown?: (model: Model, sut: Sut) => void;
  invariant?: (model: Readonly<Model>, sut: Sut, stepIndex: number, cmd: Cmd) => void;
  classify?: (cmds: readonly Cmd[]) => string | readonly string[] | null | undefined;
  coverage?: Readonly<Record<string, number>>;
}

export interface AsyncModelCheckOptions<Model, Sut, Cmd extends AsyncModelCommand<Model, Sut>> {
  name?: string;
  runs?: number;
  seed?: number;
  maxShrinks?: number;
  minCommands?: number;
  maxCommands?: number;
  regressionSeeds?: readonly number[];
  setup: () => Promise<{ model: Model; sut: Sut }> | { model: Model; sut: Sut };
  teardown?: (model: Model, sut: Sut) => Promise<void> | void;
  invariant?: (model: Readonly<Model>, sut: Sut, stepIndex: number, cmd: Cmd) => Promise<void> | void;
  classify?: (cmds: readonly Cmd[]) => string | readonly string[] | null | undefined;
  coverage?: Readonly<Record<string, number>>;
}

function summarizeCommandTrace<M, S>(cmds: readonly (ModelCommand<M, S> | AsyncModelCommand<M, S>)[]): Array<{ step: number; name: string; payload: unknown }> {
  return cmds.map((c, idx) => ({ step: idx, name: c.name, payload: c.payload }));
}

function executeModelSequenceSync<Model, Sut, Cmd extends ModelCommand<Model, Sut>>(
  trees: readonly RoseTree<Cmd>[],
  opts: ModelCheckOptions<Model, Sut, Cmd>,
): { failed: false; executedTrees: RoseTree<Cmd>[] } | { failed: true; error: unknown; executedTrees: RoseTree<Cmd>[] } {
  const { model, sut } = opts.setup();
  const executedTrees: RoseTree<Cmd>[] = [];
  try {
    for (let i = 0; i < trees.length; i += 1) {
      const tree = trees[i]!;
      const cmd = tree.value;
      if (cmd.check && !cmd.check(model)) continue;
      executedTrees.push(tree);
      cmd.run(model, sut);
      opts.invariant?.(model, sut, executedTrees.length - 1, cmd);
    }
    return { failed: false, executedTrees };
  } catch (error) {
    return { failed: true, error, executedTrees };
  } finally {
    opts.teardown?.(model, sut);
  }
}

async function executeModelSequenceAsync<Model, Sut, Cmd extends AsyncModelCommand<Model, Sut>>(
  trees: readonly RoseTree<Cmd>[],
  opts: AsyncModelCheckOptions<Model, Sut, Cmd>,
): Promise<{ failed: false; executedTrees: RoseTree<Cmd>[] } | { failed: true; error: unknown; executedTrees: RoseTree<Cmd>[] }> {
  const { model, sut } = await opts.setup();
  const executedTrees: RoseTree<Cmd>[] = [];
  try {
    for (let i = 0; i < trees.length; i += 1) {
      const tree = trees[i]!;
      const cmd = tree.value;
      if (cmd.check && !cmd.check(model)) continue;
      executedTrees.push(tree);
      await cmd.run(model, sut);
      await opts.invariant?.(model, sut, executedTrees.length - 1, cmd);
    }
    return { failed: false, executedTrees };
  } catch (error) {
    return { failed: true, error, executedTrees };
  } finally {
    await opts.teardown?.(model, sut);
  }
}

/**
 * 2-Phase Model Shrinking (sync):
 * Phase 1 (ddmin): delta-debugging subsequence minimization until 1-minimal command trace.
 * Phase 2 (payload): walks each surviving command's RoseTree children to minimize arguments.
 */
function shrinkModelSequenceSync<Model, Sut, Cmd extends ModelCommand<Model, Sut>>(
  initialTrees: readonly RoseTree<Cmd>[],
  initialError: unknown,
  opts: ModelCheckOptions<Model, Sut, Cmd>,
  maxShrinks: number,
): { trees: RoseTree<Cmd>[]; error: unknown; steps: number; evals: number } {
  let best = [...initialTrees];
  let bestError = initialError;
  let steps = 0;
  let evals = 0;

  const tryCandidate = (cand: RoseTree<Cmd>[]): boolean => {
    if (evals >= maxShrinks || cand.length === 0) return false;
    evals += 1;
    const outcome = executeModelSequenceSync(cand, opts);
    if (outcome.failed) {
      best = outcome.executedTrees.length > 0 ? outcome.executedTrees : cand;
      bestError = outcome.error;
      steps += 1;
      return true;
    }
    return false;
  };

  // Phase 1: ddmin chunk deletion
  let granularity = 2;
  while (best.length >= 2 && evals < maxShrinks) {
    const chunkSize = Math.max(1, Math.ceil(best.length / granularity));
    let reduced = false;

    // Try complements first (removing chunk i)
    for (let start = 0; start < best.length && evals < maxShrinks; start += chunkSize) {
      const end = Math.min(best.length, start + chunkSize);
      const complement = [...best.slice(0, start), ...best.slice(end)];
      if (complement.length > 0 && complement.length < best.length && tryCandidate(complement)) {
        granularity = Math.max(2, granularity - 1);
        reduced = true;
        break;
      }
    }
    if (reduced) continue;

    // Also try individual chunks directly (rapidly isolates a failing half)
    if (granularity >= 2) {
      for (let start = 0; start < best.length && evals < maxShrinks; start += chunkSize) {
        const end = Math.min(best.length, start + chunkSize);
        const subset = best.slice(start, end);
        if (subset.length > 0 && subset.length < best.length && tryCandidate(subset)) {
          granularity = 2;
          reduced = true;
          break;
        }
      }
    }
    if (reduced) continue;

    if (granularity >= best.length) break;
    granularity = Math.min(best.length, granularity * 2);
  }

  // Final single-element sweep to guarantee 1-minimality
  let singleReduced = true;
  while (singleReduced && best.length >= 2 && evals < maxShrinks) {
    singleReduced = false;
    for (let i = 0; i < best.length && evals < maxShrinks; i += 1) {
      const without = [...best.slice(0, i), ...best.slice(i + 1)];
      if (tryCandidate(without)) {
        singleReduced = true;
        break;
      }
    }
  }

  // Phase 2: per-command payload shrinking via each surviving RoseTree
  let payloadReduced = true;
  while (payloadReduced && evals < maxShrinks) {
    payloadReduced = false;
    for (let i = 0; i < best.length && evals < maxShrinks; i += 1) {
      const cur = best[i]!;
      for (const child of cur.children()) {
        if (evals >= maxShrinks) break;
        const cand = best.slice();
        cand[i] = child;
        if (tryCandidate(cand)) {
          payloadReduced = true;
          break;
        }
      }
      if (payloadReduced) break;
    }
  }

  return { trees: best, error: bestError, steps, evals };
}

async function shrinkModelSequenceAsync<Model, Sut, Cmd extends AsyncModelCommand<Model, Sut>>(
  initialTrees: readonly RoseTree<Cmd>[],
  initialError: unknown,
  opts: AsyncModelCheckOptions<Model, Sut, Cmd>,
  maxShrinks: number,
): Promise<{ trees: RoseTree<Cmd>[]; error: unknown; steps: number; evals: number }> {
  let best = [...initialTrees];
  let bestError = initialError;
  let steps = 0;
  let evals = 0;

  const tryCandidate = async (cand: RoseTree<Cmd>[]): Promise<boolean> => {
    if (evals >= maxShrinks || cand.length === 0) return false;
    evals += 1;
    const outcome = await executeModelSequenceAsync(cand, opts);
    if (outcome.failed) {
      best = outcome.executedTrees.length > 0 ? outcome.executedTrees : cand;
      bestError = outcome.error;
      steps += 1;
      return true;
    }
    return false;
  };

  let granularity = 2;
  while (best.length >= 2 && evals < maxShrinks) {
    const chunkSize = Math.max(1, Math.ceil(best.length / granularity));
    let reduced = false;
    for (let start = 0; start < best.length && evals < maxShrinks; start += chunkSize) {
      const end = Math.min(best.length, start + chunkSize);
      const complement = [...best.slice(0, start), ...best.slice(end)];
      if (complement.length > 0 && complement.length < best.length && (await tryCandidate(complement))) {
        granularity = Math.max(2, granularity - 1);
        reduced = true;
        break;
      }
    }
    if (reduced) continue;
    for (let start = 0; start < best.length && evals < maxShrinks; start += chunkSize) {
      const end = Math.min(best.length, start + chunkSize);
      const subset = best.slice(start, end);
      if (subset.length > 0 && subset.length < best.length && (await tryCandidate(subset))) {
        granularity = 2;
        reduced = true;
        break;
      }
    }
    if (reduced) continue;
    if (granularity >= best.length) break;
    granularity = Math.min(best.length, granularity * 2);
  }

  let singleReduced = true;
  while (singleReduced && best.length >= 2 && evals < maxShrinks) {
    singleReduced = false;
    for (let i = 0; i < best.length && evals < maxShrinks; i += 1) {
      const without = [...best.slice(0, i), ...best.slice(i + 1)];
      if (await tryCandidate(without)) {
        singleReduced = true;
        break;
      }
    }
  }

  let payloadReduced = true;
  while (payloadReduced && evals < maxShrinks) {
    payloadReduced = false;
    for (let i = 0; i < best.length && evals < maxShrinks; i += 1) {
      const cur = best[i]!;
      for (const child of cur.children()) {
        if (evals >= maxShrinks) break;
        const cand = best.slice();
        cand[i] = child;
        if (await tryCandidate(cand)) {
          payloadReduced = true;
          break;
        }
      }
      if (payloadReduced) break;
    }
  }

  return { trees: best, error: bestError, steps, evals };
}

export function assertModel<Model, Sut, Cmd extends ModelCommand<Model, Sut>>(
  cmdGen: Gen<Cmd>,
  opts: ModelCheckOptions<Model, Sut, Cmd>,
): { runs: number; seed: number; coverage: Record<string, number> } {
  const name = opts.name ?? "unnamed stateful model";
  const cfg = resolvePbtConfig(opts);
  const minCmds = Math.max(1, opts.minCommands ?? 1);
  const maxCmds = Math.max(minCmds, opts.maxCommands ?? 24);

  const generateSeq = (rng: Rng, size: number): RoseTree<Cmd>[] => {
    const len = rng.int(minCmds, maxCmds);
    const out: RoseTree<Cmd>[] = [];
    for (let i = 0; i < len; i += 1) {
      out.push(cmdGen.generate(rng.fork(i + 1), size));
    }
    return out;
  };

  if (opts.regressionSeeds && cfg.trialFilter === undefined) {
    for (const regSeed of opts.regressionSeeds) {
      const seq = generateSeq(new Rng(regSeed >>> 0), 100);
      const outcome = executeModelSequenceSync(seq, opts);
      if (outcome.failed) {
        const shrunk = shrinkModelSequenceSync(outcome.executedTrees, outcome.error, opts, cfg.maxShrinks);
        throw new PbtFailureError({
          name,
          seed: regSeed >>> 0,
          trial: 0,
          shrinkSteps: shrunk.steps,
          shrinkEvals: shrunk.evals,
          original: summarizeCommandTrace(outcome.executedTrees.map((t) => t.value)),
          shrunk: summarizeCommandTrace(shrunk.trees.map((t) => t.value)),
          error: shrunk.error,
          sourceLabel: `regressionSeed=${regSeed >>> 0}`,
        });
      }
    }
  }

  const counts = new Map<string, number>();
  const startTrial = cfg.trialFilter ?? 0;
  const endTrial = cfg.trialFilter !== undefined ? cfg.trialFilter + 1 : cfg.runs;
  let executed = 0;

  for (let trial = startTrial; trial < endTrial; trial += 1) {
    const trialSeed = (cfg.seed ^ Math.imul(trial + 1, 0x9e3779b1)) >>> 0;
    const size = Math.min(100, Math.max(1, Math.floor(((trial + 1) * 100) / Math.max(1, cfg.runs))));
    const seq = generateSeq(new Rng(trialSeed), size);
    const outcome = executeModelSequenceSync(seq, opts);
    executed += 1;
    recordClassification(
      counts,
      opts.classify,
      outcome.executedTrees.map((t) => t.value),
    );
    if (outcome.failed) {
      const shrunk = shrinkModelSequenceSync(outcome.executedTrees, outcome.error, opts, cfg.maxShrinks);
      throw new PbtFailureError({
        name,
        seed: cfg.seed,
        trial,
        shrinkSteps: shrunk.steps,
        shrinkEvals: shrunk.evals,
        original: summarizeCommandTrace(outcome.executedTrees.map((t) => t.value)),
        shrunk: summarizeCommandTrace(shrunk.trees.map((t) => t.value)),
        error: shrunk.error,
      });
    }
  }

  if (cfg.trialFilter === undefined) {
    verifyCoverage(name, executed, counts, opts.coverage);
  }

  const coverageSummary: Record<string, number> = {};
  for (const [label, hit] of counts.entries()) {
    coverageSummary[label] = executed > 0 ? Number(((hit * 100) / executed).toFixed(2)) : 0;
  }
  return { runs: executed, seed: cfg.seed, coverage: coverageSummary };
}

export async function assertAsyncModel<Model, Sut, Cmd extends AsyncModelCommand<Model, Sut>>(
  cmdGen: Gen<Cmd>,
  opts: AsyncModelCheckOptions<Model, Sut, Cmd>,
): Promise<{ runs: number; seed: number; coverage: Record<string, number> }> {
  const name = opts.name ?? "unnamed async stateful model";
  const cfg = resolvePbtConfig(opts);
  const minCmds = Math.max(1, opts.minCommands ?? 1);
  const maxCmds = Math.max(minCmds, opts.maxCommands ?? 24);

  const generateSeq = (rng: Rng, size: number): RoseTree<Cmd>[] => {
    const len = rng.int(minCmds, maxCmds);
    const out: RoseTree<Cmd>[] = [];
    for (let i = 0; i < len; i += 1) {
      out.push(cmdGen.generate(rng.fork(i + 1), size));
    }
    return out;
  };

  if (opts.regressionSeeds && cfg.trialFilter === undefined) {
    for (const regSeed of opts.regressionSeeds) {
      const seq = generateSeq(new Rng(regSeed >>> 0), 100);
      const outcome = await executeModelSequenceAsync(seq, opts);
      if (outcome.failed) {
        const shrunk = await shrinkModelSequenceAsync(outcome.executedTrees, outcome.error, opts, cfg.maxShrinks);
        throw new PbtFailureError({
          name,
          seed: regSeed >>> 0,
          trial: 0,
          shrinkSteps: shrunk.steps,
          shrinkEvals: shrunk.evals,
          original: summarizeCommandTrace(outcome.executedTrees.map((t) => t.value)),
          shrunk: summarizeCommandTrace(shrunk.trees.map((t) => t.value)),
          error: shrunk.error,
          sourceLabel: `regressionSeed=${regSeed >>> 0}`,
        });
      }
    }
  }

  const counts = new Map<string, number>();
  const startTrial = cfg.trialFilter ?? 0;
  const endTrial = cfg.trialFilter !== undefined ? cfg.trialFilter + 1 : cfg.runs;
  let executed = 0;

  for (let trial = startTrial; trial < endTrial; trial += 1) {
    const trialSeed = (cfg.seed ^ Math.imul(trial + 1, 0x9e3779b1)) >>> 0;
    const size = Math.min(100, Math.max(1, Math.floor(((trial + 1) * 100) / Math.max(1, cfg.runs))));
    const seq = generateSeq(new Rng(trialSeed), size);
    const outcome = await executeModelSequenceAsync(seq, opts);
    executed += 1;
    recordClassification(
      counts,
      opts.classify,
      outcome.executedTrees.map((t) => t.value),
    );
    if (outcome.failed) {
      const shrunk = await shrinkModelSequenceAsync(outcome.executedTrees, outcome.error, opts, cfg.maxShrinks);
      throw new PbtFailureError({
        name,
        seed: cfg.seed,
        trial,
        shrinkSteps: shrunk.steps,
        shrinkEvals: shrunk.evals,
        original: summarizeCommandTrace(outcome.executedTrees.map((t) => t.value)),
        shrunk: summarizeCommandTrace(shrunk.trees.map((t) => t.value)),
        error: shrunk.error,
      });
    }
  }

  if (cfg.trialFilter === undefined) {
    verifyCoverage(name, executed, counts, opts.coverage);
  }

  const coverageSummary: Record<string, number> = {};
  for (const [label, hit] of counts.entries()) {
    coverageSummary[label] = executed > 0 ? Number(((hit * 100) / executed).toFixed(2)) : 0;
  }
  return { runs: executed, seed: cfg.seed, coverage: coverageSummary };
}
