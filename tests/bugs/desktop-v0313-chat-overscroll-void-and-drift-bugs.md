# Desktop v0.3.13 Regression Ledger: Chat Overscroll Void, Plain-Shell ChatUI Gating, and Sidebar Device Pill

## Scope

1. **Online P0 `chat.layout.gap` (`overscroll_bottom_void` & `pinned_bottom_drift`)**
   - Live v0.3.12 telemetry showed `scrollTop` exceeding `scrollHeight - clientHeight` after WebKit/WKWebView rubber-band overscroll or height shrink (`scrollTop=18225` with `scrollHeight=17978`, `clientHeight=1210`), leaving a persistent blank bottom void (`1473px–1885px`).
   - Fixed by enforcing `overscroll-behavior-y: contain` on `.chat-scroll.agent-chat`, clamping scroll tops with `computeClampedBottomScrollTop`, self-healing both `overscroll_bottom_void` and `pinned_bottom_drift`, and wrapping settle timers in `requestAnimationFrame`.
2. **ChatUI Strictly Gated to Agent Harness Mode**
   - Plain shells (`isShell`, `exitedToShell`, or shell harnesses such as `zsh`/`bash`/`fish`/`pwsh`/`cmd`) must never display ChatUI toggles or enter ChatUI mode on Desktop, HarmonyOS NEXT, or Mobile.
3. **Sidebar Device Pill Aesthetic Restore**
   - Restored tinted local/remote device pills visually ahead of the space pill without `·` concatenation while preserving protected DOM-order invariants.
