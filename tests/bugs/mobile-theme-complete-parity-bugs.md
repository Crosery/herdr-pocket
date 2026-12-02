# Mobile Complete Theme Overhaul & 1:1 PC Parity Bug Ledger (`B-MTH-01`..`B-MTH-06`)

Executable failing-first TDD specification covering all 6 verified mobile theming defects (`B-MTH-01`..`B-MTH-06`) across `apps/mobile/src/theme/tokens.ts`, `apps/mobile/src/lib/ansi.ts`, `apps/mobile/src/lib/termscreen.ts`, `apps/mobile/src/components/**`, and `apps/mobile/src/app/**`.

## Reproduction Commands

Run standalone from the repository root:

```sh
node --test tests/bugs/mobile-theme-complete-parity-bugs.test.ts
pnpm --dir apps/mobile exec node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --test test/mobile-theme-parity.test.ts
```

Verify test-guard and hygiene gates:

```sh
node scripts/verify/test-guard.mjs --base origin/main
node scripts/verify/hygiene.mjs
pnpm --dir apps/mobile typecheck
```

---

## Summary Ledger (`B-MTH-01`..`B-MTH-06`)

| Bug ID | Defect Area | Severity | Target Files | Covered By | Status |
| --- | --- | --- | --- | --- | --- |
| `B-MTH-01` | `minimal-white` 1:1 PC parity & zero pink/plum bleed | Critical | `apps/mobile/src/theme/tokens.ts` | `mobile-theme-complete-parity-bugs.test.ts`, `apps/mobile/test/mobile-theme-parity.test.ts` | Verified Failing |
| `B-MTH-02` | Atomic 12-theme switching, `rgba(...)` tokens, WCAG >= 4.5 & PC preset sync | Critical | `apps/mobile/src/theme/tokens.ts`, `apps/mobile/src/lib/themePresets.ts` | `mobile-theme-complete-parity-bugs.test.ts`, `apps/mobile/test/mobile-theme-parity.test.ts` | Verified Failing |
| `B-MTH-03` | Static guardrail: zero hardcoded Sakura Pink / Plum Purple chrome & `brand.*` UI refs | High | `apps/mobile/src/components/**`, `apps/mobile/src/app/**` | `mobile-theme-complete-parity-bugs.test.ts`, `apps/mobile/test/mobile-theme-parity.test.ts` | Verified Failing |
| `B-MTH-04` | All status & space renderers pass active `Palette` (`p`), not bare `p.dark` | High | `apps/mobile/src/components/agents.tsx`, `ui.tsx`, `chat.tsx`, `subagents.tsx`, `detail.tsx`, `notice.tsx`, `configParts.tsx`, `AddModelSheet.tsx`, `apps/mobile/src/app/(tabs)/agents.tsx`, `agent/[key].tsx`, `assistant-config/models.tsx`, `provider.tsx`, `voiceprint.tsx` | `mobile-theme-complete-parity-bugs.test.ts`, `apps/mobile/test/mobile-theme-parity.test.ts` | Verified Failing |
| `B-MTH-05` | Theme-aware mobile terminal, ANSI `runColors(r, theme?)`, `TermScreen`, & `detail.tsx` chrome | Critical | `apps/mobile/src/lib/ansi.ts`, `apps/mobile/src/lib/termscreen.ts`, `apps/mobile/src/components/detail.tsx` | `mobile-theme-complete-parity-bugs.test.ts`, `apps/mobile/test/mobile-theme-parity.test.ts` | Verified Failing |
| `B-MTH-06` | Settings `ThemeTile` appearance previews derive from active theme pack / `Palette` | High | `apps/mobile/src/app/(tabs)/settings.tsx` | `mobile-theme-complete-parity-bugs.test.ts`, `apps/mobile/test/mobile-theme-parity.test.ts` | Verified Failing |

---

## Defect Details

