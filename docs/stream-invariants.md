# Stream paths: measurements, invariants and regression coverage

## What got faster

Median milliseconds per operation, same arm64 Mac, same Node v26.7.0, same generated inputs on `c42c262` and on the optimized code. The scripts discard two warm-up rounds and take the median of seven; setup is outside the timed loop. These are local operation costs, not end-to-end latency, emulator results, or guarantees on other machines.

| Operation | Before (ms) | After (ms) | Before / after |
|---|---:|---:|---:|
| Protocol rows: one change at the end of 2,000 lines | 0.090344 | 0.014314 | 6.31× |
| Relay log preview: 500 of 262,144 code points | 1.717096 | 0.001292 | 1,329.02× |
| Desktop shell chat: 32,000 leading blank output rows | 61.802812 | 1.160167 | 53.27× |
| Expo shell chat: same input, JS parser only | 60.491896 | 0.872604 | 69.32× |
| Host cold JSONL step index: 20,000 metadata rows then one step | 161.956500 | 0.826583 | 195.93× |
| Tauri Base64: 1 MiB to ASCII | 0.654385 | 0.508746 | 1.29× |
| Kitty APC: one placement | 0.000112 | 0.000276 | 0.41× |
| Kitty APC: 256 placements in one chunk | 0.041255 | 0.019115 | 2.16× |
| Kitty APC: 4,096 placements in one chunk | 5.324188 | 0.815604 | 6.53× |

The host used to search the remaining file once per metadata row for a key that can only be accepted in the first 512 bytes of that row. Bounding the search preserves the original acceptance window for the key **and** its colon. A new file per sample bypasses the application's offset cache, not the OS filesystem cache. For a nonnegative preview limit, clipping now walks at most the requested prefix rather than allocating an array for the entire message. Terminal chat ignores leading blanks as it reads them instead of shifting the remaining array repeatedly. The Kitty scanner trades a small single-packet cost for avoiding repeated scans of the remaining chunk. Base64 uses one preallocated output, four bytes at a time; it still produces standard padding.

To reproduce, prepare independent checkouts with the repository's normal dependencies (including the Tauri frontend build). Copy `scripts/bench/{stream-paths,kitty}.mjs` and `apps/desktop/src-tauri/examples/bench_frame_base64.rs` to the **same relative locations** on the baseline. Run these serially on both revisions, using the same toolchains:

```sh
node --import ./scripts/verify/workspace-resolve-hook.mjs scripts/bench/stream-paths.mjs
node scripts/bench/kitty.mjs
(cd apps/desktop/src-tauri && cargo --config 'profile.dev.package.herdr-pocket-desktop.opt-level=3' run --example bench_frame_base64)
```

The Rust command optimizes the measured crate; it is not a benchmark of the complete release build. Timings are deliberately not assertions in CI. Deterministic correctness oracles are.

## What must hold, and why

These are proof sketches over the stated domains. Seeded examples test whether the implementation agrees with a claim; they do not establish it for all inputs.

