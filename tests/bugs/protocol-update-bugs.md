# Recorded Bugs: `packages/protocol` & `packages/update`

Executable reproduction suite: [`tests/bugs/protocol-update-bugs.test.ts`](./protocol-update-bugs.test.ts)

Run command (every recorded bug is expected to fail against unmodified `src/` until fixed):

```sh
node --test tests/bugs/protocol-update-bugs.test.ts
```

## Summary

| Bug ID | Severity | Location | Summary |
| --- | --- | --- | --- |
| `BUG-PU-01` | Critical (Security) | `packages/update/src/untar.ts:130-156` | Tar-Slip arbitrary file write outside `dest` via symlink-chain + hardlink |
| `BUG-PU-02` | High (DoS) | `packages/update/src/untar.ts:38-39,69-72` | `readTar` infinite loop on negative octal size (`-1000` => `-512`) |
| `BUG-PU-03` | High (Integrity) | `packages/update/src/untar.ts:38-39,69-72` | `readTar` silently accepts non-octal `NaN` size (dropping remaining entries) and truncated archive bodies |
| `BUG-PU-04` | Medium | `packages/update/src/untar.ts:177-186` | `tarVersion` fails on archives with leading `./` paths while `extractTar` accepts them |
| `BUG-PU-05` | Medium | `packages/update/src/sources.ts:27-29,63-66`, `packages/update/src/clientconfig.ts:71-75` | `currentRegion(env)` and `sourcePlan(env)` ignore `env.HERDR_POCKET_HOME` when reading `config.json` |
| `BUG-PU-06` | High | `packages/protocol/src/index.ts:4555-4584` | `compareConvEvents` violates strict weak ordering (transitivity cycles `A < B < C < A`) |
| `BUG-PU-07` | High | `packages/protocol/src/askQuestion.ts:152-192` | `parseAskQuestionInput("null")` / `summarizeAskQuestionInput("null")` crash with uncaught `TypeError` |
| `BUG-PU-08` | Medium | `packages/protocol/src/askQuestion.ts:40,78` | `WRITE_IN_RE` trailing ASCII `\b` breaks all 4 Chinese write-in keywords |
| `BUG-PU-09` | High | `packages/protocol/src/index.ts:2688-2698` | `applyRows` throws `RangeError` on fractional `change.length` (and loops until OOM on `Infinity`) |
| `BUG-PU-10` | High | `packages/protocol/src/extensions.ts:104,126` | `compareSemver` / `isNewerSemver` compare prereleases lexicographically (`rc.10 < rc.2`) and lack end anchor |
| `BUG-PU-11` | Medium | `packages/protocol/src/index.ts:3354-3372` | Protocol `compareVersions` does not strip `+build` metadata before splitting `-` prereleases |
| `BUG-PU-12` | Medium | `packages/protocol/src/index.ts:4597,4759` | `parseModelSwitchText` checks start/end-anchored `LOCAL_STDERR_RE` inline, never catching `<local-command-stderr>` |
| `BUG-PU-13` | Medium | `packages/protocol/src/index.ts:4596-4597,4632-4645` | `parseLocalCommandOutputTag` drops all earlier blocks when multiple `<local-command-stdout>`/`stderr` tags appear |
| `BUG-PU-14` | High | `packages/protocol/src/modelsMeta.ts:158-160,212,255,638`, `packages/protocol/src/index.ts:3747,3891,4667-4668,4856` | Unguarded plain-object lookups crash or leak `Object.prototype` functions on `"constructor"` / `"toString"` |
| `BUG-PU-15` | Medium | `packages/protocol/src/index.ts:3469-3478,3502-3508` | `pickFastest` crashes on `NaN` latency / negative slack; `cachedWinner` never expires `at: NaN` |
| `BUG-PU-16` | Medium | `packages/protocol/src/index.ts:3020-3027,3076-3093` | `parsePairLink` accepts `javascript:` server and fails on `#fragment`; `parsePairInput` turns prose into fake hostname |
| `BUG-PU-17` | Low | `packages/protocol/src/index.ts:4027-4036` | `selectWebRtcStunUrls` omits `Asia/Beijing`, `Asia/Chungking`, `Asia/Kashgar` from CN STUN pool |
| `BUG-PU-18` | Low | `packages/protocol/src/index.ts:583,592` | `unwrapPastedContent` fast-path `.includes("<pasted_content")` is case-sensitive despite `/gi` regex |

