# v0.3.14 Regression Ledger: Runtime UI Craft, Zero Horizontal Scrollbar & T3Code-Parity Peer Instant Steer/Interrupt

## Root Causes & Fixes

1. **`B-314-UI-01` — Ugly horizontal scrollbar in expanded runtime drawer (`image-1796797242227.png`)**
   - **Cause**: `.rt-pin-drawer` and `.sub-pop-body` lacked `overflow-x: hidden`, and `.rt-pin-proc-row` / `.rt-proc-row` `<button>` flex columns lacked `max-width: 100%; overflow: hidden;`, letting long process command paths expand horizontally and spawn a thick bottom horizontal scrollbar.
   - **Fix**: Locked `overflow-x: hidden`, `max-width: 100%`, `min-width: 0`, single-line ellipsis truncation, and sleek `4px` vertical-only scrollbars across `.rt-pin-drawer`, `.rt-pin-list`, `.rt-pin-proc-row`, `.rt-proc-row`, `.rt-proc-top`, `.rt-proc-cmd`, and `.sub-pop-body`.

2. **`B-314-UI-02` — Awkward underline under `N/M` & static monochrome top-rail icons (`image-1796796964246.png`)**
   - **Cause**: The top 4-cell segmented rail rendered an awkward horizontal hairline underline beneath `2/5` (`.inst-dyn-progress`), and kept all 4 category icons monochrome and static so users could not distinguish running vs idle subagents, processes, tasks, or ports at a glance.
   - **Fix**: Replaced the bottom underline with a crisp animated SVG radial progress ring (`RadialTodoRing`) directly to the left of `N/M`, and gave every category distinct semantic running vs idle colors plus GPU-composited micro-animations (`rt-ic-live-port`, `rt-ic-live-proc`, `rt-radial-orbit`, `rt-ic-live-sub`) with zero motion when idle/completed.

3. **`B-314-UI-03` — Heavy horizontal progress bars & harsh strikethrough in expanded task drawer (`image-1796797019084.png`)**
   - **Cause**: `ChatRuntimePinBar` rendered horizontal progress bars at the bottom of the collapsed strip and beneath the drawer header, paired with noisy raw tool names (`update_steps`), boxed tabs, and struck-through completed rows.
   - **Fix**: Benchmarked against T3Code (`ThreadDetailsTasks`), Codex, and DeepSeek: removed all visible horizontal progress bars in favor of the left-side `RadialTodoRing`, removed harsh `line-through` on completed tasks (using calm muted ink + crisp mint checkmarks), switched to proportional body typography and quiet borderless inline tabs, and tucked raw source names into tooltips.

4. **`B-314-UI-04` — Frozen static spinners & lifeless active rows inside expanded task list (`image-1796798838022.png`)**
   - **Cause**: `.rt-todo-ic.spin` and `.inst-btn.port.is-connecting .spin` were listed inside `@media (prefers-reduced-motion: reduce)` (`animation: none`) but had ZERO base `animation:` rule in `runtime-dock.css`, leaving `<Loader2 className="rt-todo-ic is-active spin" />` completely frozen inside the expanded task drawer and top inspector popover.
   - **Fix**: Added GPU-composited `animation: rtPinSpin 900ms linear infinite` to `.rt-todo-ic.is-active`, `.rt-todo-ic.spin`, and `.inst-btn.port.is-connecting .spin`, plus a pulsing left accent indicator (`::before`) and subtle luminous GPU sweep (`rtTodoRowSheen`, `::after`) on active task rows (`.rt-pin-todo-row.is-active` & `.rt-todo-row.is-active`), plus `rt-proc-live-dot` inside both bottom and top process lists.

5. **`B-314-PEER-01..03` — Slow `alt+m` subprocess, unverified queue drain, premature interrupt failure & local `hrp agents send` refusal (`image-1796797074011.png`)**
   - **Cause**:
     - `HcAdapter.keys()` always spawned a cold `hc keys` subprocess (~1–2s on macOS) instead of sending `\x1bm` over the open `HcScreens` PTY channel (~1–5ms).
     - `agent.peerMessage` fired `alt+m` once after a blind settle without verifying via `extractTerminalQueuedMessages` that Antigravity's terminal queue actually drained.
     - `agent.peerMessage({ interrupt: true })` checked `status === "working"` only once immediately after `hc.interrupt`, failing whenever a running tool took >1 frame to unwind.
     - `drainSendQueue` (`terminal.send` with `delivery: "steer"`) never fired `alt+m` on Antigravity.
     - `hrp agents send` refused local targets (`use hc send directly`), pushing agents onto raw `hc send` (zero steering/interrupt), and `SKILL.md` omitted `hrp agents tell`.
   - **Fix**: Added fast PTY-direct `encodeFastPtyKeys` in `HcAdapter.keys()`, screen-verified active steering (`steerHcTerminalActive`), bounded verified interrupt-and-await (`interruptHcTerminalAndAwaitIdle`), `delivery: "steer"` Antigravity injection in `drainSendQueue`, full T3Code-parity `--mode auto|steer|restart|queue` (`--interrupt`/`--restart`/`--steer`/`--queue`) across both `hrp agents tell` and local/remote `hrp agents send` via `Host.callLocal`, deterministic Desktop `awaitInterruptSettle`, and updated `SKILL.md` (<= 40 lines).
