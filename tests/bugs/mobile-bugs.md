# Mobile (`apps/mobile`) Confirmed Bug Ledger

Every bug listed below was uncovered against **unmodified** `apps/mobile/src/**` and has an executable, deterministic failing reproduction test in [`tests/bugs/mobile-bugs.test.ts`](./mobile-bugs.test.ts).

Run all reproductions from the repository root:

```sh
node --test tests/bugs/mobile-bugs.test.ts
```

## Summary

| Bug ID | Severity | Location | Summary |
| --- | --- | --- | --- |
| `MOB-BUG-01` | High | `apps/mobile/src/lib/ansi.ts:43-52, 80-86` | `color256` throws `TypeError` on `NaN`, returns `undefined` on negative indices, emits >6-digit invalid CSS hex on `n > 255`; truncated `38:2` colon SGR fabricates `#002602` from opcode bytes |
| `MOB-BUG-02` | Medium | `apps/mobile/src/lib/ansi.ts:266` | `ensureReadable` / `runColors` luminance threshold (`0.2` vs WCAG `0.1791`) breaks documented `>= 4.5:1` contrast floor on `#777777`–`#7b7b7b` backgrounds |
| `MOB-BUG-03` | Medium | `apps/mobile/src/lib/ansi.ts:129`, `apps/mobile/src/lib/termscreen.ts:49` | `parseAnsi` and `TermScreen.view()` ignore `r.inverse` when classifying blank lines, silently dropping visible inverse-highlighted bottom rows |
| `MOB-BUG-04` | Medium | `apps/mobile/src/lib/termscreen.ts:74, 150` | `TermScreen.plain()` strips only 2 bytes for 3-byte charset designators (`\x1b(B`) and leaves DCS bodies intact, leaking garbage characters into copied terminal text |
| `MOB-BUG-05` | High | `apps/mobile/src/lib/terminalChat.ts:27, 30-34` | `stripTermAnsi` + `applyCarriageReturns` completely erase lines ending with `\r\r\n` or trailing `\r`, causing prompts and output to vanish |
| `MOB-BUG-06` | Medium | `apps/mobile/src/lib/markdown.ts:68-75` | `fixCjkEmphasis` violates CommonMark §4.5 code fences: single-line ```` ```code``` ```` permanently disables CJK fixes for subsequent lines; nested ```` ```ts ```` closes an open fence early and mutates code lines |
| `MOB-BUG-07` | High | `apps/mobile/src/lib/slashCommands.ts:379, 564` | Plain-object lookup on `BY_HARNESS` and `ICON_BY_NAME` returns `Object.prototype` functions (e.g. `[Function: Object]`) for `"constructor"` / `"toString"` |
| `MOB-BUG-08` | Low | `apps/mobile/src/lib/slashCommands.ts:601` | `matchSlashCommands` uses `item.name.slice(1)` instead of stripping leading `/` or `\`, truncating the first letter of slashless command names |
| `MOB-BUG-09` | Medium | `apps/mobile/src/lib/choices.ts:61-68` | `extractTerminalPrompt` does not stop scanning at non-option lines above a checkbox/radio list, returning a stale prompt from an earlier scrollback turn |
| `MOB-BUG-10` | High | `apps/mobile/src/lib/keyboardMetrics.ts:84-90, 101-121` | Android `screenY > 0` omits the `0.82 * windowHeight` ceiling; `computeKeyboardAvoidingPadding` propagates `NaN` on non-finite frame coordinates |
| `MOB-BUG-11` | Medium | `apps/mobile/src/lib/streamRetry.ts:19` | `planStreamRetry` returns `delayMs: NaN` when `failures` is `NaN`, turning `setTimeout` backoff into a `0ms` tight retry loop |
| `MOB-BUG-12` | Low | `apps/mobile/src/lib/termpad.ts:38` | `padSpecial` drops `shift` when `{ ctrl: true, shift: true }` is passed for arrow keys (`\x1b[1;5A` instead of xterm `\x1b[1;6A`) |
| `MOB-BUG-13` | Low | `apps/mobile/src/lib/format.ts:80-90` | `compactNum(999_600)` formats `"1000k"` instead of `"1M"`; `money(NaN)` formats `"$NaN"` instead of `null` |
| `MOB-BUG-14` | Medium | `apps/mobile/src/lib/voiceOrder.ts:45, 48` | `upsertCallLine(..., maxLines = 0)` runs `.slice(-0)` (equivalent to `.slice(0)`), returning the entire array instead of `[]` |
| `MOB-BUG-15` | Medium | `apps/mobile/src/lib/typing.ts:17-21` | `chunks("abc", NaN)` silently drops input and returns `[""]` (and `max <= 0` enters an infinite loop) |
| `MOB-BUG-16` | High | `apps/mobile/src/lib/extensions.ts:343, 394-395` | `installTheme` skips SHA-256 verification when `entry.sha256` is empty `""` and allows cross-origin absolute URLs in `entry.path` |
| `MOB-BUG-17` | High | `apps/mobile/src/lib/drafts.ts:14-25, 38-68` | Pre-hydration race resurrects explicitly cleared drafts and overwrites `AsyncStorage` with partial `textMap`, wiping unrelated persisted drafts |
| `MOB-BUG-18` | Medium | `apps/mobile/src/lib/voice.ts:77, 139` | `lastAnsweredTurn` initializes to `0` instead of `-1`, preventing turn `0` utterances (`numTurn(0) === 0`) from entering `waiting: true` |

---

## Detailed Records

### `MOB-BUG-01` — Out-of-range / `NaN` crash & malformed colon SGR RGB fabrication in ANSI parser
- **Severity**: High
- **Location**: `apps/mobile/src/lib/ansi.ts:43-52`, `apps/mobile/src/lib/ansi.ts:80-86`
- **Test case**: `MOB-BUG-01: color256 must return valid 6-digit hex for out-of-range/NaN inputs and short 38:2 colon SGR must not fabricate RGB from opcode bytes`
- **Expected**: `color256` clamps or validates inputs into `0..255` and always returns a valid `#RRGGBB` string; malformed short colon SGR `\x1b[38:2m` (fewer than 5 colon tokens) is ignored (`fg: undefined`).
- **Actual**: `color256(300)` returns `"#2b02b02b0"` (9 hex chars); `color256(-1)` returns `undefined`; `color256(NaN)` throws `TypeError: Cannot read properties of undefined (reading 'toString')`; `parseAnsi("\x1b[38:2mhi")` reads `sub[0]=38` and `sub[1]=2` via `sub[sub.length - 2]` / `sub[sub.length - 1]` and fabricates `fg: "#002602"`.
- **Root cause**: `color256` lacks `Number.isFinite` and `[0, 255]` clamping; `applySgr` line 82 indexes from `sub.length - 3` without verifying `sub.length >= 5` or clamping channels to `0..255`.

### `MOB-BUG-02` — `ensureReadable` / `runColors` fails 4.5:1 WCAG AA contrast on mid-gray backgrounds
- **Severity**: Medium
- **Location**: `apps/mobile/src/lib/ansi.ts:266`
- **Test case**: `MOB-BUG-02: ensureReadable and runColors must achieve >= 4.5:1 WCAG AA contrast on mid-gray backgrounds (#777777-#7b7b7b)`
- **Expected**: For any background color where black or white achieves `>= 4.5:1` contrast (every `#RRGGBB` color), `ensureReadable` and `runColors` return a foreground with `contrast(fg, bg) >= 4.5`.
- **Actual**: For `#777777`–`#7b7b7b` (`0.1791 < lum(bg) < 0.2`), `ensureReadable` nudges toward `#ffffff`, yielding contrast `4.23–4.48:1 < 4.5:1` even though `#000000` achieves `4.69–4.96:1`.
- **Root cause**: Line 266 uses `lum(bg) < 0.2` instead of the exact WCAG equal-contrast luminance threshold `Math.sqrt(1.05 * 0.05) - 0.05 ≈ 0.17912878`.

### `MOB-BUG-03` — Visible inverse-highlighted bottom terminal rows are dropped as blank
- **Severity**: Medium
- **Location**: `apps/mobile/src/lib/ansi.ts:129`, `apps/mobile/src/lib/termscreen.ts:49`
- **Test case**: `MOB-BUG-03: parseAnsi and TermScreen.view must preserve trailing rows containing visible inverse-highlighted spaces`
- **Expected**: A trailing row with `\x1b[7m   \x1b[0m` (inverse-highlighted spaces such as a block cursor or status bar) has visible background color and is kept by both `parseAnsi` and `TermScreen.view()`.
- **Actual**: Both functions classify the row as blank (`runs.every((r) => !r.text.trim() && !r.bg)`) and pop it from the output.
- **Root cause**: `ansi.ts:160` checks `!last.bg && !last.inverse`, but `ansi.ts:129` omits `&& !r.inverse`, and `termscreen.ts:49` checks unresolved `l.runs` (where `r.bg` is `undefined`) instead of resolved `runs` (after `runColors` swapped `TERM_FG` into `c.bg`).

### `MOB-BUG-04` — `TermScreen.plain()` leaks charset designator bytes and DCS payloads
- **Severity**: Medium
- **Location**: `apps/mobile/src/lib/termscreen.ts:74, 150`
- **Test case**: `MOB-BUG-04: TermScreen.plain must strip 3-byte charset designators (ESC ( B) and DCS sequences cleanly like parseAnsi`
- **Expected**: `TermScreen.plain()` returns `"hello world"` for `"\x1b(Bhello \x1bP1$r\x1b\\world"`, matching `parseAnsi` rendering.
- **Actual**: Returns `"Bhello 1$rworld"`.
- **Root cause**: `ESCAPES` regex (`\x1b[^[\]]`) matches only 2 bytes (`\x1b(` and `\x1bP`), leaving the 3rd byte of charset sequences (`B`) and the entire DCS/APC/PM payload unstripped.

### `MOB-BUG-05` — PTY `\r\r\n` and trailing `\r` lines silently erased in `parseTerminalChatTranscript`
- **Severity**: High
- **Location**: `apps/mobile/src/lib/terminalChat.ts:27, 30-34`
- **Test case**: `MOB-BUG-05: parseTerminalChatTranscript must not erase prompts/output on PTY lines ending with \r\r\n or trailing \r`
- **Expected**: `"dev@host ~ $ ls\r\r\nfile1.txt\r\r\ndev@host ~ $ "` parses 1 turn (`command: "ls"`, `outputLines: ["file1.txt"]`).
- **Actual**: Parses `0` turns and empty output (`turns: []`, `preambleLines: []`).
- **Root cause**: `stripTermAnsi` replaces only one `\r\n` -> `\n` (leaving `"...\r"` from `\r\r\n`), and `applyCarriageReturns` splits on `\r` and unconditionally returns the last segment `parts[parts.length - 1]` (`""`), wiping any line with a trailing `\r`.

### `MOB-BUG-06` — `fixCjkEmphasis` mis-parses CommonMark §4.5 code fences
- **Severity**: Medium
- **Location**: `apps/mobile/src/lib/markdown.ts:68-75`
- **Test case**: `MOB-BUG-06: fixCjkEmphasis must not let single-line \`\`\`inline\`\`\` open a permanent fence or let \`\`\`ts inside a fence close it early`
- **Expected**: (a) Single-line triple-backtick inline code span ```` ```code``` ```` does not open a fenced block, so following lines still receive CJK emphasis fixes; (b) inside an open fenced block, a line with trailing info string ```` ```ts ```` is not a closing fence and following code lines stay unmodified.
- **Actual**: (a) Sets `fence = "```"` and never closes it, skipping all remaining lines; (b) closes the open fence on ```` ```ts ```` and injects U+200A hair spaces into subsequent code lines.
- **Root cause**: Line 68 matches `/^\s*(`{3,}|~{3,})/` without checking CommonMark §4.5 rules (backtick opening info string cannot contain backticks; closing fence may only be followed by optional whitespace).

### `MOB-BUG-07` — Prototype-chain lookup leaks `Object.prototype` functions in `slashCommands.ts`
- **Severity**: High
- **Location**: `apps/mobile/src/lib/slashCommands.ts:379, 564`
- **Test case**: `MOB-BUG-07: builtinSlashCommands and slashCommandIconKind must not return Object.prototype properties for constructor/toString`
- **Expected**: `builtinSlashCommands("constructor")` returns `GENERIC_COMMANDS` (`SlashCommandItem[]`); `slashCommandIconKind({ name: "/constructor", description: "custom", category: "custom" })` returns `"custom"`.
- **Actual**: Both return `[Function: Object]` (`Object.prototype.constructor`), causing downstream `.map()` / string-icon lookups to fail.
- **Root cause**: `BY_HARNESS` and `ICON_BY_NAME` are plain objects indexed directly without `Object.hasOwn(...)` or `Object.create(null)` / `Map`.

### `MOB-BUG-08` — `matchSlashCommands` truncates first character when `item.name` lacks leading `/`
- **Severity**: Low
- **Location**: `apps/mobile/src/lib/slashCommands.ts:601`
- **Test case**: `MOB-BUG-08: matchSlashCommands must match commands even if item.name lacks a leading slash`
- **Expected**: Matching query `"plan"` against `{ name: "plan", description: "切换规划模式", category: "code" }` returns that command.
- **Actual**: Returns `[]` because `item.name.slice(1)` turns `"plan"` into `"lan"`.
- **Root cause**: Inconsistency with `slashCommandIconKind` (line 563) and `q` normalization (line 596), both of which strip optional prefix via `.replace(/^[/\\]/, "")`.

### `MOB-BUG-09` — `extractTerminalPrompt` returns stale earlier prompt for checkbox/radio lists
- **Severity**: Medium
- **Location**: `apps/mobile/src/lib/choices.ts:61-68`
- **Test case**: `MOB-BUG-09: extractTerminalPrompt must extract the prompt for the active bottom checkbox list, not a stale earlier one`
- **Expected**: Returns `"Active current question?"` located immediately above the bottom `[ ] New option 1` / `[ ] New option 2` block.
- **Actual**: Returns `"Old finished question?"` from an earlier scrollback turn.
- **Root cause**: The backward loop only breaks on `m[1] === "1"` (numbered lists). For unnumbered checkbox/radio options (`m[1] === undefined`), non-matching lines do not terminate the contiguous option-block scan once `firstOptionIdx !== -1`.

### `MOB-BUG-10` — Android `screenY > 0` accepts absurd >82% keyboard height & `computeKeyboardAvoidingPadding` leaks `NaN`
- **Severity**: High
- **Location**: `apps/mobile/src/lib/keyboardMetrics.ts:84-90, 101-121`
- **Test case**: `MOB-BUG-10: sanitizeKeyboardCoordinates (Android screenY>0) must reject >82% height rects and computeKeyboardAvoidingPadding must never return NaN`
- **Expected**: Android rect `{ screenX: 0, screenY: 1, width: 412, height: 873 }` on an `874pt` window returns `{ kind: "invalid" }`; `computeKeyboardAvoidingPadding` with `NaN` frame fields returns `0`.
- **Actual**: Returns `{ kind: "shown", screenY: 1, height: 873 }` (99.9% of screen) and `NaN` respectively.
- **Root cause**: Android `screenY > 0` branch omits `if (visibleHeight > windowHeight * 0.82) return { kind: "invalid" }` (present in iOS line 72 and Android `screenY === 0` line 91); `computeKeyboardAvoidingPadding` only guards `frame.height <= 0` (`NaN <= 0` is `false`) without `Number.isFinite` checks on `frame.y`, `frame.height`, or `minRemainingHeight`.

### `MOB-BUG-11` — `planStreamRetry` returns `delayMs: NaN` on `NaN` failure count
- **Severity**: Medium
- **Location**: `apps/mobile/src/lib/streamRetry.ts:19`
- **Test case**: `MOB-BUG-11: planStreamRetry must return a finite delayMs when failures is NaN`
- **Expected**: Non-finite `failures` falls back to `0` failures (`delayMs: 3000`).
- **Actual**: Returns `{ retry: true, delayMs: NaN }`, which `setTimeout` coerces to `0ms` causing a tight retry storm.
- **Root cause**: `Math.max(0, Number.NaN)` evaluates to `NaN`, propagating through `2 ** NaN` and `Math.min(30_000, NaN)`.

### `MOB-BUG-12` — `padSpecial` drops Shift modifier on Ctrl+Shift+Arrow
- **Severity**: Low
- **Location**: `apps/mobile/src/lib/termpad.ts:38`
- **Test case**: `MOB-BUG-12: padSpecial must emit xterm modifier 6 (ESC [ 1 ; 6 A) for Ctrl+Shift+Arrow`
- **Expected**: `padSpecial("up", { ctrl: true, shift: true })` returns `"\x1b[1;6A"`.
- **Actual**: Returns `"\x1b[1;5A"` (Ctrl-only).
- **Root cause**: Line 38 computes `mods.ctrl ? 5 : 2` instead of `1 + (mods.shift ? 1 : 0) + (mods.ctrl ? 4 : 0)`.

### `MOB-BUG-13` — `compactNum` emits `"1000k"` near 1M and `money(NaN)` emits `"$NaN"`
- **Severity**: Low
- **Location**: `apps/mobile/src/lib/format.ts:80-90`
- **Test case**: `MOB-BUG-13: compactNum(999_600) must format as 1M rather than 1000k, and money(NaN) must not emit $NaN`
- **Expected**: `compactNum(999_600)` returns `"1M"`; `money(Number.NaN)` returns `null`.
- **Actual**: `compactNum(999_600)` returns `"1000k"`; `money(Number.NaN)` returns `"$NaN"`.
- **Root cause**: `compactNum` checks `n >= 1_000_000` before `Math.round(n / 1000)` (so `[999_500, 999_999]` rounds to `1000k`); `money` checks only `usd == null` without `Number.isFinite(usd)`.

### `MOB-BUG-14` — `upsertCallLine` with `maxLines = 0` returns full array instead of `[]`
- **Severity**: Medium
- **Location**: `apps/mobile/src/lib/voiceOrder.ts:45, 48`
- **Test case**: `MOB-BUG-14: upsertCallLine with maxLines=0 must return an empty array instead of slicing from -0 (entire array)`
- **Expected**: `upsertCallLine(lines, newLine, 0)` returns `[]`.
- **Actual**: Returns all items (`length === 2`).
- **Root cause**: In JavaScript `-0 === 0`, so `arr.slice(-maxLines)` calls `arr.slice(0)` and returns the full copy when `maxLines === 0`.

### `MOB-BUG-15` — `chunks` silently loses all text when `max` is `NaN` (and infinite-loops when `max <= 0`)
- **Severity**: Medium
- **Location**: `apps/mobile/src/lib/typing.ts:17-21`
- **Test case**: `MOB-BUG-15: chunks must not silently lose text when max is NaN`
- **Expected**: `chunks("abc", Number.NaN)` either clamps/falls back to a positive default or throws, preserving `"abc"`.
- **Actual**: Executes one iteration (`chars.slice(0, NaN)` = `[]`), advances `i = NaN`, exits the loop, and returns `[""]`, silently dropping `"abc"`. (With `max <= 0`, `i += max` never reaches `chars.length` and hangs until OOM.)
- **Root cause**: No validation that `max` is a positive finite integer before entering the `for` loop.

### `MOB-BUG-16` — `installTheme` skips empty SHA-256 verification and permits cross-origin `entry.path` redirects
- **Severity**: High
- **Location**: `apps/mobile/src/lib/extensions.ts:343, 394-395`
- **Test case**: `MOB-BUG-16: installTheme must reject empty sha256 and cross-origin absolute entry.path URLs`
- **Expected**: `installTheme` requires a valid 64-char hex `entry.sha256` and rejects `entry.path` values that escape or change the configured source origin (`https://untrusted.example.net/...`).
- **Actual**: `new URL("https://untrusted.example.net/payload.json", src.url)` silently resolves to the untrusted origin, and `if (expectedSha256 && ...)` skips SHA-256 verification when `entry.sha256 === ""`, installing the unverified remote payload.
- **Root cause**: Unlike plugin registry entries (validated by `validatePluginRegistryEntry`), theme entries are cast unchecked (`parsed.themes as MobileThemeRegistryEntryV1[]`), `entry.path` is not checked to be relative/same-origin, and `fetchTextWithMirrors` treats empty `expectedSha256` as "skip check".

### `MOB-BUG-17` — Pre-hydration race in `drafts.ts` resurrects cleared drafts and wipes persisted drafts
- **Severity**: High
- **Location**: `apps/mobile/src/lib/drafts.ts:14-25, 38-68`
- **Test case**: `MOB-BUG-17: clearing a draft while hydrateMobileDrafts is pending must not resurrect the old draft or wipe unrelated persisted drafts`
- **Expected**: (a) Explicitly clearing `"agent-1"` before `hydrateMobileDrafts()` resolves keeps `"agent-1"` empty after hydration; (b) editing `"agent-3"` before hydration resolves does not erase `"agent-2"` from `AsyncStorage`.
- **Actual**: (a) Hydration sees `!textMap.has("agent-1")` and resurrects `"stale draft"`; (b) `setMobileDraftText("agent-3", "brand new")` calls `flushTextStorage()` immediately before hydration finishes, overwriting `AsyncStorage` with only `{"agent-3":"brand new"}` and permanently deleting `"agent-2"`.
- **Root cause**: `drafts.ts` does not track keys explicitly mutated/cleared prior to hydration (tombstones), and `flushTextStorage()` overwrites `DRAFT_KEY` even while `hydrated === false`.

### `MOB-BUG-18` — Voice turn `0` fails to enter `"thinking"` (`waiting: true`) state
- **Severity**: Medium
- **Location**: `apps/mobile/src/lib/voice.ts:77, 139`
- **Test case**: `MOB-BUG-18: applyCallEvent input.transcript.done on turn 0 must enter waiting (thinking) state`
- **Expected**: Since `voiceOrder.ts:18` defines `numTurn` for non-negative integers including `0` (`numTurn(0) === 0`), finishing user speech on turn `0` sets `useVoice.getState().waiting === true`.
- **Actual**: `useVoice.getState().waiting` stays `false`.
- **Root cause**: `voice.ts:77` (and `resetCallTurnState()` at line 83) initializes `lastAnsweredTurn = 0` instead of `-1`, so `shouldWaitForAnswer(0, 0, false)` evaluates `0 > 0` (`false`).