### `B-MTH-01`: `minimal-white` 1:1 PC Parity & Zero Sakura Pink / Plum Purple Bleed

- **Current defective behavior (`apps/mobile/src/theme/tokens.ts`):**
  - `makePalette(false)` fallback drifts from PC `minimal-white` (`pageBottom: "#F8F9FB"`, `surface2: "#F6F7F9"`, `surface3: "#ECEEF2"`, `error: "#DC2626"`, `errorContainer: "#FEF2F2"` instead of `#FFFFFF`, `#F8F9FA`, `#F1F3F5`, `#B91C1C`, `#FEE2E2`).
  - `Palette` omits all semantic tokens needed by mobile chrome and terminal (`mint`, `mintContainer`, `idle`, `idleContainer`, `lineSoft`, `accentBorder`, `accentPressed`, `errorPressed`, `errorBorder`, `segmentedTrack`, `sheetHandle`, `scrim`, `termBg`, `termFg`, `termChrome`, `termChromeBorder`, `termChromeInk`, `termChromeMuted`, `status`, `spaceSwatches`).
  - `statusColors` and `spaceColors` ignore active theme tokens and always return hardcoded legacy Sakura Pink / Plum Purple pairs (`#FFE3EC`, `#B8336A`, `#F2EFF5`, `#4A2B3A`, `#2E2936`).
- **Expected behavior:**
  - `makePalette(false, minimalWhitePack)` AND no-pack `makePalette(false)` match PC `minimal-white` light tokens 1:1 with all expanded fields populated and zero legacy Sakura Pink / Plum Purple hexes anywhere in `pal`, `statusColors(st, pal)`, or `spaceColors(name, pal, stableHash)`.

### `B-MTH-02`: Full Atomic Theme Switching Across All 12 Built-In Themes + WCAG >= 4.5

- **Current defective behavior (`apps/mobile/src/theme/tokens.ts`):**
  - `pick()` rejects every `rgba(...)` / `rgb(...)` token from `MOBILE_BUILTIN_THEME_JSON` (such as `line-pink` and `line-soft`) because it only matches `/^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/`.
  - Switching across `blush-pink -> minimal-white -> obsidian-slate -> tokyo-night` leaves terminal, segmented track, accent border, status chips, and space badges stuck on hardcoded Sakura Pink / Plum Purple values.
  - Several built-in packs have raw semantic pairs slightly below 4.5:1 (for example Nord dark `blush-text`/`blush-soft` = 3.17:1, Tokyo Night light `accent-text`/`accent-soft` = 3.42:1), so naive pass-through fails WCAG AA contrast unless `status` / `spaceSwatches` are contrast-guarded via `ensureReadable(fg, bg)`.
- **Expected behavior:**
  - `MOBILE_BUILTIN_THEME_JSON` remains 100% synced with `apps/desktop/src/lib/themePresets.ts` (`BUILTIN_THEME_JSON`, 12 built-in themes).
  - `makePalette(dark, pack)` populates all 20 expanded semantic fields for every built-in theme in both light and dark modes, accepts valid hex and strict `rgb(...)` / `rgba(...)` CSS colors while rejecting unsafe strings (`javascript:bad`, `url(...)`, `expression(...)`), switches atomically with zero residual `blush-pink` leakage, and guarantees WCAG >= 4.5:1 on every `statusColors(st, pal)` and `spaceColors(name, pal, stableHash)` pair.

### `B-MTH-03`: Zero Hardcoded Legacy Sakura Pink / Plum Purple Chrome in Mobile UI

