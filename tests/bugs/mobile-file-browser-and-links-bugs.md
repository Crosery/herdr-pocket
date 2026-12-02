# Mobile File Browser, Clickable `file://` Links & Syntax-Highlighted Viewer Bug Ledger

Executable failing-first TDD specification for Bug Report E (`B-MFB-01`..`B-MFB-06`): clickable `file://` links in mobile Chat, zero-dependency syntax highlighting, virtualized PC-parity mobile workspace file browser (`文件` tab), full-screen code/Markdown/image viewer (`MobileFileViewerModal`), relay direct-drop replay safety, and mock-mode parity.

## Symptom Summary

1. **Raw unclickable `file://` links in Mobile Chat (`apps/mobile/src/components/md.tsx`, `apps/mobile/src/components/chat.tsx`)**:
   - Assistant messages containing Markdown links such as `[kit-pub.css](file:///tmp/demo-project/src/kit-pub.css)` or hard line-wrapped links render as plain unclickable text on mobile because:
     - `MarkdownIt({ typographer: true })` uses its default `validateLink`, which rejects `file://` URLs.
     - `md.tsx` hardcodes `onLinkPress` to `undefined` in `new Renderer(...)` and does not accept an `onLinkPress` prop.
     - `md.tsx` does not rejoin hard-wrapped `file://` Markdown links or auto-link bare `file://` URIs before parsing.
     - `chat.tsx` (`ChatView`, `SessionChatView`, `AssistantBlock`) accepts no `onOpenFile` callback and passes no `onLinkPress` handler to `<Md>`.
2. **Missing fast PC-parity mobile file browser & syntax-highlighted file viewer**:
   - `apps/mobile/src/app/agent/[key].tsx` only exposes `对话`, `终端`, optional `实例(...)`, and `信息` tabs — there is no `文件` tab to browse an agent's workspace on mobile.
   - Mobile lacks `apps/mobile/src/lib/fileLinks.ts`, `apps/mobile/src/lib/codeHighlight.ts`, and `apps/mobile/src/components/MobileFileViewer.tsx`, so users cannot tap file links in chat or inspect workspace source files, Markdown previews, or images on their phone.
3. **Missing replay safety & mock handlers (`apps/mobile/src/lib/relay.ts`, `apps/mobile/src/lib/mock.ts`)**:
   - `SAFE_AGAIN` in `apps/mobile/src/lib/relay.ts` includes `"files.readChunk"`, `"folders.list"`, and `"portal.dirList"`, but omits `"files.list"` and `"files.read"`, causing mobile file browsing to fail rather than replay across transient P2P drops.
   - `mockLink().call` in `apps/mobile/src/lib/mock.ts` does not handle `"files.list"` or `"files.read"` and falls through to `throw new Error("unsupported")`.
4. **Zero-new-dependency constraint**:
   - The complete solution MUST require **zero new npm dependencies** in `apps/mobile/package.json`, reusing existing `@shopify/flash-list`, `react-native-markdown-display`, `@expo/vector-icons`, `expo-clipboard`, `apps/mobile/src/lib/fileFullLoad.ts` (`loadFileFull`, `isAbortError`), and existing `files.list` / `files.read` / `files.readChunk` RPCs.

## Reproduction Commands

Run standalone from repository root (zero `node_modules` required):

```sh
node --test tests/bugs/mobile-file-browser-and-links-bugs.test.ts
pnpm --dir apps/mobile exec node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --test test/mobile-file-browser.test.ts
```

Run repository guardrails:

```sh
node scripts/verify/test-guard.mjs --base origin/main
node scripts/verify/hygiene.mjs
```

---

## Summary Ledger (`B-MFB-01`..`B-MFB-06`)