1. **Event ordering.** For valid wire events with string IDs, `compareConvEvents` compares disjoint buckets. A positioned event has the key `(0, integer offset, kind rank, stem, hasSub, sub, raw ID)`. Offset is the nonnegative decimal prefix after leading whitespace; leading zeros are insignificant. A sub-index is recognized only for a trailing `#digits` or `:cDigits` (case-insensitive `c`) with a safe integer value. Without a sub-index the stem is the whole ID. Unpositioned events use `(1, finite timestamp or 0, raw ID)`. The short decimal path uses exactly representable integers; the slow path uses `BigInt` when needed. Stems and IDs compare by UTF-16 units; unknown kinds tie at rank 99. Each component has a total order. The first differing component therefore decides the same sign in either evaluation path, and lexicographic composition is transitive. This is a strict weak ordering on **events**: different payloads may have equal keys. The independent tuple oracle compares 122,500 generated pairs.
2. **Direct frames.** Fix one key, two distinct designated directions, a single sender per direction, and counters in `[0, Number.MAX_SAFE_INTEGER]`. The direction is byte zero; the last eight bytes are unique base-256 expansions of the count. Equality of two nonces forces equality of both direction and count. An unsafe next count now throws rather than being rounded and reused. `openBytes` authenticates against the expected counter; the only increment follows success. By induction the counter equals the number of accepted frames. This assumes the AEAD is correct, ordered transport for progress, and no key reuse across fresh counters. It is not a proof of the primitive, handshakes or rekeying.
3. **Terminal row patches.** For shift `k`, `applyRows` initially has `prev[i+k]` or the empty line at each index of the requested length. `diffRows` sets precisely the coordinates where this differs from `next[i]`; hence every coordinate reconstructs, independently of the shift heuristic. A full frame and an unchanged/null frame are the two trivial cases. If `n = prev.length <= next.length` and at most one corresponding row differs, shift zero retains at least `n−1` rows. Any positive shift retains at most `n−1`; the existing tie rule chooses zero. The fast path can therefore skip the entire candidate index. No claim that sampling finds the globally minimal wire encoding in other cases.
4. **Kitty / VT.** Below the partial-frame cap, a valid introducer, payload and terminator split into chunks must yield the same payload and ordinary text as the unsplit stream (up to adjacent VT segment coalescing). The splitter retains an unfinished introducer or the pending ESC of a terminator. An empty chunk consumes neither. Generated byte partitions also compare the host VT screen, cursor and history with a one-write reference after scroll, alternate-screen and resize operations. These are equivalence tests; they do not prove every VT sequence conforms to a terminal standard. For early Tauri PTY data, let `cap=max(1,limit)`: the accumulator starts empty; each step either appends within `cap`, flushes before appending, or partitions oversized input into nonempty consecutive slices of length at most `cap`. Thus `concat(emitted,accumulator)` equals data seen so far by induction, and close is a separate Boolean OR, not a data frame.
5. **Layout writes and reset.** For one attached host slot, after a successful version-checked write of `S`, `lastSyncedJson=S`; `lastLocalJson=L` is the most recently observed local edit. The ACK sets `dirty=(L != S)`, including when `L` is the pre-write base. With no further edits, conflicts or transport failures, the loop either stops at equality or writes the latest state. A thrown transient error leaves the slot dirty and exits, so the *next* flush retries rather than spinning. A reset removes the slot; a completed read/write from the old generation fails the slot identity check before applying results. None of these implies automatic merging of arbitrary conflicts: an inbound conflict document is authoritative except for the explicit pending-split policy. Reset cannot cancel a write already received by a host.
6. **Split geometry.** For valid sibling weights, let `S=a+b`, `M=WEIGHT_MAX`, and `m=min(S/2,max(WEIGHT_MIN,total*minShare))`. The resize clamps `a'` to `[max(m,S−M),min(M,S−m)]` and computes `b'=S−a'`. Hence both are in `[m,M]` and their sum stays `S` up to floating point rounding. A sub-threshold delta may keep the original pair. Walking the unique branch replaces the pair and its ancestors, not the siblings, leaf IDs or child order. These statements assume valid tree IDs, integer index and finite input weights/shares.
7. **Session rotation, cache and outgoing messages.** On mobile `allowQuery=hasSession && !shellExited`; when false the result cannot expose cached page events or switch to a stale query key. Replaying an unchanged stopped/live snapshot reaches a fixed point in the generated trace. A desktop same-key prefetch captures global, agent and key epochs before fetching and compares them before writing. Clearing the cache, invalidating the agent/key, or writing newer live events changes a compared epoch: the old fetch cannot overwrite the newer state (assuming distinct representable epochs). This is not cross-device cache coherence. In normal user-echo reconciliation a failed send is retained before lookup; previously seen row IDs are excluded, and an unclaimed matching row can be claimed. There is a deliberate exception for an already-claimed echo and a duplicate sent/queued-terminal copy close in time; slash outputs have their own matcher. There is no global one-bubble-per-string guarantee.
8. **RPC routing.** In one relay process while sequence numbers are distinct, the relay allocates a fresh ID and records `(caller connection, caller's ID, target device, target connection)`. Input is accepted only from an active connection; a reply must also match both stored target fields. Its pending record is removed and its timer cleared **before** settlement; a repeat cannot find the record. A timeout likewise removes the record. Single-threaded frame dispatch gives at-most-once settlement of a pending ID, not exactly-once execution by the remote host. Two viewers using the same local IDs and a fake host replying in shuffled order exercise the correspondence over real loopback sockets. Offline and loss recovery remain separate contracts.

## Counterexamples retained as regressions

