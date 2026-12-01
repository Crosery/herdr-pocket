# Desktop Bug Ledger (`apps/desktop/src/**`)

Executable failing reproductions for verified existing bugs in unmodified `apps/desktop/src/**`.
All tests in [`tests/bugs/desktop-bugs.test.ts`](./desktop-bugs.test.ts) assert the **expected correct behavior** and currently fail strictly due to the underlying production defect.

## Reproduction Command

Run from repository root:

```sh
node --import ./apps/desktop/test/_loader.mjs --test tests/bugs/desktop-bugs.test.ts
```

## Summary

| Bug ID | Severity | Location (`file:line`) | Test Case | Status |
| --- | --- | --- | --- | --- |
| `BUG-DESK-001` | Critical | `apps/desktop/src/lib/relay.ts:1461,1468-1475` (`rehome` at `992-1005`) | `BUG-DESK-001: relay subscribeStream unsubscribe fails after direct-link rehome() and leaks stream events` | Verified Failing |
| `BUG-DESK-002` | High | `apps/desktop/src/lib/direct.ts:201-207` | `BUG-DESK-002: splitWebRtcRpcPayload enters infinite loop when maxBytes < 3072 on CJK or < 1024 on ASCII` | Verified Failing |
| `BUG-DESK-003` | High | `apps/desktop/src/lib/ansi.tsx:62-108` | `BUG-DESK-003: parseAnsiLine swallows visible text on non-SGR CSI sequences and emits rgb(NaN,NaN,NaN)` | Verified Failing |
| `BUG-DESK-004` | High | `apps/desktop/src/lib/filePreview.ts:1495,1531-1538` | `BUG-DESK-004: parseRtfText fails to skip hex ANSI fallback bytes after \uN and deletes following real text` | Verified Failing |
| `BUG-DESK-005` | High | `apps/desktop/src/lib/filePreview.ts:191,1575` | `BUG-DESK-005: parseXmlNodes & parseRtfText crash with RangeError on code points > 0x10FFFF` | Verified Failing |
| `BUG-DESK-006` | Medium | `apps/desktop/src/lib/filePreview.ts:554` (`formatTableCellValue` at `487`) | `BUG-DESK-006: parseJsonTable leaks Object.prototype properties into omitted cells (breaking string[][] invariant)` | Verified Failing |
| `BUG-DESK-007` | Medium | `apps/desktop/src/lib/terminalSearch.ts:83-98` | `BUG-DESK-007: searchTerminalBuffer shifts columns and drops matches after length-expanding Unicode lowercase chars` | Verified Failing |
| `BUG-DESK-008` | Medium | `apps/desktop/src/lib/kittyProtocol.ts:24,35-60` | `BUG-DESK-008: KittyApcSplitter empty chunk flushes pending ESC introducer and leaks APC payload into VT text` | Verified Failing |
| `BUG-DESK-009` | Medium | `apps/desktop/src/lib/terminalCommandExtract.ts:75,80` | `BUG-DESK-009: extractPromptCommandFromXterm truncates commands containing arrow/lambda glyphs and loses wrap-edge spaces` | Verified Failing |
| `BUG-DESK-010` | Medium | `apps/desktop/src/lib/gitDiff.ts:36-65,101-105` | `BUG-DESK-010: gitDiff misparses multi-file diff headers as code lines and misaligns no-newline replacement pairs` | Verified Failing |
| `BUG-DESK-011` | Medium | `apps/desktop/src/lib/openFileTarget.ts:120-128,138-141` | `BUG-DESK-011: parseFileTarget fails to strip leading slash on Windows file:///C:/... URIs` | Verified Failing |
| `BUG-DESK-012` | Low | `apps/desktop/src/shell/splitTree.ts:379-384` | `BUG-DESK-012: resizeSplitPair allows sibling weights to exceed WEIGHT_MAX (20)` | Verified Failing |
| `BUG-DESK-013` | Low | `apps/desktop/src/lib/relay.ts:204-205` | `BUG-DESK-013: wsUrlFor produces wss:// instead of ws:// for uppercase HTTP:// relay URLs` | Verified Failing |
| `BUG-DESK-014` | Low | `apps/desktop/src/lib/slashCommands.ts:980` | `BUG-DESK-014: slashCommandIconKind returns Object.prototype Function instead of SlashIconKind for lowercase prototype keys` | Verified Failing |

---