| Bug ID | Area | Severity | Target Files | Covered By | Mutation Target | Status |
| --- | --- | --- | --- | --- | --- | --- |
| `B-MFB-01` | Zero-dep `file://` link validator, target parser, and Markdown preprocessor | Critical | `apps/mobile/src/lib/fileLinks.ts` (new) | `mobile-file-browser-and-links-bugs.test.ts`, `mobile-file-browser.test.ts` | `M-MFB-01` | Verified Failing |
| `B-MFB-02` | Clickable `file://` links in Mobile Chat Markdown renderer & ChatView link dispatch | Critical | `apps/mobile/src/components/md.tsx`, `apps/mobile/src/components/chat.tsx` | `mobile-file-browser-and-links-bugs.test.ts`, `mobile-file-browser.test.ts` | `M-MFB-02` | Verified Failing |
| `B-MFB-03` | Zero-dep fast line syntax highlighter (`ts`/`tsx`/`js`/`css`/`html`/`json`/`rs`/`py`/`sh`/`md`/`diff`) | High | `apps/mobile/src/lib/codeHighlight.ts` (new) | `mobile-file-browser-and-links-bugs.test.ts`, `mobile-file-browser.test.ts` | `M-MFB-03` | Verified Failing |
| `B-MFB-04` | Virtualized PC-parity mobile file browser & full-screen file viewer (`MobileFileBrowser`, `MobileFileViewerModal`) | Critical | `apps/mobile/src/components/MobileFileViewer.tsx` (new), `apps/mobile/package.json` (unchanged) | `mobile-file-browser-and-links-bugs.test.ts`, `mobile-file-browser.test.ts` | `M-MFB-04` | Verified Failing |
| `B-MFB-05` | Agent Detail `文件` tab integration & Chat-to-Viewer file link wiring | Critical | `apps/mobile/src/app/agent/[key].tsx` | `mobile-file-browser-and-links-bugs.test.ts`, `mobile-file-browser.test.ts` | `M-MFB-05` | Verified Failing |
| `B-MFB-06` | Relay direct-drop replay safety (`SAFE_AGAIN`) & `mock://` file RPC parity | High | `apps/mobile/src/lib/relay.ts`, `apps/mobile/src/lib/mock.ts` | `mobile-file-browser-and-links-bugs.test.ts`, `mobile-file-browser.test.ts` | `M-MFB-06` | Verified Failing |

---

## Verified Root-Cause Diagnosis

1. **`apps/mobile/src/components/md.tsx:17-46, 70-74`**:
   - Line 29 creates `const PARSER = MarkdownIt({ typographer: true });` without overriding `PARSER.validateLink`. MarkdownIt's built-in `validateLink` rejects `file:` schemes, causing `[kit-pub.css](file:///tmp/demo/kit-pub.css)` to fall back to literal raw bracket/parenthesis text.
   - Line 20 types `onLinkPress: undefined` and line 43 passes `undefined` to `new Renderer(...)`.
   - Line 70 defines `Md({ children, style })` with no `onLinkPress` prop and line 73 runs only `normalizeTruncatedMarkers(children)` without rejoining line-wrapped `file://` links or linkifying bare `file://` URIs.
2. **`apps/mobile/src/components/chat.tsx:594-621, 1157-1190`**:
   - `ChatView` and `SessionChatView` accept no `onOpenFile` callback.
   - `AssistantBlock` renders `<Md style={styles}>{md}</Md>` with no `onLinkPress` handler, and `chat.tsx` does not import `Linking` from `"react-native"` or parse clickable file targets.
3. **`apps/mobile/src/app/agent/[key].tsx:27, 127-135, 190-229`**:
   - `type Tab = "chat" | "terminal" | "subs" | "info"` has no `"files"` tab.
   - `MainDetail` renders no workspace file browser and no full-screen file viewer modal, and does not pass `onOpenFile` into `<ChatView>`.
4. **`apps/mobile/src/lib/relay.ts:158-164` & `apps/mobile/src/lib/mock.ts:931-943, 1036-1037`**:
   - `SAFE_AGAIN` omits `"files.list"` and `"files.read"`.
   - `mockLink().call` handles `"files.readChunk"` and `"portal.dirList"` but throws `Error("unsupported")` for `"files.list"` and `"files.read"`.
5. **Existing full-load helper name verified in repo**:
   - `apps/mobile/src/lib/fileFullLoad.ts` already exists and exports `loadFileFull`, `isAbortError`, `FILE_FULL_LOAD_CHUNK_BYTES`, and `FILE_FULL_LOAD_MAX_BYTES` (used by `MobilePortalModal.tsx`). `MobileFileViewer.tsx` MUST reuse `loadFileFull` directly without duplicating chunk-assembly logic or adding dependencies.