| Old behavior | Assertion now enforced |
|---|---|
| A transient layout write threw after clearing `dirty`. | Retry the current edit on the next flush. |
| Writing B from A, then reverting to A before the ACK for B, left B on the host. | The latest local intent survives the ACK. |
| A read begun before `reset()` could repaint an emptied shell. | Detached slot results cannot repaint it. |
| A lone UTF-16 surrogate encoded differently without the native encoder. | Generated UTF-16 agrees byte-for-byte with `TextEncoder`. |
| Fallback decode retained a leading UTF-8 byte-order mark. | Strip only the initial BOM, matching default `TextDecoder`. |
| Nonrepresentable JS counter increments could give the same direct nonce. | Out-of-domain counters throw before producing a nonce. |
| Multiple terminal carriage returns erased desktop shell commands/output. | Both clients preserve commands and nonblank output for the generated PTY line endings. |
| One early PTY data frame larger than the IPC cap escaped unsplit. | Every chunk is bounded and concatenation reproduces the input bytes. |

## Historical ledger crosswalk

Each row names an existing `tests/bugs/<name>-bugs.{md,test.ts}` pair. The right column identifies the property actually exercised, not an assertion that every entry or every platform in the ledger has a new model. Platform mounting, native playback, packaging and visual layout still need their original checks. Files named `*-properties.test.ts` live in the owning package or `tests/contracts`; Rust properties run with `cargo test`.

| Ledger name (without `-bugs`) | New coverage or evidence retained |
|---|---|
| ai-browser-stage-cursor-parity | Contain-fit coordinate round trip with zoom and pan. |
| ask-zombie-reset-loop | Only the final question marks the matching Ask call submitted. |
| assistant-card-header-overlap | Generated notice/action cards rendered by React: linked buttons stay out of the terminal-keybar CSS class. Original geometry cases retained; server rendering cannot measure pixels. |
| browser-annotations-ux | Per-page store versus independent queues under add, clear and partial delivery. |
| browser-auto-cookie-sync | Disabled, non-local and manual trigger combinations with counted backend calls. |
| browser-cookie-import | Generated imported session cookies, rejected subsets, exact counts and per-context batch isolation against a fake browser. |
| browser-markup | Positive capped canvas dimensions and coordinate round trips. |
| browser-native-workbench-parity | Find result isolation by guest generation/request; existing native toolbar and overlay checks retained. |
| browser-popup-flicker-loop | Permuted owner/popup order; live focus beats a stale page snapshot. |
| browser-space-instance-parity | Duplicating open views does not inflate the count of unique spaces. |
| browser-space-yellow-thumb | Reject constant-color previews, accept the contrasting fixtures. |
| browser-spaces-hub-layout | Blank thumbnail rejection; actual CSS geometry covered by original ledger, not this pixel-buffer generator. |
| browser-video-web-compat | Capability-dependent route for media URLs, not a real decoder test. |
| desktop-browser-edge-and-pip | Visible tab count + overflow equals total, live active index preserved. |
| desktop | Kitty empty chunk identity, split weight upper/lower bounds and conservation. |
| desktop-slash-perf-edge | Same-key stale prefetch exclusion and outbox echo watermark. |
| file-viewer-full-load | UTF-8 byte-offset slicing, partial reads and reconstruction on both clients. |
| harness-33-uniflo-mcode-parity | Registry aliases canonicalize under case/space variants; original asset and launcher checks retained. |
| hostd-browser-dogfood | Related popup ownership check; the original viewport, thumbnail, and cleanup checks are not new properties. |
| hostd-slash-perf-edge | VT streaming and cold index results against independent reads; existing rotation chaos suite also exercised. |
| mobile | Carriage-return parsing across clients and ANSI contrast. |
| mobile-file-browser-and-links | Unicode links, line ranges and highlighted text fidelity. |
| mobile-slash-perf-edge | Idempotent session transitions; existing slash/outbox chaos suite also exercised. |
| mobile-stopped-session-crash | No stale query resurrection on stopped state, idempotent snapshot replay. |
| mobile-terminal-chat-lifecycle | Generated resize/scroll sequences, retry limits and offline/stopped behavior. |
| mobile-theme-complete-parity | Readability across generated foreground/background choices; static theme parity retained. |
| ms-perf-terminal-switch-browser-media | Rust standby inventory versus independent FIFO/expiry model; media fallback policy. |
| perf-latency | Cold transcript indexing and CAS behavior. The original latency suite, not these microbenchmarks, checks end-to-end budgets. |
| protocol-slash-security-perf | Native/fallback UTF-8 differential and direct frame sequencing. |
| protocol-update | Comparator tuple differential, including huge positions and unsafe suffixes. |
| relay-hostd | WAV duration equals available audio at every prefix of generated recordings. |
| relay-update-hardening | Interleaved viewers reusing caller IDs, shuffled host completions. |
| rust-cef-browser-edge | Running and installed versions versus a numeric tuple upgrade oracle. |
| rust-pty-and-browser-ai-hardening | Bounded early frames, exact byte order and Base64 round trip. |
| subagent-working-status-parity | Offline/blocked precedence over a positive child count. |
| terminal-percent-badge-chat-net | Snapshot vs live tab focus; cache invalidation/refresh ordering. |
| upgrade-coupling | Generated shared-source / desktop-asset paths map to their intended release channels. |