---

## Detailed Records

### BUG-PU-01 (Critical — Security)
- **Location**: `packages/update/src/untar.ts:130-156`
- **Test**: `BUG-PU-01: extractTar must block symlink-chain + hardlink Tar-Slip writes outside dest`
- **Expected**: `extractTar` throws an error and creates zero files outside `dest`.
- **Actual**: `extractTar` succeeds without throwing and creates `<parent>/escaped.txt` outside `dest` containing `"escaped-content"`.
- **Root Cause**: Line 144 validates symlinks lexically via `resolve(dirname(path), e.link)` against `root` without checking whether earlier symlinks in the archive redirect parent directories of `l.path`. Creating `a/up -> ..` (resolving to `root`) followed by `a/up/out -> ..` (lexically `root/a`, actually `root/out -> ..` pointing to `dirname(root)`) and a hardlink `a/up/out/escaped.txt -> payload.txt` lets `copyFileSync(l.target, l.path)` traverse the symlink chain and write outside `dest`.

### BUG-PU-02 (High — DoS)
- **Location**: `packages/update/src/untar.ts:38-39,69-72`
- **Test**: `BUG-PU-02: readTar must reject negative octal size instead of hanging in an infinite loop`
- **Expected**: `readTar` rejects invalid negative octal sizes by throwing an error.
- **Actual**: `octal()` parses `"-1000\0"` via `Number.parseInt("-1000", 8)` as `-512`. Line 72 computes `off += 512 + Math.ceil(-512 / 512) * 512` (`off += 0`), causing an infinite loop until timeout/OOM.
- **Root Cause**: `octal()` does not validate that the field contains only non-negative octal digits (`^[0-7]+$`), and `readTar` does not check `size >= 0`.

### BUG-PU-03 (High — Integrity)
- **Location**: `packages/update/src/untar.ts:38-39,69-72`
- **Test**: `BUG-PU-03: readTar must reject non-octal entry sizes and truncated archive bodies instead of silently corrupting data`
- **Expected**: `readTar` throws on non-octal header sizes (`NaN`) and on truncated archives where `off + 512 + size > tar.length`.
- **Actual**: Non-octal `"zzzz\0"` yields `size = NaN`; `tar.subarray(off + 512, NaN)` silently produces an empty 0-byte file and `off += NaN` terminates the loop early, silently dropping all remaining entries. A header declaring `size = 64` with only 5 remaining bytes silently returns a 5-byte truncated file.
- **Root Cause**: Missing `Number.isSafeInteger(size) && size >= 0` and `off + 512 + size <= tar.length` bounds checks in `readTar`.

### BUG-PU-04 (Medium)
- **Location**: `packages/update/src/untar.ts:177-186`
- **Test**: `BUG-PU-04: tarVersion must handle leading './' archive paths consistently with extractTar`
- **Expected**: `tarVersion` returns `"1.2.3"` for an archive containing `./pkg-1.2.3/package.json`.
- **Actual**: Throws `<file> has no package.json with a version`.
- **Root Cause**: Line 179 splits `e.name.split("/").filter(Boolean)` without filtering `"."` segments (producing `[".", "pkg-1.2.3", "package.json"]` with length `3 !== 2`), inconsistent with `inside()` at line 113 which filters `(p) => p && p !== "."`.

### BUG-PU-05 (Medium)
- **Location**: `packages/update/src/sources.ts:27-29,63-66`, `packages/update/src/clientconfig.ts:71-75`
- **Test**: `BUG-PU-05: currentRegion(env) and sourcePlan(env) must honor env.HERDR_POCKET_HOME when loading config.json`
- **Expected**: Passing `{ HERDR_POCKET_HOME: dirB }` reads `config.json` from `dirB` and returns `region: "cn"` with `dirB`'s custom mirror first.
- **Actual**: Both `currentRegion(env)` and `sourcePlan(env)` return `region: "global"` from `process.env.HERDR_POCKET_HOME` (`dirA`).
- **Root Cause**: `currentClientConfig()` hardcodes `clientConfigPath()` (defaulting to global `process.env`) and accepts no `env` parameter, so `currentRegion(env)` and `sourcePlan(env)` ignore `env.HERDR_POCKET_HOME`.

