# v0.2.97 Bug Ledger — Zero-Flicker Virtualized Text/Code File Reader & Reading Ergonomics

Paired executable regression & chaos suite:
- `tests/bugs/v0297-file-reader-zero-flicker-virtualization-bugs.test.ts`

## Defects & Enhancements Covered

1. **B-297-01 (Severe white-blanking & disappearing line-number gutter when scrolling text/code files on macOS WKWebView)**:
   - Root cause (verified frame-by-frame from live screen recording): `.code-line-num` in `apps/desktop/src/styles/app.css` applied `position: sticky; left: 0;` on **every single line**, while `FileViewer` in `apps/desktop/src/views/WorkbenchView.tsx` mounted up to 5,000 syntax-highlighted `.code-line` rows simultaneously without vertical virtualization. Scrolling a 56 KB (~1,400-line) `.ts` file spawned ~1,400 independent CoreAnimation sticky compositing layers and ~20,000+ DOM nodes, exhausting WebKit's tile cache so the entire left gutter disappeared and the code viewport flashed pure white mid-scroll.
   - Fix: Removed per-line `position: sticky` from `.code-line-num`; introduced `VirtualizedCodeViewer` (`apps/desktop/src/components/VirtualizedCodeViewer.tsx`, `apps/desktop/src/lib/codeViewerModel.ts`, `apps/desktop/src/styles/code-viewer.css`) mounting only the visible window plus 30-row overscan (~95–110 DOM rows total regardless of file length) with a **single** sticky `.cv-gutter-col` layer in unwrapped mode (0 sticky layers in soft-wrap mode), rAF-coalesced scrolling, `contain: strict` isolation, and exact dynamic line-height probing for `--ts` font scaling.

2. **B-297-02 (Targeted text/code file reading experience upgrades)**:
   - Added in-file Find (`⌘F` / `Ctrl+F`) with match counter (`k / N`), Previous/Next stepping (`Enter` / `⇧Enter`), Case-Sensitive (`Aa`) and safe ReDoS-guarded Regex (`.*`) toggles, inline `<mark>` highlighting layered seamlessly over syntax tokens, and a clickable right-edge match/selection minimap strip.
   - Added Go-to-Line (`⌘G` / `Ctrl+G`, supporting `42`, `:42`, `L42`, and `42-50`), Click & Shift+Click line-range selection with 1-click Copy Code (`复制代码`) and Copy `path:line` Reference (`复制引用`), Soft Word-Wrap toggle (`自动换行`) with chunked `content-visibility: auto`, calm reading status bar (language badge, live visible line range, back-to-top), per-file LRU scroll-position restoration across tab switches, and on-demand visible-window syntax highlighting for huge files (`> 300 KB` / `> 5,000` lines) while guarding against single-line minified blobs (`> 4,000` chars).