## Round 2: matched measurements and additional invariants

### Hot paths

The two tables use different baselines. Times are median milliseconds per operation on the same arm64 Mac with Node v26.7.0; inputs are fixed, timings are not. Kitty uses two warm-ups and seven measured batches. The original column is the pre-optimization result above; the middle column was remeasured on `0e53528`. Comparing against both matters at this time scale.

| Kitty APC placements per chunk | Original `c42c262` | Round 1 remeasured | Round 2 | Original / R2 | R1 rerun / R2 |
|---|---:|---:|---:|---:|---:|
| 1 | 0.000112 | 0.000133 | 0.000061 | 1.84× | 2.18× |
| 256 | 0.041255 | 0.017156 | 0.010336 | 3.99× | 1.66× |
| 4,096 | 5.324188 | 0.331771 | 0.180917 | 29.43× | 1.83× |

For the new fixtures, four warm-ups precede seven measured batches. `live-paths.mjs` calls the actual store, broadcaster, VT and desktop folder, with an in-memory database and fixed text. The only-publisher case measures the cost *before any network send*, not fan-out throughput; the fold is 2,000 calls followed by their 2,000 results, not an average conversation.

| Operation | Round 1 `0e53528` | Round 2 | R1 / R2 |
|---|---:|---:|---:|
| SQLite lookup of one device by ID | 0.006557 | 0.001424 | 4.60× |
| Broadcast 500-agent snapshot, publisher is the only connection | 0.020314 | 0.000057 | 356.39× |
| VT paint, 2,000 history lines and one updated visible row | 2.354302 | 0.019573 | 120.28× |
| Desktop full fold, 4,000 parallel-tool events | 23.777458 | 0.806979 | 29.46× |
| Tauri JPEG data URI, 256 KiB payload | 0.116439 | 0.115812 | 1.005× |

The Rust change eliminates one full-size temporary string, not the cost of Base64 encoding or JPEG capture. Its wall-time difference is too small to distinguish from noise. None of the tables measures end-to-end application speed, real phones or an arbitrary mix of inputs.

**Reproduction.** Run `node scripts/bench/kitty.mjs` and `node --import ./apps/desktop/test/_loader.mjs scripts/bench/live-paths.mjs` serially on both checkouts (copy the latter script to the same relative path on `0e53528`). For the Rust row use `cargo --config 'profile.dev.package.herdr-pocket-desktop.opt-level=3' run --example bench_preview_uri` in `apps/desktop/src-tauri`. On `0e53528`, copy the same example, import `base64_encode` instead of `prefixed_base64`, and time the original expression `format!("data:image/jpeg;base64,{}", base64_encode(black_box(&bytes)))`. The fixture length, assertions, compiler profile and batch counts stay unchanged.

### What the new models establish

| Counterexample (observed before the fix) | Resolution and permanent regression |
|---|---|
| `tool_call(a), assistant, tool_result(a)`: remove the result. The cached prefix still displays it; a fresh fold does not. | A prefix touched by a suffix call ID is not published as reusable. `fold-stream-oracle.test.ts` checks the rewind and compares each edit in 640 seeded, 32-step histories to a fresh fold across three display modes. |
| Replay the same split placement in the same tab. Normalization gave the extra leaf a fresh ID instead of making the replay a no-op. | Ignore explicit placement IDs already in the **target tree**. `shell-layout-machine.test.ts` checks replay and 64 × 80 transitions against a file-inventory model, including focus/zoom validity, split weight sums and two hosts' documents. |
| Stop a portal subscription, reopen the same display ID, deliver a callback retained by the former capture. The new view displayed the old frame. | A producer must still own the slot before emitting. `subscription-generation-machine.test.ts` checks 600 operations with retained callbacks, congestion and fresh first frames. The terminal paint/data/error paths use the same ownership check. |
| During optimization: checking split IDs in *all* tabs suppressed host B's valid `p2` after host A used `p2`; constructing a blank row with `Array(cols)` threw on a fractional width previously accepted. | Dedicated tests preserve host-local block IDs across independent documents and the original row-length coercion. These were caught before shipping; they are not counted as bugs in the baseline. |