---

## Pinned TypeScript Contracts

### 1. `apps/mobile/src/lib/fileLinks.ts` (NEW — zero external runtime dependencies)

```ts
export interface ParsedFileTarget {
  path: string;
  lineStart?: number;
  lineEnd?: number;
  displayName: string;
  dirPath: string;
  isAbsolute: boolean;
}

export function isSafeMarkdownLink(url: string): boolean;
export function parseClickableFileTarget(href: string): ParsedFileTarget | null;
export function preprocessMarkdownFileLinks(raw: string): string;
```

- **`isSafeMarkdownLink(url)`**:
  - Trims leading/trailing whitespace and strips ASCII control characters before checking scheme.
  - Returns `false` for empty strings and dangerous schemes (case-insensitive): `javascript:`, `vbscript:`, `data:`.
  - Returns `true` for `file://...`, `https://...`, `http://...`, `mailto:...`, `#fragment`, and relative file paths (`src/app.ts`, `./docs/readme.md`, `../foo/bar.tsx`).
- **`parseClickableFileTarget(href)`**:
  - Returns `null` for empty/whitespace strings, `#heading` anchors, and non-file schemes (`https:`, `http:`, `mailto:`, `javascript:`, `vbscript:`, `data:`, `tel:`).
  - Handles `file://` and `file://localhost/` URIs: strips scheme, percent-decodes safely (falling back to raw path on malformed `%`), and splits optional line suffixes (`#L12`, `#L12-L34`, `#L12-34`, `:42`, `:42:8`).
  - Exact target outputs:
    - `file:///tmp/demo/kit-pub.css` -> `{ path: "/tmp/demo/kit-pub.css", displayName: "kit-pub.css", dirPath: "/tmp/demo", isAbsolute: true }`
    - `file:///tmp/demo/kit-pub.js#L12-L34` -> `{ path: "/tmp/demo/kit-pub.js", lineStart: 12, lineEnd: 34, displayName: "kit-pub.js", dirPath: "/tmp/demo", isAbsolute: true }`
    - `file:///tmp/demo/My%20File.ts:42` -> `{ path: "/tmp/demo/My File.ts", lineStart: 42, displayName: "My File.ts", dirPath: "/tmp/demo", isAbsolute: true }`
    - `src/components/App.tsx#L8` -> `{ path: "src/components/App.tsx", lineStart: 8, displayName: "App.tsx", dirPath: "src/components", isAbsolute: false }`
  - Omit `lineStart` / `lineEnd` when absent (or leave `undefined`).