## Detailed Findings

### BUG-DESK-001 (Critical): `SocketClient.subscribe()` unsubscribe leaks rehomed streams

- **Location**: `apps/desktop/src/lib/relay.ts:1461,1468-1475` and `apps/desktop/src/lib/relay.ts:992-1005`
- **Test Case**: `BUG-DESK-001: relay subscribeStream unsubscribe fails after direct-link rehome() and leaks stream events`
- **Expected**: After `rehome()` moves a stream from relay to direct link (or vice versa) and assigns a new `sub.id` (e.g. `s4`), calling `unsub()` deletes `sub.id` from `this.subs`, sends `stream_unsubscribe` with `sub.id`, and stops delivering further `stream_event` frames to `onEvent`.
- **Actual**: The unsubscribe closure captures the original `const id` (`s1`) rather than reading `sub.id` (`s4`). It looks up `this.subs.get("s1")` (miss), leaves `sub` stored under `"s4"` indefinitely, sends `stream_unsubscribe` with stale `"s1"`, and continues invoking `onEvent` on subsequent frames.
- **Root Cause**: `rehome()` mutates `s.id = "s" + ++this.seq` and re-keys `this.subs`, while the closure returned by `subscribe()` still references the immutable outer `id` variable.

### BUG-DESK-002 (High): `splitWebRtcRpcPayload()` infinite loop on small `maxBytes`

- **Location**: `apps/desktop/src/lib/direct.ts:201-207`
- **Test Case**: `BUG-DESK-002: splitWebRtcRpcPayload enters infinite loop when maxBytes < 3072 on CJK or < 1024 on ASCII`
- **Expected**: `splitWebRtcRpcPayload("中".repeat(2000), 4096, 1500)` terminates in linear time with every chunk `<= 1500` UTF-8 bytes and concatenation equal to the input.
- **Actual**: The child process hangs in an infinite loop until killed by `SIGTERM` (`ETIMEDOUT`).
- **Root Cause**: The inner shrink loop computes `end = start + Math.max(1024, Math.floor((end - start) * 0.6))`. For 3-byte UTF-8 CJK characters, 1024 chars is 3072 bytes > 1500, so `end` stays pinned at `start + 1024` forever (and for `maxBytes < 1024`, even pure ASCII hangs).

### BUG-DESK-003 (High): `parseAnsiLine()` corrupts text on non-SGR CSI sequences and emits `rgb(NaN,NaN,NaN)`

- **Location**: `apps/desktop/src/lib/ansi.tsx:62-108`
- **Test Case**: `BUG-DESK-003: parseAnsiLine swallows visible text on non-SGR CSI sequences and emits rgb(NaN,NaN,NaN)`
- **Expected**: `parseAnsiLine("\x1b[2Khello my friend")` preserves visible text `"hello my friend"` without enabling `dim`; malformed `38;2;foo;bar;baz` never emits `"rgb(NaN,NaN,NaN)"`.
- **Actual**: Returns `"y friend"` with `dim: true`, having deleted `"hello m"`, and emits `fg: "rgb(NaN,NaN,NaN)"` on non-numeric RGB parameters.
- **Root Cause**: On `ESC[`, `parseAnsiLine` blindly searches forward up to 40 chars with `line.indexOf("m", i + 2)` without checking that intermediate bytes match `[0-9;:]`, and formats `38;2` parameters without validating finite integers `0..255`.

### BUG-DESK-004 (High): `parseRtfText()` fails to skip `\'xx` ANSI fallbacks after `\uN`

- **Location**: `apps/desktop/src/lib/filePreview.ts:1495,1531-1538`
- **Test Case**: `BUG-DESK-004: parseRtfText fails to skip hex ANSI fallback bytes after \uN and deletes following real text`
- **Expected**: `parseRtfText("{\\rtf1\\ansi\\uc2\\u20013\\'d6\\'d0hi}")` decodes to `"中hi"`.
- **Actual**: Decodes to `"中中"` (the two GBK fallback hex bytes `\'d6\'d0` are decoded as a second `"中"`, and `skipChars = 2` remains unconsumed and deletes `"hi"`).
- **Root Cause**: Line 1495 skips fallback characters only when `ch !== "\\"`, so hex-escape fallback tokens (`\'xx`) emitted by Word/WPS bypass `skipChars`, get pushed to `hexBytes`, and leave `skipChars` non-zero for subsequent real text.