- **Current defective behavior (`apps/mobile/src/components/**`, `apps/mobile/src/app/**`):**
  - Over 13 mobile UI files hardcode legacy Sakura Pink / Plum Purple hexes and `rgba(...)` literals (including `pocket.tsx`, `ui.tsx`, `detail.tsx`, `chat.tsx`, `agents.tsx`, `notice.tsx`, `TermKeyboard.tsx`, `CallScreen.tsx`, `Sidebar.tsx`, `reminders.tsx`, `VoiceOrb.tsx`, `LiveMascot.tsx`, `rows.tsx`, `settings.tsx`).
  - `apps/mobile/src/components/chat.tsx` references `brand.blush` and `apps/mobile/src/app/pair-new.tsx` references `brand.plum`, `brand.lavender`, and `brand.pink` directly instead of active `Palette` tokens.
- **Expected behavior:**
  - Zero occurrences of legacy Sakura Pink / Plum Purple UI chrome hexes or `rgba(...)` values anywhere under `apps/mobile/src/components/` and `apps/mobile/src/app/`.
  - Zero references to `brand.pink`, `brand.blush`, `brand.plum`, `brand.lavender`, `brand.pinkContainer`, or `brand.pinkPressed` outside `apps/mobile/src/components/Mascot.tsx`.

### `B-MTH-04`: All Mobile Status & Space Renderers Consume Active `Palette`, Not Bare `p.dark`

- **Current defective behavior:**
  - All mobile UI renderers (`agents.tsx`, `ui.tsx`, `chat.tsx`, `subagents.tsx`, `(tabs)/agents.tsx`, `agent/[key].tsx`, plus sibling callers `AddModelSheet.tsx`, `configParts.tsx`, `detail.tsx`, `notice.tsx`, `assistant-config/models.tsx`, `assistant-config/provider.tsx`, `voiceprint.tsx`) call `statusColors(..., p.dark)` and `spaceColors(..., p.dark, stableHash)` with a bare boolean.
- **Expected behavior:**
  - Zero calls to `statusColors(..., *.dark)` or `spaceColors(..., *.dark, ...)` anywhere under `apps/mobile/src/components/` or `apps/mobile/src/app/`. All callers pass the active `Palette` (`p`).

### `B-MTH-05`: Theme-Aware Mobile Terminal & ANSI Contrast

- **Current defective behavior (`apps/mobile/src/lib/ansi.ts`, `termscreen.ts`, `detail.tsx`):**
  - `runColors(r)` hardcodes `TERM_BG = "#17131F"` and `TERM_FG = "#EDE6F3"` and accepts no theme override.
  - `TermScreen` parses lines exclusively against dark `TERM_BG`/`TERM_FG` with no theme key in `LineCache`.
  - `apps/mobile/src/components/detail.tsx` imports and renders `TERM_BG`, `TERM_FG`, `#211B2C`, `#2C2439`, `#3A3148`, `#CFC5DA`, `#EDE6F3`, `#E9819E`, and `rgba(233, 129, 158, 0.55)` regardless of the selected theme.
- **Expected behavior:**
  - `runColors(r, theme?)` accepts optional `{ bg?: string; fg?: string }` while preserving 100% single-arg backward compatibility.
  - On light themes (`{ bg: "#FFFFFF", fg: "#18181B" }`), default text, inverse runs, dim runs, and all `ANSI16` / light-on-white colors auto-adjust to WCAG >= 4.5:1 on `#FFFFFF`; on dark themes (`{ bg: "#0B0C0F", fg: "#F4F4F5" }`), all runs meet WCAG >= 4.5:1 on `#0B0C0F`.
  - `detail.tsx` removes `TERM_BG`, `TERM_FG`, and all hardcoded plum/pink header hexes, uses `p.termBg` / `p.termFg` / `p.termChrome` / `p.termChromeBorder` / `p.termChromeInk` / `p.termChromeMuted`, and passes `{ bg: p.termBg, fg: p.termFg }` into ANSI color resolution (`runColors` directly or via theme-aware `TermScreen.view({ bg: p.termBg, fg: p.termFg })`).

### `B-MTH-06`: Settings Appearance Preview Tiles Follow Active Theme Pack