- **`preprocessMarkdownFileLinks(raw)`**:
  - Outside fenced code blocks (```` ``` ```` and `~~~`):
    - Rejoins hard line-wrapped Markdown `file://` links (`[kit-pub.css](file:///tmp/demo/\nkit-pub.css)` -> `[kit-pub.css](file:///tmp/demo/kit-pub.css)`), including multi-line wraps and leading whitespace on continuation lines.
    - Wraps bare `file:///tmp/demo/app.css` (and optional `#L...` / `:line` suffixes) outside inline code spans (`` `...` ``) and existing `[label](url)` links into `[app.css](file:///tmp/demo/app.css)`.
  - Leaves fenced code blocks and inline code spans completely verbatim.
  - Idempotent: `preprocessMarkdownFileLinks(preprocessMarkdownFileLinks(raw)) === preprocessMarkdownFileLinks(raw)`.

### 2. `apps/mobile/src/components/md.tsx` & `apps/mobile/src/components/chat.tsx`

- **`md.tsx`**:
  - Imports `isSafeMarkdownLink` and `preprocessMarkdownFileLinks` from `../lib/fileLinks`.
  - Configures `PARSER.validateLink = isSafeMarkdownLink`.
  - Runs `preprocessMarkdownFileLinks` alongside `normalizeTruncatedMarkers` before calling `parser(...)`.
  - Accepts `onLinkPress?: (url: string) => boolean | void` on `Md` and passes it into `AstRenderer` (`new Renderer(...)`, never hardcoding `onLinkPress` to `undefined`).
- **`chat.tsx`**:
  - Imports `Linking` from `"react-native"` and `parseClickableFileTarget` + `type ParsedFileTarget` from `../lib/fileLinks`.
  - `ChatView` and `SessionChatView` accept `onOpenFile?: (target: ParsedFileTarget) => void`.
  - Wires `onLinkPress` into `<Md>` inside `AssistantBlock`: parses clicked URL via `parseClickableFileTarget(url)`; invokes `onOpenFile(target)` when a file target matches (returning `false` so RN Markdown does not also call `Linking.openURL`), and falls back to `Linking.openURL(url)` for `http(s)` / external links.

### 3. `apps/mobile/src/lib/codeHighlight.ts` (NEW — zero external runtime dependencies)

```ts
export type SyntaxTokenKind =
  | "plain"
  | "keyword"
  | "string"
  | "comment"
  | "number"
  | "boolean"
  | "type"
  | "property"
  | "tag"
  | "attr"
  | "operator"
  | "punctuation"
  | "diffAdd"
  | "diffDel"
  | "diffHunk"
  | "heading";

export interface CodeSpan {
  kind: SyntaxTokenKind;
  text: string;
}

export function detectCodeLanguage(pathOrLang?: string): string;
export function tokenizeCodeLine(line: string, lang: string): CodeSpan[];
```

- **Lossless invariant**: For every input line across `ts`, `tsx`, `js`, `css`, `html`, `json`, `rs`, `py`, `sh`, `md`, `diff` (including empty strings, tabs, Unicode/CJK, and unclosed delimiters), `tokenizeCodeLine(line, lang).map((s) => s.text).join("") === line`.
- **Language highlighting coverage**:
  - JS/TS (`ts`, `tsx`, `js`): keywords (`export`, `const`, `async`, `return`), strings (`"hello"`), comments (`// note`, `/* ... */`), numbers (`42`).
  - CSS (`css`): selectors (`.card`), properties (`color`), values (`#18181B`), comments (`/* comment */`).
  - JSON (`json`): keys (`"name":` as property/key, distinct from value strings), string values, numbers, booleans/null (`true`, `false`, `null`).
  - Diff (`diff`): `+...` -> `"diffAdd"`, `-...` -> `"diffDel"`, `@@ ... @@` -> `"diffHunk"`.
  - HTML/XML (`html`): tags (`<div`, `</div>`), attributes (`class`), attribute string values (`"box"`).
  - Rust (`rs`): keywords (`fn`, `pub`, `struct`, `impl`), strings, comments, numbers.
  - Python (`py`): keywords (`def`, `class`, `import`), `# comment`, strings, numbers.
- **Performance budget**: Tokenizing 2,000 realistic mixed lines MUST complete in `< 250ms` in Node.

### 4. `apps/mobile/src/components/MobileFileViewer.tsx` (NEW — zero new npm dependencies)

- Exports BOTH `MobileFileBrowser` and `MobileFileViewerModal`.
- **`MobileFileBrowser`**:
  - Fetches workspace directory listings via `call(agent.deviceId, "files.list", ...)`.
  - Provides interactive breadcrumb path navigation, folder-first sorting (`dir` entries before `file` entries), search filter input (`TextInput`), and pull-to-refresh (`RefreshControl` or `refreshing` + `onRefresh`).
  - Invokes `onOpenFile` when tapping a file entry.
- **`MobileFileViewerModal`**:
  - Full-screen modal viewer assembling complete text files via `loadFileFull` from `../lib/fileFullLoad` (reusing `files.read` chunk assembly with `AbortController` cancellation).
  - Renders source lines with `@shopify/flash-list` (`FlashList`) and themed syntax highlighting via `tokenizeCodeLine` + `detectCodeLanguage` from `../lib/codeHighlight`.
  - Supports `#L` line-range highlight and jump (`lineStart` / `lineEnd` + `scrollToIndex` or `initialScrollIndex`).
  - Includes in-file search, soft-wrap toggle, Markdown preview/source toggle via `<Md>`, image preview via `<Image>`, copy path & copy content via `expo-clipboard`, and jump-to-parent-folder callback (`onOpenFolder`).
- **Visual & dependency guardrails**:
  - Uses `usePalette()` from `../theme/theme`.
  - Zero hardcoded legacy Sakura Pink hex colors (`#FF7EA8`, `#EE5F8E`, `#FFE3EC`, `#FFB3C8`, `#FFEAF2`, `#F7C8DC`, `#B8336A`, `#FF9DBD`).
  - Zero emojis anywhere in the new files.
  - Zero new npm dependencies in `apps/mobile/package.json`.

### 5. `apps/mobile/src/app/agent/[key].tsx`

- Extends `Tab` with `"files"` and adds a `文件` segmented button in `MainDetail`.
- Renders `<MobileFileBrowser>` when the `文件` tab is active.
- Renders `<MobileFileViewerModal>` driven by state triggered from BOTH `<ChatView onOpenFile={...} />` (tapping any `file://` link in chat) AND `<MobileFileBrowser onOpenFile={...} />`.
- Preserves `key={agent.key}` on `<MainDetail>`, `<ChatView>`, and `<TerminalView>`.

### 6. `apps/mobile/src/lib/relay.ts` & `apps/mobile/src/lib/mock.ts`

- `apps/mobile/src/lib/relay.ts`: `SAFE_AGAIN` MUST include `"files.list"` and `"files.read"`.
- `apps/mobile/src/lib/mock.ts`: `mockLink().call` MUST handle `"files.list"` (returning `{ root, path, entries, truncated }`) and `"files.read"` (returning `{ path, size, mtime, binary, truncated, offset, bytes, text, language }`).

---

## Protected-Test Compatibility Notes

1. `apps/mobile/test/terminal-chat-lifecycle.test.ts` checks `key={agent.key}` on `MainDetail`, `ChatView`, and `TerminalView` in `apps/mobile/src/app/agent/[key].tsx` and `onState` crash clearing in `apps/mobile/src/components/chat.tsx` — keep all of these intact.
2. `apps/mobile/test/safety-markdown-format.test.ts` checks `fixCjkEmphasis` and `hasList` in `apps/mobile/src/lib/markdown.ts` — keep `markdown.ts` behavior unchanged.
3. `tests/bugs/file-viewer-full-load-bugs.test.ts` checks `apps/mobile/src/lib/fileFullLoad.ts` (`loadFileFull`, `isAbortError`) — reuse it directly without breaking its exports.

---

## Gate 5 Mutation Targets (`M-MFB-01`..`M-MFB-06`)

| Mutation ID | Target File | Mutant Change | Must Be Killed By |
| --- | --- | --- | --- |
| `M-MFB-01` | `apps/mobile/src/lib/fileLinks.ts` | Allow `javascript:` in `isSafeMarkdownLink`, drop percent-decoding or `#L` range parsing, or rewrite inside fenced code blocks | `B-MFB-01`, `mobile-file-browser.test.ts` |
| `M-MFB-02` | `apps/mobile/src/components/md.tsx`, `apps/mobile/src/components/chat.tsx` | Revert `PARSER.validateLink` or hardcode `onLinkPress` to `undefined` or remove `parseClickableFileTarget` dispatch | `B-MFB-02`, `mobile-file-browser.test.ts` |
| `M-MFB-03` | `apps/mobile/src/lib/codeHighlight.ts` | Drop characters during tokenization (violating lossless join), omit `diffAdd`/`diffDel`/`diffHunk`, or misclassify JSON keys as plain strings | `B-MFB-03`, `mobile-file-browser.test.ts` |
| `M-MFB-04` | `apps/mobile/src/components/MobileFileViewer.tsx` | Replace `FlashList` with unvirtualized list, drop `loadFileFull`, hardcode legacy Sakura Pink hexes, or add an external npm dependency | `B-MFB-04`, `mobile-file-browser.test.ts` |
| `M-MFB-05` | `apps/mobile/src/app/agent/[key].tsx` | Remove `文件` tab or disconnect `ChatView` `onOpenFile` from `MobileFileViewerModal` | `B-MFB-05`, `mobile-file-browser.test.ts` |
| `M-MFB-06` | `apps/mobile/src/lib/relay.ts`, `apps/mobile/src/lib/mock.ts` | Remove `"files.list"` or `"files.read"` from `SAFE_AGAIN` or from `mockLink().call` | `B-MFB-06`, `mobile-file-browser.test.ts` |