### BUG-DESK-005 (High): Uncaught `RangeError` on code points `> 0x10FFFF` in XML/RTF preview

- **Location**: `apps/desktop/src/lib/filePreview.ts:191` and `apps/desktop/src/lib/filePreview.ts:1575`
- **Test Case**: `BUG-DESK-005: parseXmlNodes & parseRtfText crash with RangeError on code points > 0x10FFFF`
- **Expected**: Malformed numeric XML entities (`&#x110000;`) and out-of-range RTF `\u1114112?` degrade safely without throwing.
- **Actual**: Throws uncaught `RangeError: Invalid code point 1114112`.
- **Root Cause**: Both sites guard `String.fromCodePoint(code)` with only `code > 0`, omitting `code <= 0x10ffff`.

### BUG-DESK-006 (Medium): `parseJsonTable()` leaks `Object.prototype` properties into omitted cells

- **Location**: `apps/desktop/src/lib/filePreview.ts:554` (`formatTableCellValue` at `487`)
- **Test Case**: `BUG-DESK-006: parseJsonTable leaks Object.prototype properties into omitted cells (breaking string[][] invariant)`
- **Expected**: When row 1 has key `"toString"` and row 2 omits it, row 2's cell value is `""`.
- **Actual**: Row 2's cell value is `undefined` (violating `string[][]`).
- **Root Cause**: `item[col]` traverses `Object.prototype` without `Object.hasOwn(item, col)`, passing `Object.prototype.toString` to `JSON.stringify()`, which returns `undefined` for functions.

### BUG-DESK-007 (Medium): `searchTerminalBuffer()` column shift & dropped matches after length-expanding lowercase Unicode

- **Location**: `apps/desktop/src/lib/terminalSearch.ts:83-98`
- **Test Case**: `BUG-DESK-007: searchTerminalBuffer shifts columns and drops matches after length-expanding Unicode lowercase chars`
- **Expected**: Searching `"target"` in `"İ target"` returns `[{ row0: 0, col0: 2, length: 6 }]`.
- **Actual**: Returns `[]` (match completely dropped because `coords[endIdx]` is out of bounds).
- **Root Cause**: `coords` is indexed by UTF-16 offsets of original `paraText`, whereas `hitIdx`/`endIdx` come from `paraText.toLowerCase()`, where `"İ"` (U+0130, length 1) expands to `"i\u0307"` (length 2).

### BUG-DESK-008 (Medium): `KittyApcSplitter.push("")` flushes pending ESC introducer and leaks APC payload

- **Location**: `apps/desktop/src/lib/kittyProtocol.ts:24,35-60`
- **Test Case**: `BUG-DESK-008: KittyApcSplitter empty chunk flushes pending ESC introducer and leaks APC payload into VT text`
- **Expected**: Feeding `"hi\x1b"`, `""`, `"_Ga=t;AAAA\x1b\\ok"` yields VT text `"hiok"` and Kitty payload `["a=t;AAAA"]`.
- **Actual**: Yields VT text `"hi\x1b_Ga=t;AAAA\x1b\\ok"` and Kitty payload `[]`.
- **Root Cause**: Line 24 only returns early on `!chunk` when `!this.pendingPrefix && !this.inApc`; an empty chunk while `pendingPrefix === "\x1b"` reaches the `else` branch at line 56 and flushes `"\x1b"` as plain VT text.

### BUG-DESK-009 (Medium): `extractPromptCommandFromXterm()` truncates commands with `→`/`λ` and drops soft-wrap trailing spaces

- **Location**: `apps/desktop/src/lib/terminalCommandExtract.ts:75,80`
- **Test Case**: `BUG-DESK-009: extractPromptCommandFromXterm truncates commands containing arrow/lambda glyphs and loses wrap-edge spaces`
- **Expected**: `user@host:~$ echo "a → b"` extracts `'echo "a → b"'`, and soft-wrapped `"user@host:~$ echo "` + `"hello"` extracts `"echo hello"`.
- **Actual**: Extracts `'b"'` for the arrow command (and `"echohello"` on wrap-edge space).
- **Root Cause**: `XTERM_PROMPT_GLYPH_RE` (`/^.*?(?:→|❯|➜|λ)\s+/u`) runs before `XTERM_STD_PROMPT_RE`, greedily consuming standard prompts and command arguments up to an in-argument glyph; line 75 also passes `trimRight = true` to `translateToString(true)` on non-final wrapped rows.