### BUG-PU-06 (High)
- **Location**: `packages/protocol/src/index.ts:4555-4584`
- **Test**: `BUG-PU-06: compareConvEvents must satisfy strict weak ordering (no transitivity cycles)`
- **Expected**: `compareConvEvents` defines a strict weak order (`a < b && b < c => a < c`).
- **Actual**: Produces strict cycles `a < b < c < a` in two cases: (1) mixed events with and without `pos` (`pos: "100", ts: 300` < `pos: "200", ts: 100` < `no pos, ts: 200` < `pos: "100", ts: 300`), and (2) equal `pos` across different ID stems (`s1#0 tool_result` < `s1#1 user_message` < `s2#0 assistant_message` < `s1#0 tool_result`).
- **Root Cause**: Pairwise-only rules (comparing `pos` only when both have `pos`, and comparing `sub` before `kind` only when both share the same stem) are non-transitive across 3 elements, making `Array.prototype.sort` input-order-dependent.

### BUG-PU-07 (High)
- **Location**: `packages/protocol/src/askQuestion.ts:152-192`
- **Test**: `BUG-PU-07: parseAskQuestionInput('null') and summarizeAskQuestionInput('null') must not crash with TypeError`
- **Expected**: Returns `{ questions: [] }` / `"等待确认选项"` without throwing.
- **Actual**: Throws `TypeError: Cannot read properties of null (reading 'questions')`.
- **Root Cause**: When `input` is `"null"`, `tryJsonParse("null")` returns `null` (`!== undefined`), setting `value = null`. Line 190 checks `typeof value === "object"` without checking `value !== null`, then dereferences `o.questions` at line 192.

### BUG-PU-08 (Medium)
- **Location**: `packages/protocol/src/askQuestion.ts:40,78`
- **Test**: `BUG-PU-08: normalizeChoiceLabel must recognize Chinese write-in labels (自定义/其他/自由输入/手动输入)`
- **Expected**: `normalizeChoiceLabel(label).isWriteIn === true` for `"其他"`, `"自定义"`, `"自由输入"`, and `"手动输入"`.
- **Actual**: Returns `false` for all four labels.
- **Root Cause**: `WRITE_IN_RE` ends with an ASCII word boundary `\b` applied to the entire alternation, including CJK branches. Because CJK characters are `\W` in JavaScript RegExp, `\b` never matches at end-of-string or before whitespace/punctuation after CJK characters.

### BUG-PU-09 (High)
- **Location**: `packages/protocol/src/index.ts:2688-2698`
- **Test**: `BUG-PU-09: applyRows must guard non-integer change.length instead of throwing RangeError`
- **Expected**: Malformed wire `RowsChange` with non-integer `length` (e.g. `2.5`) is safely ignored or floored without throwing.
- **Actual**: Throws `RangeError: Invalid array length` at line 2693 (`out.length = length`). Passing `Infinity` causes an unbounded `while` loop until OOM.
- **Root Cause**: Line 2691 checks `typeof change.length === "number" && change.length >= 0` instead of `Number.isInteger(change.length) && change.length >= 0`.

### BUG-PU-10 (High)
- **Location**: `packages/protocol/src/extensions.ts:104,126`
- **Test**: `BUG-PU-10: extensions compareSemver / isNewerSemver must compare numeric prereleases and reject trailing garbage`
- **Expected**: `compareSemver("1.0.0-rc.10", "1.0.0-rc.2") > 0`, `isNewerSemver("1.0.0-rc.10", "1.0.0-rc.2") === true`, and `isNewerSemver("1.2.3garbage", "1.2.0") === false`.
- **Actual**: `compareSemver("1.0.0-rc.10", "1.0.0-rc.2")` returns `-1`, `isNewerSemver` returns `false`, and `"1.2.3garbage"` is accepted as `"1.2.3"` (`isNewerSemver === true`).
- **Root Cause**: Line 126 calls `preA.localeCompare(preB)` without `{ numeric: true }` (or proper SemVer identifier splitting), and `SEMVER_PARTS_RE` at line 104 omits an end-of-string anchor (`$`).