* **Delimiter scans.** At offset `i`, each cursor either holds the first occurrence of its delimiter at or after `i`, holds the end-of-chunk sentinel, or is stale (`< i`) and is refreshed. The minimum start in VT state, or minimum terminator in APC state, is therefore exactly the first legal match. For each of the five delimiter strings the scan ranges advance monotonically within a chunk. The bounded standalone fast path accepts only when the *first* terminator ends the entire chunk; otherwise the normal state machine handles it. `kitty-cursor-oracle.test.ts` interleaves false-state delimiters, both introducers and all three terminators in 400 generated inputs; the earlier partition tests cover split deliveries.
* **VT cache.** For rows mutated by `Screen`, a cached ANSI string is either absent or equals `rowToAnsi` of its current cells. A write, combining mark, character insert/delete or erase invalidates the row before editing. Moving an existing row changes its position, not its cells; new/sliced rows have no cached paint. Thus rendering the requested rows in order returns the same strings; it still allocates the result array. The differential test compares 180 histories of 32 operations with and without intermediate renders. This argument assumes callers do not mutate the screen's cell arrays externally.
* **Fold and layout.** A completed assistant barrier closes the open tools. In a fixed mode with immutable event objects, prefix reuse requires the same prefix references and no suffix call/result that names a prefix call ID. The additional test at cache creation excludes the converse error: mutations that happened **before** this cache was published. The full and incremental folds share formatting code; differential agreement tests reuse, not the correctness of every presentation rule. Pane lookup and replay are tree-scoped: a second insertion with the same explicit ID in that tree is a no-op. Independent Herdr documents need not have globally unique block IDs. The shell model checks membership after open/close, split/unsplit, merge/detach, swap, zoom/focus, resize and reconcile; it is not a proof about all possible remote documents.
* **Stream ownership and pressure.** Each host subscription allocates a fresh metadata object. After stop or replacement the old callback's object cannot equal the live slot, even when the string ID is reused. This prevents delayed sends; it does not promise transport delivery. The portal model allows a new subscription's first frame under pressure and drops later frames above the threshold. A separate 900-step relay model uses production dispatch and SQLite with synchronous fixture transports: two connections reuse one local stream ID, unsubscribe/disconnect, drop/recover sends and rotate device tokens. It checks recipient, translated ID and that rotating one token does not affect the other device. The store caches a prepared statement, never its results. Skipping serialization only when there are no eligible recipients cannot suppress a send; ordinary multi-recipient broadcast still serializes once.

**Code removed.** Both clients now use one offline theme table, retaining their old export names and per-client validation. The theme data is not imported by the root protocol entry point. Shared slash search/ranking/catalog merge and public file, terminal, error and preview helpers replace duplicate implementations; platform-specific presentation, loaders and read limits remain separate. This reduces maintained source, not the number of themes shipped. `App.tsx`'s unmounted `activeContent` block is deliberately retained: an existing protected UI regression checks the JSX itself.

### Cross-check on the earlier JS benchmarks

To avoid assuming that the untouched hot loops got faster again, `stream-paths.mjs` was also run in five fresh processes per revision, alternating which checkout ran first. The values below are medians of those process medians (ms/op). All five pairs of observed ranges overlapped. Three Round 2 medians were higher; the executions do not establish a systematic regression or universal zero regression. All five remain faster than the original `c42c262` measurements at the top of this document.

| Earlier fixture | `0e53528` | Round 2 |
|---|---:|---:|
| One dirty protocol row | 0.014462 | 0.014891 |
| Log preview | 0.001367 | 0.001550 |
| Desktop transcript | 1.248625 | 1.165437 |
| Mobile transcript | 0.902271 | 1.001437 |
| Cold step lookup | 0.843042 | 0.814791 |