- **Current defective behavior (`apps/mobile/src/app/(tabs)/settings.tsx:638-642`):**
  - `ThemeTile` hardcodes Sakura Pink light (`#FFF6F9`, `#FFC2D6`, `#F1E4EC`, `#B8336A`) and plum dark (`#27212F`, `#FF7EA8`, `#3A3246`, `#C9B6F7`) preview colors regardless of the active theme pack.
- **Expected behavior:**
  - `ThemeChoice` / `ThemeTile` derive light and dark preview swatch colors dynamically from the active theme pack (`getActiveMobileThemePack` / `pack.preview` / `makePalette`) with zero hardcoded Sakura Pink / Plum Purple preview literals.

---

## Pinned TypeScript Contracts

### 1. Expanded `Palette`, `makePalette`, `statusColors`, and `spaceColors` (`apps/mobile/src/theme/tokens.ts`)

```ts
export interface ColorPair {
  fg: string;
  bg: string;
}

export interface Palette {
  dark: boolean;
  pageTop: string;
  pageBottom: string;
  page: string;
  surface: string;
  surface2: string;
  surface3: string;
  ink: string;
  muted: string;
  faint: string;
  divider: string;
  lineSoft: string;
  primary: string;
  primaryPressed: string;
  onPrimary: string;
  accentText: string;
  accentContainer: string;
  accentBorder: string;
  accentPressed: string;
  lavender: string;
  lavenderContainer: string;
  onLavender: string;
  mint: string;
  mintContainer: string;
  idle: string;
  idleContainer: string;
  bubble: string;
  glass: string;
  shadow: string;
  error: string;
  errorContainer: string;
  errorPressed: string;
  errorBorder: string;
  sky: string;
  skyContainer: string;
  warn: string;
  warnContainer: string;
  dusk: string;
  duskContainer: string;
  segmentedTrack: string;
  sheetHandle: string;
  scrim: string;
  termBg: string;
  termFg: string;
  termChrome: string;
  termChromeBorder: string;
  termChromeInk: string;
  termChromeMuted: string;
  status: Record<AgentStatus, ColorPair>;
  spaceSwatches: readonly ColorPair[];
}

export function makePalette(dark: boolean, pack?: MobileThemePackV1 | null): Palette;
export function statusColors(status: AgentStatus, theme: boolean | Palette): ColorPair;
export function spaceColors(
  name: string,
  theme: boolean | Palette,
  hash: (s: string) => number,
): ColorPair;
```

**Token Mapping & Safety Rules:**

- **Minimal White (`minimal-white`) 1:1 PC Light Parity (`makePalette(false, minimalWhitePack)` and no-pack `makePalette(false)`):**
  - `page: "#FFFFFF"`, `pageTop: "#FFFFFF"`, `pageBottom: "#FFFFFF"`, `surface: "#FFFFFF"`
  - `surface2: "#F8F9FA"`, `surface3: "#F1F3F5"`, `divider: "#E5E7EB"`
  - `primary: "#18181B"`, `onPrimary: "#FFFFFF"`, `accentText: "#1D4ED8"`, `accentContainer: "#EFF6FF"`
  - `mint: "#15803D"`, `mintContainer: "#DCFCE7"`, `error: "#B91C1C"`, `errorContainer: "#FEE2E2"`, `idle: "#52525B"`, `idleContainer: "#F4F4F5"`
  - `lineSoft: "rgba(15, 23, 42, 0.08)"`, `accentBorder: "rgba(37, 99, 235, 0.24)"`
  - `termBg: "#FFFFFF"`, `termFg: "#18181B"`
- **CSS Color Validation:**
  - Solid hex tokens (`page`, `ink`, `primary`, `surface`, `surface2`, `surface3`, `termBg`, `termFg`, semantic fg/bg pairs) validate against `/^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/`.
  - Translucent / border tokens (`lineSoft` from `line-soft`, `accentBorder` from `line-pink`, `scrim`, `accentPressed`, `errorPressed`, `errorBorder`) accept both hex `#RRGGBB([AA])` and strict numeric `rgb(r, g, b)` / `rgba(r, g, b, a)`, while rejecting unsafe inputs (`javascript:*`, `url(...)`, `expression(...)`, non-color strings) and falling back to safe defaults.