### BUG-PU-11 (Medium)
- **Location**: `packages/protocol/src/index.ts:3354-3372`
- **Test**: `BUG-PU-11: protocol compareVersions must ignore SemVer +build metadata (including dashes inside build metadata)`
- **Expected**: `compareVersions("1.0.0+build-1", "1.0.0") === 0` and `compareVersions("1.0.0-rc.1+build.1", "1.0.0-rc.1+build.2") === 0`.
- **Actual**: Both return `-1`.
- **Root Cause**: Unlike `packages/update/src/index.ts:109` (which strips `.split("+")[0]`), protocol `compareVersions` does not strip `+build` metadata before `s.indexOf("-")`, causing `-1` inside `+build-1` to be misparsed as a prerelease tag and causing differing `+build` suffixes on prereleases to compare unequal.

### BUG-PU-12 (Medium)
- **Location**: `packages/protocol/src/index.ts:4597,4759`
- **Test**: `BUG-PU-12: parseModelSwitchText must reject failed <command-name>/model blocks carrying <local-command-stderr>`
- **Expected**: Returns `null` when `<local-command-stderr>` is present alongside `<command-name>/model</command-name>`.
- **Actual**: Returns `{ model: "bad-model" }` as a successful model switch.
- **Root Cause**: Line 4759 tests `LOCAL_STDERR_RE.exec(clean)` inside the `if (cmdMatch)` branch, but `LOCAL_STDERR_RE` is anchored with `^\s*...$`. Because `clean` starts with `<command-name>`, `LOCAL_STDERR_RE` can never match there (an unanchored `INLINE_LOCAL_STDERR_RE` is needed, mirroring `INLINE_LOCAL_STDOUT_RE`).

### BUG-PU-13 (Medium)
- **Location**: `packages/protocol/src/index.ts:4596-4597,4632-4645`
- **Test**: `BUG-PU-13: parseLocalCommandOutputTag must preserve all <local-command-stdout> blocks instead of dropping earlier ones`
- **Expected**: Both `"first line"` and `"second line"` are included in `parsed.body`.
- **Actual**: `parsed.body` is `"second line"`; `"first line"` is silently lost.
- **Root Cause**: `LOCAL_STDOUT_RE` and `LOCAL_STDERR_RE` wrap capture group `1` inside a repeated `(...)+` quantifier; in JavaScript RegExp, each repetition overwrites capture group `1`, leaving only the final block.

### BUG-PU-14 (High)
- **Location**: `packages/protocol/src/modelsMeta.ts:158-160,212,255,638`, `packages/protocol/src/index.ts:3747,3891,4667-4668,4856`
- **Test**: `BUG-PU-14: plain-object lookups must not crash or leak Object.prototype functions on 'constructor' / 'toString'`
- **Expected**: Unknown keys such as `"constructor"` or `"toString"` are treated as absent (never throwing `TypeError` or returning `Object.prototype` functions).
- **Actual**:
  - `inferModelThinkingLevels("constructor")` throws `TypeError: defaults is not iterable`.
  - `matchesOptimisticCommand("/effort constructor", ...)` throws `TypeError: cn.toLowerCase is not a function`.
  - `resolveThinkingLevelsForModel({ harness: "omp", modelRoles: {} }, "@constructor")` throws `TypeError: (modelId ?? "").trim is not a function`.
  - `parseTerminalModelAndThinking("codex", "gpt-5.3-codex (constructor)\n")` leaks `[Function: Object]` into `currentThinking`.
  - `normalizeHotkey("constructor")` returns `[Function: Object]`.
  - `formatModelSwitchSummary({ thinking: "constructor" })` outputs `"已切换思考等级为 function Object() { [native code] }"`.
  - `getConfigValue(defaultClientConfig(), "general.toString")` returns `[Function: toString]`.
