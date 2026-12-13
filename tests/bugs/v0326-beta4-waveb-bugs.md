# Bug Ledger: v0.3.26-beta.4 Wave B — Converged Spring Tool Dock, Calendar Task Board, Pure Assistant Mode & Dual Driver

## Summary

Permanent Real Headless Chrome E2E suite verifying all Wave B architectural & UX improvements:

1. **Converged Top-Right Tool Dock (`image-13.png` & `image-14.png` feedback)**:
   - Default compact single-button trigger (`[data-testid="topbar-toolbox-trigger"]`, `< 130px` width vs old `> 230px`) frees substantial tab-bar horizontal room.
   - Smooth spring-reveal floating Tool Deck (`[data-testid="topbar-toolbox-menu"]`) exposes Calendar Task Board, Files, Git, Browser Spaces, Xiaoyang Assistant, Pure Assistant Mode jump, and optional flat-bar toggle.
2. **Calendar Channel Task Board Tab (`TaskBoardView`)**:
   - First-class Tab (`{ kind: "tasks" }`) with Backlog + 7 Calendar Day columns, toggleable to Status Lanes, inline quick-add, HTML5 drag-and-drop rescheduling, HRP Agent assignment/dispatch, and GitHub/RSS upstream subscriptions with 1-click import.
3. **Top-Left Mode Switcher (`助理` ⇄ `工作`) & Pure Assistant Mode (`PureAssistantStage`)**:
   - Distraction-free full-stage Xiaoyang workspace with collapsible live Fleet & Today Tasks right rail, 1-click jump to any Agent in Work Mode, and `← 返回助理` return breadcrumb pill.
4. **Xiaoyang Overhaul**:
   - ChatUI-parity collapsible Execution Chain (`[data-testid="assistant-exec-chain"]`), humanized Chinese prose, Orca-style Model ⇄ Agent Dual Driver (`[data-testid="assistant-driver-switcher"]`), and `/task` quick board capture.
5. **Expanded Built-in Workflow Plugins**:
   - 4 new configurable Agent & Harness workflow plugins in Settings -> Plugins.