- **WCAG >= 4.5 Contrast Guarantee Across All 12 Themes:**
  - `pal.status` maps:
    - `blocked`: `{ fg: ensureReadable(error, errorContainer), bg: errorContainer }`
    - `working`: `{ fg: ensureReadable(mint, mintContainer), bg: mintContainer }`
    - `done`: `{ fg: ensureReadable(dusk, lavenderContainer), bg: lavenderContainer }`
    - `idle` & `unknown`: `{ fg: ensureReadable(idle, idleContainer), bg: idleContainer }`
  - `pal.spaceSwatches` builds >= 5 theme-derived `{ fg, bg }` pairs (e.g. accent, dusk/lavender, mint, error, idle), each contrast-guarded with `ensureReadable(fg, bg)` so WCAG >= 4.5 holds for all 12 built-in themes (and arbitrary community packs) without mutating `MOBILE_BUILTIN_THEME_JSON` away from `BUILTIN_THEME_JSON`.

### 2. Theme-Aware Terminal & ANSI Resolution (`apps/mobile/src/lib/ansi.ts`, `termscreen.ts`, `detail.tsx`)

```ts
export interface TermColorTheme {
  bg?: string;
  fg?: string;
}

export function runColors(r: Sgr, theme?: TermColorTheme): { fg: string; bg?: string };
```

- When `theme` is omitted, `runColors(r)` uses `TERM_BG` (`"#17131F"`) and `TERM_FG` (`"#EDE6F3"`) identically to existing behavior.
- When `theme` provides valid 6-digit hex `bg` / `fg`, `runColors(r, theme)` resolves default foreground, inverse swap (`[bg ?? defaultBg, fg]`), dim blending toward `base`, and `ensureReadable(shown, base)` against the active theme background so every run maintains WCAG >= 4.5:1.
- `TermScreen.view(theme?: TermColorTheme)` forwards `theme` into `runColors(r, theme)` and keys `LineCache` entries by `${bg}/${fg}` so light/dark switches never serve stale cached runs; zero-arg `TermScreen.view()` remains 100% backward-compatible.
- `apps/mobile/src/components/detail.tsx` uses `p.termBg`, `p.termFg`, `p.termChrome`, `p.termChromeBorder`, `p.termChromeInk`, and `p.termChromeMuted`, removes `TERM_BG` / `TERM_FG` and hardcoded plum hexes, and passes `{ bg: p.termBg, fg: p.termFg }` into ANSI color resolution.

---

## Protected-Test Compatibility Notes

All failing-first tests and planned Phase 2 changes strictly preserve existing protected tests audited by `node scripts/verify/test-guard.mjs`:

1. `apps/mobile/test/safety-extensions-store-tokens.test.ts:545-610`: `makePalette(dark, pack)` continues returning `#RRGGBB([AA])` for `page`, `ink`, `primary`, rejects `"javascript:bad"`, accepts 8-digit `#123456FF`, and `statusColors(st, dark)` / `spaceColors(name, dark, stableHash)` preserve boolean 2nd-arg compatibility with WCAG >= 4.5 contrast.
2. `apps/mobile/test/safety-ansi-terminal.test.ts` & `tests/bugs/mobile-bugs.test.ts`: `TERM_BG`, `TERM_FG`, `ANSI16`, and single-arg `runColors(r)` remain 100% unchanged and WCAG >= 4.5 compliant.
3. `apps/mobile/test/safety-termscreen-choices.test.ts`: zero-arg `TermScreen.view()` continues returning identical row IDs, cells, widest width, and dark default colors.