- **Root Cause**: Plain object literals (`HARNESS_DEFAULT_THINKING_LEVELS`, `TERMINAL_EFFORT_ALIASES`, `HOTKEY_SOLO_ALIASES`, `SWITCH_EFFORT_LABELS`, `modelRoles`, and `ClientConfig` sections) are indexed directly without `Object.hasOwn()` / `Map` / `Object.create(null)`.

### BUG-PU-15 (Medium)
- **Location**: `packages/protocol/src/index.ts:3469-3478,3502-3508`
- **Test**: `BUG-PU-15: pickFastest must ignore NaN ms / negative slack without crashing, and cachedWinner must reject at=NaN`
- **Expected**: `pickFastest` filters non-finite latencies and clamps negative slack (matching `pickLowestLatency`), returning `"b"` / `"a"`; `cachedWinner` returns `undefined` when `at` is `NaN`.
- **Actual**: `pickFastest` throws `TypeError: Cannot read properties of undefined (reading 'source')` when any `ok` probe has `ms: NaN` or `slackMs < 0`; `cachedWinner` returns `"https://ghfast.top/"` indefinitely when `at: NaN`.
- **Root Cause**: `pickFastest` omits `Number.isFinite(p.ms)` and `Math.max(0, slackMs)`, so `Math.min` produces `NaN` (or `best + slackMs < best`), leaving the filtered array empty before `[0]!.source`. `cachedWinner` tests `now - c.at < 0 || now - c.at >= ttlMs`, both of which evaluate to `false` for `NaN`.

### BUG-PU-16 (Medium)
- **Location**: `packages/protocol/src/index.ts:3020-3027,3076-3093`
- **Test**: `BUG-PU-16: parsePairLink must reject non-http(s) server schemes and accept #fragments; parsePairInput must not concatenate multi-word prose into a hostname`
- **Expected**: `parsePairLink` rejects `javascript:` servers and strips `#fragment` on `herdrpocket://` links; `parsePairInput("hello world MEOW-4821")` returns `null`.
- **Actual**: `parsePairLink` returns `{ server: "javascript:alert(1)", code: "MEOW-4821" }` for `javascript:` and `null` when `#share` is appended; `parsePairInput("hello world MEOW-4821")` returns `{ server: "helloworld", code: "MEOW-4821" }`.
- **Root Cause**: `parseAppLink` passes the raw tail after `?` (including `#fragment`) to `URLSearchParams` and never validates that `server` is an `http(s)://` URL; `parsePairInput` joins all leading whitespace-separated tokens with `""` (`parts.slice(0, -1).join("")`), turning arbitrary words into a fake single-label hostname.

### BUG-PU-17 (Low)
- **Location**: `packages/protocol/src/index.ts:4027-4036`
- **Test**: `BUG-PU-17: selectWebRtcStunUrls must classify all CHINA_TIME_ZONES (including Asia/Beijing) into CN STUN pool`
- **Expected**: Returns `WEBRTC_STUN_URLS_CN` for `Asia/Beijing`, `Asia/Chungking`, and `Asia/Kashgar` (all members of `CHINA_TIME_ZONES`).
- **Actual**: Returns `WEBRTC_STUN_URLS_GLOBAL`.
- **Root Cause**: `selectWebRtcStunUrls` manually lists only 5 timezone strings instead of referencing `CHINA_TIME_ZONES` (`index.ts:3271-3280`).

### BUG-PU-18 (Low)
- **Location**: `packages/protocol/src/index.ts:583,592`
- **Test**: `BUG-PU-18: unwrapPastedContent must unwrap uppercase <PASTED_CONTENT> consistently with its /gi regex`
- **Expected**: Returns `{ text: "hello", pasted: ["hello"] }`.
- **Actual**: Returns `{ text: '<PASTED_CONTENT id="1">hello</PASTED_CONTENT>', pasted: [] }`.
- **Root Cause**: Line 592 uses a case-sensitive fast-path check `if (!message.includes("<pasted_content"))` before executing the case-insensitive `/gi` `PASTED_CONTENT_BLOCK` regex at line 583.
