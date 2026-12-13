# Bug Ledger: v0.3.26-beta.3 Craft, HRP Expand Focus Stability, Swarm List UX & Issue #47

## Summary

Permanent real-browser (Headless Chrome CDP) + regression suite covering all Wave A real-device feedback fixes:

1. **HRP Card Expand Focus-Jump (`t4jk` real-device feedback)**:
   - Previously, clicking `展开全文` on a long `PeerMessageRow` while the conversation was pinned to bottom (`stickRef.current = true`) caused `ResizeObserver` / `measureAndReportChatLayoutGap` (`pinned_bottom_drift`) to yank `scrollTop` straight to the bottom, hiding the expanded HRP card.
   - Fix: synchronous `pocket:peer-card-toggle` event releases stick-to-bottom BEFORE DOM expansion, locks `peerExpandAnchorRef` against programmatic scroll re-pinning, keeps the card header anchored cleanly inside the viewport (gently scrolling only enough to reveal clipped body), ignores subsequent streaming growth, and preserves anchor stability on collapse.
2. **Antigravity Swarm Hive List-Native Redesign (`image-12.png` feedback)**:
   - Removed the loud yellow pill banner above the chat (`ChatSwarmHiveBar`) and duplicate rainbow pill wall.
   - Replaced with a calm, architectural expandable Swarm Tree directly inside the Sidebar Agent List (`[data-testid="sidebar-swarm-toggle"]` / `[data-testid="sidebar-swarm-tree"]`) and a single clean grouped Swarm Roster inside the Runtime Inspector (`[data-testid="swarm-hive-map"]`, topology SVG collapsed by default).
3. **Spend Heat-Grid Micro-Squares, Floating Hover Cards & Brand Icons (`image-11.png` feedback)**:
   - Micro jewel squares (`<= 20px`), `少`/`多` legend, comma-formatted USD, real floating frosted-glass hover cards (`[data-testid="spend-hover-card"]`), and real brand/project icons on tiles.
4. **Bottom-Right Precision Telemetry Strip + Unified Orca/T3Code Model+Effort Combo + Dynamic Auto-Resume**:
   - Bottom-right frosted hover cards (`status-right-telemetry`), seamless `.composer-model-combo` pill, and interactive `[data-testid="composer-auto-resume-toggle"]`.
