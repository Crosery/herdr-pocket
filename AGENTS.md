# Herdr Pocket project guide

## Scope

Herdr Pocket is a mobile-first and desktop viewer and controller for Herdr agents on multiple computers.
The repository contains the shared wire contract, the relay, the computer host daemon, the Expo mobile app (Android & iOS), the HarmonyOS NEXT ArkTS client, the Tauri v2 desktop app (macOS, Windows, Linux), deployment units, and design/brand references.

## Project map

- Start with [the change map](docs/architecture/change-map.md) and `pnpm verify:architecture --focus <source-file>` before parallel edits. Give each shared entry point one integrator. New dependency violations cannot offset removed ones.
- `packages/viewer-core`: platform-independent viewer algorithms (streaming text, Markdown and host telemetry). Keep React, sockets and app state in the clients. Protocol internals import their domain modules, never the aggregate entry point.

- `packages/protocol/src/index.ts`: versioned device, agent, conversation, RPC, stream, and pairing contracts. Change this before changing a cross-process message.
- `apps/relay`: server-side WebSocket relay. Device tokens are stored as hashes; the relay rewrites published agent ownership.
- `apps/relay/src/assistant/prompts/*.md`: the shipped assistant prompts (`prompts.ts` only fills slots). Phones can change prompts, models, keys and voice (`configstore.ts`; keys and prompt edits sealed with `<db>.key`).
- `apps/hostd`: per-computer daemon. It bridges `hc`, the Herdr TUI socket, and Uniflo, and serves RPC/stream subscriptions.
- `apps/mobile`: Expo SDK 58 mobile app (Android & iOS). It is intentionally excluded from the root pnpm workspace; run its checks from that directory.
- `apps/desktop`: React 19 + Tauri v2 cross-platform desktop app (macOS, Windows, Linux) and shared HarmonyOS web bundle; excluded from the root pnpm workspace.
- `apps/harmony`: HarmonyOS NEXT Stage-Model ArkTS shell wrapping `apps/desktop` (`pnpm build:harmony`).
- `deploy`: systemd, Caddy, launchd, and environment examples. Never put real tokens in these files.
- `docs/design`, `docs/brand`, `apps/mobile/docs`: design source (`docs/design/ui-component-rules.md` defines the mandatory UI primitive & visual guardrails), brand assets, and emulator/phone evidence.
- `tests/`: repository-level cross-package verification suites (`contracts/`, `e2e/`, `golden/`, `simulation/`, `guardrails/`, and `bugs/` for executable repro ledgers of known unfixed bugs). Package-local hermetic unit tests remain in each package's `test/` directory.
- `scripts/verify/`: unified local and CI verification entry points (`fast.mjs`, `pr.mjs`, `test-guard.mjs`, `hygiene.mjs`, `nightly.mjs`). See `docs/testing-and-verification.md` for the layered verification model and boundaries.

## Commands

From the repository root:

```sh
pnpm install
pnpm typecheck
pnpm --filter @herdr-pocket/relay test
pnpm --filter @herdr-pocket/hostd test
```

Unified verification gates (`verify:fast` runs L1+L2 across workspace, desktop, mobile, and Rust; `verify:pr` adds `tests/` contracts, guardrails, `test-guard`, and hygiene — see `docs/testing-and-verification.md`):

```sh
pnpm verify:fast
pnpm verify:pr
pnpm verify:guard
pnpm verify:hygiene
pnpm verify:nightly
```

For the Android app:

```sh
cd apps/mobile
pnpm install
pnpm typecheck
cd android && ./gradlew assembleRelease -I ../deps/local-maven.gradle -PreactNativeArchitectures=arm64-v8a -Pexpo.webp.animated=true
```

