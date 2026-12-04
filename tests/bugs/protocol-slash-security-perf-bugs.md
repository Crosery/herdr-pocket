# Recorded Bugs: `packages/protocol` Slash Matching, Security (`EB-05`, `EB-23`), & Direct Crypto Perf (`P1`)

Executable reproduction suite: [`tests/bugs/protocol-slash-security-perf-bugs.test.ts`](./protocol-slash-security-perf-bugs.test.ts)

Run command:

```sh
node --test tests/bugs/protocol-slash-security-perf-bugs.test.ts
```

## Summary

| Bug ID | Audit Ref | Severity | Location | Summary |
| --- | --- | --- | --- | --- |
| `BUG-PSP-01` | `EB-05` | P0 (Security / DoS) | `packages/protocol/src/index.ts:4680-4681, 4727-4738, 4879` | Exponential $O(2^n)$ ReDoS in `LOCAL_STDOUT_RE` / `LOCAL_STDERR_RE` hangs JS event loop on ~1.3 KB repeated tag payload with trailing mismatch |
| `BUG-PSP-02` | `EB-23` (1) | P2 (Parsing Loss) | `packages/protocol/src/index.ts:4727-4738` | `parseLocalCommandOutputTag` returns `null` when both `<local-command-stdout>` and `<local-command-stderr>` appear together, leaking raw XML |
| `BUG-PSP-03` | `EB-23` (2) | P2 (Crash) | `packages/protocol/src/index.ts:3912-3920` | `secretKeys` in `parseClientConfig` ("Never throws") stack-overflows on deeply nested or cyclic config objects/arrays |
| `BUG-PSP-04` | `EB-23` (3) | P2 (Decoder Corruption) | `packages/protocol/src/index.ts:4573-4596` | Fallback `utf8Decode` (when `TextDecoder` is absent) lacks bounds/range checks, reading OOB `undefined` on truncated multibyte UTF-8 and emitting invalid surrogates for `>= 0xF5` |
| `BUG-PSP-05` | `RC-7` | P1 (Slash Sync) | `packages/protocol/src/index.ts:4677, 4741-4783, 4857` | `matchesOptimisticCommand` fails to reconcile `compact_notice` (`/compact`, `/compress`, `/smol`, `/shake`, `/handoff`), `/reasoning` & `/reasoning-effort`, and `session_reset` notices; `COMMAND_NAME_RE` omits `reasoning`/`reasoning-effort` |
| `BUG-PSP-06` | `Perf #7 / P1` | P1 (Performance) | `packages/protocol/src/index.ts:4190-4227` | `jsChaCha20Poly1305` allocates 2× `Uint32Array(16)` per 64B block (6,144+ TypedArrays per 192KB frame), taking ~200ms for 60×192KB seal+open |

---

## Detailed Records

### BUG-PSP-01 (`EB-05`, P0 — ReDoS DoS)
- **Location**: `packages/protocol/src/index.ts:4680-4681, 4727-4738, 4879`
- **Root Cause**: `LOCAL_STDOUT_RE` and `LOCAL_STDERR_RE` nest lazy `[\s\S]*?` inside `(...)+$`, causing $O(2^n)$ backtracking across tag boundaries when a trailing non-tag character causes the anchor `$` to fail.
- **Fix**: Replace both regexes with a single-pass linear $O(n)$ forward block scanner (`scanLocalCommandOutputBlocks`) and replace inline tag regex loops with $O(n)$ `indexOf` scanning.

### BUG-PSP-02 (`EB-23`, P2 — Mixed stdout+stderr Tag Loss)
- **Location**: `packages/protocol/src/index.ts:4727-4738`
- **Root Cause**: `parseLocalCommandOutputTag` only tests `LOCAL_STDERR_RE` (all-stderr) or `LOCAL_STDOUT_RE` (all-stdout), so mixed `<local-command-stdout>` + `<local-command-stderr>` payloads match neither and return `null`.
- **Fix**: `scanLocalCommandOutputBlocks` parses mixed stdout and stderr blocks in order, joins non-empty bodies with `"\n"`, and sets `isError: true` whenever stderr is present or stdout matches `isCommandErrorOutput`.

### BUG-PSP-03 (`EB-23`, P2 — `parseClientConfig` Stack Overflow)
- **Location**: `packages/protocol/src/index.ts:3912-3920`
- **Root Cause**: `secretKeys()` recurses unboundedly over nested objects/arrays with no depth cap or cycle detection, throwing `RangeError: Maximum call stack size exceeded` on deeply nested or cyclic inputs despite `parseClientConfig`'s `"Never throws"` contract.
- **Fix**: Replace recursion with an iterative explicit stack guarded by a visited `WeakSet`, depth cap, and node visit budget, skipping primitive array elements without allocating `Object.entries`.

### BUG-PSP-04 (`EB-23`, P2 — Fallback `utf8Decode` OOB & Invalid Surrogates)
- **Location**: `packages/protocol/src/index.ts:4573-4596`
- **Root Cause**: The pure-JS fallback decoder indexes `b[i + 1]`, `b[i + 2]`, `b[i + 3]` without checking `b.length`, fails to verify continuation bytes (`0x80..0xBF`), and accepts bytes `>= 0xF5` / overlong / surrogate sequences, producing corrupt codepoints and broken UTF-16 surrogates.
- **Fix**: Implement full WHATWG UTF-8 bounds, continuation, overlong, surrogate, and `<= 0x10FFFF` validation, emitting `U+FFFD` on any truncated or invalid byte sequence.

### BUG-PSP-05 (`RC-7`, P1 — `matchesOptimisticCommand` Gaps)
- **Location**: `packages/protocol/src/index.ts:4677, 4741-4783, 4857`
- **Root Cause**: `matchesOptimisticCommand` ignores `compact_notice` rows, ignores `session_reset` rows, and omits `/reasoning` & `/reasoning-effort` (which `COMMAND_NAME_RE` and `parseModelSwitchText` XML handling also omit).
- **Fix**: Support `compact_notice` (`/compact`, `/compress`, `/smol`, `/shake`, `/handoff`), `session_reset` (`/clear`, `/new`, `/reset`, `/fresh`, `/newtask`), `/reasoning` & `/reasoning-effort`, and export `matchesOptimisticCommandInNotes` for folded `activity_group`/`tools` notes.

### BUG-PSP-06 (`Perf #7 / P1`, P1 — `jsChaCha20Poly1305` Allocation Storm)
- **Location**: `packages/protocol/src/index.ts:4190-4442`
- **Root Cause**: `chacha20Block` allocates 2× `Uint32Array(16)` and unpacks key/nonce on every 64-byte block inside `chacha20Xor` (6,144+ TypedArray allocations per 192KB frame).
- **Fix**: Hoist key/nonce unpacking outside the block loop, inline all 10 ChaCha20 double-rounds over 16 local scalar 32-bit integers with zero per-block allocations, and eliminate per-block closure/TypedArray overhead in `poly1305AeadTag`.