### BUG-DESK-010 (Medium): `gitDiff` misparses multi-file headers as code lines and breaks no-newline replacement pairing

- **Location**: `apps/desktop/src/lib/gitDiff.ts:36-65,101-105`
- **Test Case**: `BUG-DESK-010: gitDiff misparses multi-file diff headers as code lines and misaligns no-newline replacement pairs`
- **Expected**: Subsequent `diff --git` / `---` / `+++` headers reset hunk state instead of becoming fake `ctx`/`del`/`add` code lines, and `buildSplitDiffRows()` keeps `del`+`add` paired across `\ No newline at end of file`.
- **Actual**: Second file's `diff --git a/b.ts b/b.ts` is emitted as a `ctx` line and `--- a/b.ts` as a `del` line; `buildSplitDiffRows()` breaks the `del`/`add` group on the intervening `meta` line, yielding two misaligned half-empty rows.
- **Root Cause**: `parseUnifiedPatch()` never resets `inHunk = false` when encountering `diff --git `; `buildSplitDiffRows()` terminates its `del`/`add` collection `while` loop on `kind === "meta"`.

### BUG-DESK-011 (Medium): `parseFileTarget()` retains leading slash on Windows `file:///C:/...` URIs

- **Location**: `apps/desktop/src/lib/openFileTarget.ts:120-128,138-141`
- **Test Case**: `BUG-DESK-011: parseFileTarget fails to strip leading slash on Windows file:///C:/... URIs`
- **Expected**: `parseFileTarget("file:///C:/Users/dev/app/src/a.ts:10", "C:\\Users\\dev\\app")` yields `absPath: "C:/Users/dev/app/src/a.ts"` and `path: "src/a.ts"`.
- **Actual**: Yields `absPath: "/C:/Users/dev/app/src/a.ts"` and `path: "/C:/Users/dev/app/src/a.ts"`.
- **Root Cause**: Stripping `"file://"` leaves the RFC 8089 leading slash before the Windows drive letter (`"/C:/..."`), which never matches `normCwd` (`"C:/..."`).

### BUG-DESK-012 (Low): `resizeSplitPair()` omits `WEIGHT_MAX` clamp when sibling weights sum `> 20`

- **Location**: `apps/desktop/src/shell/splitTree.ts:379-384`
- **Test Case**: `BUG-DESK-012: resizeSplitPair allows sibling weights to exceed WEIGHT_MAX (20)`
- **Expected**: Resizing two panes with weights `(15, 15)` keeps both resulting weights within `[WEIGHT_MIN, WEIGHT_MAX]` (`<= 20`).
- **Actual**: Produces child weight `24` (`> WEIGHT_MAX = 20`).
- **Root Cause**: `nextA` is clamped only to `[minW, pairSum - minW]` without clamping against `WEIGHT_MAX`.

### BUG-DESK-013 (Low): `wsUrlFor()` maps uppercase `HTTP://` to `wss://` instead of `ws://`

- **Location**: `apps/desktop/src/lib/relay.ts:204-205`
- **Test Case**: `BUG-DESK-013: wsUrlFor produces wss:// instead of ws:// for uppercase HTTP:// relay URLs`
- **Expected**: `wsUrlFor("HTTP://127.0.0.1:7310", "/v1/ws", "tok")` returns `"ws://127.0.0.1:7310/v1/ws?token=tok"`.
- **Actual**: Returns `"wss://127.0.0.1:7310/v1/ws?token=tok"`.
- **Root Cause**: Line 204 checks `base.startsWith("http://")` case-sensitively while line 205 strips `/^https?:\/\//i` case-insensitively.

### BUG-DESK-014 (Low): `slashCommandIconKind()` returns `Object.prototype` function for prototype keys

- **Location**: `apps/desktop/src/lib/slashCommands.ts:980`
- **Test Case**: `BUG-DESK-014: slashCommandIconKind returns Object.prototype Function instead of SlashIconKind for lowercase prototype keys`
- **Expected**: `slashCommandIconKind({ name: "/constructor", description: "custom", category: "custom", source: "user" })` returns `"custom"`.
- **Actual**: Returns `Object.prototype.constructor` (`typeof === "function"`).
- **Root Cause**: `ICON_BY_NAME[bare]` indexes a plain object without `Object.hasOwn(ICON_BY_NAME, bare)`.