The two `-P` flags match `plugins/withAndroidBuild.js` (applied on the next `expo prebuild`): arm64 only keeps the APK near 50 MB instead of about 126 MB, and animated WebP makes the mascot move. `deps/local-maven.gradle` serves `deps/maven/`, artifacts Gradle cannot download on the build Mac (Java's TLS handshake to Maven Central is cut there).

The release APK is written to `apps/mobile/android/app/build/outputs/apk/release/app-release.apk` by Gradle. Do not install it on a real phone without explicit user authorization for that installation; use the emulator for routine checks.

## Runtime topology

A relay runs on a server you control (systemd, Docker, or the other targets under `docs/deploy/`). Each computer runs the host daemon with `~/.config/herdr-pocket/hostd.json` and a launchd/systemd service; those are machine state, not repository artifacts. Keep credentials in the OS keychain/environment/secret files, never in source, logs, screenshots, or prompts. Maintainer-specific deployment notes, if present, are in the git-ignored `AGENTS.local.md`: read it before touching a real deployment.

The host daemon reads local agents and publishes snapshots; terminal and conversation streams are optional live paths with RPC polling as recovery. Preserve both paths when changing live behavior. A relay restart must never strand a host: hosts reconnect on their own.

## Change rules

- Keep mobile UI parity across Android, iOS, and HarmonyOS NEXT, and keep the existing pink, no-emoji UI language across mobile and desktop clients.
- Before adding or editing UI views, form controls, dropdowns, modals, toolbars, or popups in `apps/desktop` or `apps/mobile`, read and follow `docs/design/ui-component-rules.md`: use Pocket primitives (`PocketSelect`, `PocketCheckbox`, `PocketSwitch`, `PocketModal`) — never native OS `<select>`, `<input type="checkbox">`, or `window.confirm` — and classify menu/command icons by function.
- Preserve uncommitted work; do not reset, clean, stash, or commit unless explicitly requested.
- Do not send text or keys to real agents during tests.
- Do not modify or delete existing protected test files (`tests/**`, `packages/*/test/**`, `apps/*/test/**`, `apps/desktop/src-tauri/tests/**`) without explicit authorization. Adding new test files for TDD or regression coverage is allowed by default; intentional edits to existing tests are checked by `pnpm verify:guard` and require `ALLOW_TEST_EDIT=1` locally (or the `allow-test-edit` PR label in CI).
- Protect observable outcomes, not the current design. For core workflows, test the real user action, resulting state, failure/retry and return path. Do not freeze incidental wording, CSS, component names, control counts/order or optional steps. When an authorized redesign retires a test, retain coverage for the underlying behavior, show a valid redesign passes and a broken outcome fails. Run `pnpm verify:essentials` for the covered journeys; this does not replace the full release gates.
- Every bug fix must add a deterministic automated regression test reproducing the bug before (or alongside) fixing production code, keep that test permanently in the active CI suite, and audit for sibling occurrences so the same bug cannot recur.
- **Shift Left 3-Layer Engineering Rule**: Prevent entire bug classes as far left as possible in strict priority order:
  1. **Architecture, types & data structures**: encode invariants in discriminated unions, branded types, and single-source-of-truth helpers so illegal states cannot be represented or bypassed.
  2. **Deterministic regression tests & static CI ratchets**: enforce every invariant automatically through permanent regression tests and `pnpm verify:hygiene` / `pnpm verify:pr` ratchets.
  3. **Documentation (`AGENTS.md`)**: record concise durable rules once Layers 1 and 2 are enforced.
- **Single-File Line-Count Ratchet (`<= 800` Lines)**: Every newly added production source file under `apps/` or `packages/` (`.ts`, `.tsx`, `.rs`, excluding `test/`, `tests/`, declarations, and build artifacts) MUST be `<= 800` lines. Legacy `> 800`-line files are capped at their recorded counts in `scripts/verify/file-size-ratchet.json` and may never grow (enforced by `scripts/verify/file-size-ratchet.mjs` inside `pnpm verify:hygiene` and `pnpm verify:pr`). Extract cohesive domain modules instead of expanding legacy giant files, and run `node scripts/verify/file-size-ratchet.mjs --update-down` after shrinking a ratcheted file to lock in the lower cap.
- **No Unjustified Hardcoding (Production & Tests)**: NEVER introduce arbitrary hardcoding anywhere in the repository — especially in test code (`tests/**`, `packages/*/test/**`, `apps/*/test/**`), fixtures, scripts, or production logic — unless the value has real, project-relevant meaning (e.g., an explicit protocol constant, cryptographic standard parameter, real public project identifier, or documented domain invariant). Specifically:
  - Never hardcode local machine paths (e.g., `/Users/...`, `C:\Users\...`), personal usernames, hostnames, private domains/IPs, or environment-specific ports in tests or code; derive temp dirs with `os.tmpdir()` / `mkdtempSync`, bind ephemeral ports (`0`), and use neutral placeholders (`pocket.example.com`, `/workspace/demo`).
  - Never scatter magic numbers, arbitrary sleep/timeout durations, or guessed causality time windows (`1000`, `10000`, etc.) in production or test assertions; rely on deterministic state/ID invariants, and when a real protocol/UX constant is genuinely required, centralize it as a semantically named constant with a comment stating its project rationale.
  - Never hardcode test inputs or expected values solely to fit a single machine or brittle snapshot when parameterized/property-based or contract-driven helpers reflect the real invariant.
- **Mandatory Real-Browser UI/UX Acceptance & Overlap Gate (Zero Blind Releases)**: Never release any desktop, HarmonyOS, mobile, or H5 UI/UX feature on static source regex or SSR string checks alone. Before any release touching UI/UX, the PM / UI owner MUST boot the real app in a real browser (and/or device/emulator for mobile) across wide + narrow viewports and Light + Dark themes and run automated + visual verification proving:
  1. **Zero Clipping**: every visible interactive button/control and floating surface (`PiP`, `Dot` card, drawer, modal) lies strictly within viewport bounds (`0 <= left`, `right <= viewportW`, `0 <= top`, `bottom <= viewportH`).
  2. **Zero Occlusion (`elementFromPoint` Hit-Test)**: every visible button's center point hits itself or its own descendant — no floating pill, card, PiP, or invisible modal scrim may cover topbar buttons, action buttons, or content.
  3. **End-to-End Real Interaction**: actually click every added/modified button and assert real state transition, zero `404` / `not found` error toasts, zero console errors, and zero uncaught page errors.
  4. **Layout Symmetry & Craft**: topbars, centered headers, and side panels maintain true visual symmetry and clean spacing in both Light and Dark themes.
  5. **Dependency Impact & Mutation Testing**: audit cross-package callers/dependencies, run seeded property-based tests (PBT) on layout/state/protocol invariants, and run mutation checks verifying that breaking core guards/logic actually fails the test suite.
  6. **Mandatory Hardcoded QA Agent Prompt**: every release MUST be audited by running the verbatim acceptance prompt in `docs/qa/AGENT-UI-UX-ACCEPTANCE-PROMPT.md` — never skip or paraphrase it.
  7. **Brand Purity Watchdog (Zero Other-Project Mentions)**: NEVER mention other products, reference inspirations, competitor features, or sibling/internal projects (e.g., Orca, Ibuki, Codex Dot, T3Code, "参考…风格/协议/机制", "借鉴…") anywhere in UI copy, tooltips, prompts, docs, or release notes. Enforced automatically by `scripts/verify/brand-hygiene-watchdog.mjs` (wired into `pnpm verify:hygiene` and runnable in `--watch` mode).
  8. **Mandatory Pre-Commit / Pre-Release Per-Item Red-Box HTML Delivery Report & Direct User Presentation**: NO feature delivery, UI/UX design change, commit batch, or release may ship without generating **and directly presenting/opening to the user** a 100% self-contained HTML report at `docs/reports/vX.Y.Z[-beta.N]-delivery-report.html` (validated by `node scripts/verify/report-gate.mjs`, plus `docs/reports/vX.Y.Z[-beta.N]-ux-walkthrough.mp4` when multi-step UX flows change). Every UX flow MUST be bidirectionally reversible (never trap the user without a visible 1-click return path).
     - **100% Per-Feature & Per-UI Inline Red-Box Coverage**: Every single newly designed or modified feature, UI screen/drawer/sub-tab/popover, text copy change, and button/control MUST appear as its own row in the 4-column report tables (`一、功能改动与对用户的意义（逐项带红框定位实拍图）`, `二、文字文案与对用户的意义（逐项附对应界面位置截图）`, `三、按钮、控件与对用户的意义（逐项附红框特写截图）`), with a real-browser DOM-coordinate hollow red-box (`#e11d48`) screenshot embedded inline in the 4th column of that exact row so the user immediately sees which page and which element changed (backend-only changes with zero UI surface must include an inline SVG architecture/sequence diagram in that 4th column), followed by `四、自动化门禁与实机基准指标` and `五、明暗双主题完整实机渲染验收截图` (distinct Light + Dark real-browser captures).
     - **Direct User Delivery Mandate**: Never leave the HTML report silently on disk while replying with plain text only — upon completing any feature/UI work or release, always proactively open/render or directly link the HTML delivery report for the user to inspect immediately. Every item must state what changed and its direct meaning to the user in plain language; anything with zero user value MUST be deleted instead of shipped.
  9. **Continuous Real-World Capability & Human-Likeness Benchmark Suite**: Run `pnpm verify:benchmark` (`node scripts/verify/run-benchmarks.mjs`) on assistant, AI browser, OpenCU, or prompt changes. Covers real headless Chromium multi-window whole-site exploration, async social feed hydration + infinite scroll, OpenCU multi-step workflows, 20+ step assistant deep execution without premature cutoff, self-vs-delegate routing, and CharacterEval + EQ-Bench Anti-Slop human-likeness scoring. Append every newly discovered real-world task failure or robotic speech regression as a permanent benchmark case.
- This repository is meant to be published: no real domains, IPs, machine names, project names, ids or tokens in tracked files; use placeholders such as `pocket.example.com`. The project's own public addresses are the exception: the GitHub repo (`RELEASE_REPO` in the protocol), its container image and the Android package id stay real, since in-app updates and installs depend on them.
- The project is AGPL-3.0-only (`LICENSE`; the section 7 permission for GSAP and Remotion is in the README). New dependencies of the relay, hostd and app must be AGPL-compatible (MIT, BSD, ISC, Apache-2.0, MPL-2.0, LGPL/GPL-3.0); ask the maintainer before adding anything else.
- For cross-process changes, update protocol types, relay forwarding, host handler, mobile client, mock mode, and focused tests together.
- For production deploy/restart, external messages, real-device installation, or credential changes, ask first unless the user explicitly authorized that exact action.
- Prefer focused checks. Report actual checks and blockers; do not call a simulator result a real-phone result.

## Release & tag rules

Every version bump, git tag, and GitHub Release (`vX.Y.Z`) MUST follow this mandatory announcement workflow:

1. **Commit detailed Chinese release notes first**: before creating any release tag, write a comprehensive Chinese release announcement at `docs/releases/vX.Y.Z.md` and commit it on `main`.
2. **Required sections**: structure `docs/releases/vX.Y.Z.md` with clear headings (`更新亮点`, `新增功能`, `交互与体验优化`, `问题修复`, `多端与升级说明`) covering user-visible changes, supported platforms/harnesses, and upgrade impact. Keep public release notes free of private domains, IPs, local paths, tokens, or signing IDs.
3. **Annotated tag from the announcement file**: always create the tag with `git tag -a vX.Y.Z -F docs/releases/vX.Y.Z.md` — never push a lightweight tag or a one-line tag message.
4. **Ship `RELEASE-NOTES.md` and publish top-level notes**: `.github/workflows/release.yml` extracts `docs/releases/vX.Y.Z.md` (or the annotated tag body, failing if missing/empty), includes `RELEASE-NOTES.md` in `dist/` and `SHA256SUMS` so Mainland China mirrors can fetch notes without GitHub API, and places the announcement at the top of the GitHub Release body (updating notes even if a pre-created release already exists).
5. **Post-publish verification**: after pushing the tag and completing CI/Release (including any notarized assets), verify `gh release view vX.Y.Z` displays the complete Chinese announcement at the top and all `CI` + `Release` workflow jobs pass 100% green.
