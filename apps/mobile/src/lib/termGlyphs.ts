/**
 * Terminal glyph presentation & Nerd Font fallback run splitting.
 *
 * Pure module (zero React Native imports) so it can be unit-tested directly in Node.
 * - Appends U+FE0E (VS15 text presentation selector) after emoji-prone monochrome
 *   terminal symbols so iOS/Android never substitutes Apple/Noto Color Emoji.
 * - Splits Nerd Font PUA, Powerline, and non-MapleMono terminal symbols into
 *   dedicated `symbol: true` runs rendered with `fonts.monoSymbols` (`PocketTermSymbols`).
 */

export interface TermGlyphRun {
  text: string;
  /** True when this run should use `fonts.monoSymbols` (`PocketTermSymbols`). */
  symbol: boolean;
}

const VS15 = "\uFE0E";
const VS15_CP = 0xfe0e;
const VS16_CP = 0xfe0f;

/**
 * Monochrome terminal symbols that iOS/Android commonly hijack with color emoji
 * unless explicitly paired with U+FE0E (VS15 text presentation selector).
 */
const EMOJI_PRONE_MONO_SYMBOLS = new Set<number>([
  0x2139, // ℹ
  0x2194, 0x2195, 0x2196, 0x2197, 0x2198, 0x2199, 0x21a9, 0x21aa,
  0x231a, 0x231b, 0x2328, 0x23cf,
  0x23e9, 0x23ea, 0x23eb, 0x23ec, 0x23ed, 0x23ee, 0x23ef, 0x23f0, 0x23f1, 0x23f2, 0x23f3,
  0x23f8, 0x23f9, 0x23fa, // ⏺ Claude Code bullet
  0x25aa, 0x25ab, // ▪ ▫
  0x25b2, 0x25b6, 0x25bc, 0x25c0, // ▲ ▶ ▼ ◀
  0x25c6, 0x25c7, // ◆ ◇
  0x25cb, 0x25cf, // ○ ●
  0x25fb, 0x25fc, 0x25fd, 0x25fe, // ◻ ◼ ◽ ◾
  0x2600, 0x2601, 0x2602, 0x2603, 0x2604, 0x2605, 0x2606, 0x260e, 0x2611, 0x2614, 0x2615,
  0x2618, 0x261d, 0x2620, 0x2622, 0x2623, 0x2626, 0x262a, 0x262e, 0x262f, 0x2638, 0x2639, 0x263a,
  0x2660, 0x2663, 0x2665, 0x2666, 0x2668, 0x267b, 0x267e, 0x267f,
  0x2692, 0x2693, 0x2694, 0x2695, 0x2696, 0x2697, 0x2699, 0x269b, 0x269c,
  0x26a0, 0x26a1, 0x26aa, 0x26ab, 0x26b0, 0x26b1, 0x26bd, 0x26be, 0x26c4, 0x26c5, 0x26d4,
  0x2702, 0x2705, 0x2708, 0x2709, 0x270f, 0x2712,
  0x2714, 0x2716, // ✔ ✖
  0x271d, 0x2721, 0x2728, // ✨
  0x2733, 0x2734, // ✳ ✴
  0x273b, // ✻ Claude Code spinner/marker
  0x2744, 0x2747, // ❄ ❇
  0x274c, 0x274e, 0x2753, 0x2754, 0x2755, 0x2757,
  0x2763, 0x2764, 0x2795, 0x2796, 0x2797, 0x27a1, 0x27b0, 0x27bf,
  0x2934, 0x2935, 0x2b05, 0x2b06, 0x2b07, 0x2b1b, 0x2b1c, 0x2b50, 0x2b55,
]);

/**
 * Sorted inclusive `[lo, hi]` BMP codepoint ranges present in `PocketTermSymbols.ttf`
 * that are missing from `MapleMono-Regular.ttf` (plus `0x23BF` / `0x23FA` / `0x273B`).
 */
const NON_PUA_SYMBOL_FONT_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x2139, 0x2139],
  [0x219a, 0x219c],
  [0x219f, 0x219f],
  [0x21a1, 0x21a1],
  [0x21a8, 0x21a8],
  [0x21ab, 0x21ac],
  [0x21ae, 0x21af],
  [0x21b4, 0x21ba],
  [0x2201, 0x2201],
  [0x2206, 0x2207],
  [0x220e, 0x220e],
  [0x2213, 0x2213],
  [0x2218, 0x2218],
  [0x2224, 0x2225],
  [0x2237, 0x2239],
  [0x223c, 0x223c],
  [0x223e, 0x223e],
  [0x2243, 0x2243],
  [0x2245, 0x2245],
  [0x2247, 0x2247],
  [0x2249, 0x2249],
  [0x224b, 0x224b],
  [0x224d, 0x224d],
  [0x2254, 0x2254],
  [0x2257, 0x2257],
  [0x225f, 0x225f],
  [0x2261, 0x2263],
  [0x226a, 0x2273],
  [0x227a, 0x227c],
  [0x2286, 0x2289],
  [0x228e, 0x2294],
  [0x229b, 0x22a5],
  [0x22b4, 0x22b4],
  [0x22b8, 0x22b8],
  [0x22bb, 0x22bd],
  [0x22c4, 0x22c4],
  [0x22c6, 0x22c6],
  [0x22c8, 0x22ca],
  [0x22ce, 0x22ce],
  [0x22d0, 0x22d0],
  [0x22e2, 0x22e2],
  [0x22ee, 0x22f1],
  [0x2303, 0x2305],
  [0x2308, 0x230b],
  [0x2318, 0x2318],
  [0x231c, 0x231f],
  [0x2324, 0x2326],
  [0x2328, 0x2328],
  [0x232b, 0x232b],
  [0x2336, 0x237a],
  [0x2389, 0x238b],
  [0x2395, 0x2395],
  [0x239b, 0x23ad],
  [0x23bf, 0x23bf], // ⎿ Claude Code tree connector
  [0x23ce, 0x23cf],
  [0x23fa, 0x23fe], // ⏺ Claude Code bullet & power symbols
  [0x25a2, 0x25a9],
  [0x25ac, 0x25b1],
  [0x25cd, 0x25cd],
  [0x25d0, 0x25d3],
  [0x25d6, 0x25e5],
  [0x25ec, 0x25ee],
  [0x25f0, 0x25f5],
  [0x25f7, 0x25ff],
  [0x2605, 0x2606],
  [0x2620, 0x2620],
  [0x2622, 0x2622],
  [0x2639, 0x263a],
  [0x2660, 0x2660],
  [0x2663, 0x2663],
  [0x2666, 0x2666],
  [0x266a, 0x266b],
  [0x2687, 0x2687],
  [0x2690, 0x2694],
  [0x2699, 0x2699],
  [0x26aa, 0x26ab],
  [0x26b0, 0x26b0],
  [0x2702, 0x2702],
  [0x2705, 0x2705],
  [0x2708, 0x2709],
  [0x270e, 0x270f],
  [0x2716, 0x2716], // ✖
  [0x271a, 0x271a],
  [0x2720, 0x2720],
  [0x2722, 0x2722], // ✢
  [0x2726, 0x272a], // ✦ ✧ ✨ ✩ ✪
  [0x2730, 0x2735], // ✳ ✴
  [0x2737, 0x2740], // ✻ ✽
  [0x2744, 0x2744], // ❄
  [0x2747, 0x2747], // ❇
  [0x274c, 0x274c],
  [0x274e, 0x274e],
  [0x2753, 0x2757],
  [0x2764, 0x2764],
  [0x276c, 0x276d],
  [0x27a1, 0x27a1],
  [0x27a4, 0x27a4],
];

function inSortedRanges(cp: number, ranges: ReadonlyArray<readonly [number, number]>): boolean {
  let lo = 0;
  let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const [a, b] = ranges[mid]!;
    if (cp < a) hi = mid - 1;
    else if (cp > b) lo = mid + 1;
    else return true;
  }
  return false;
}

/** True when `cp` should be paired with U+FE0E (VS15) to enforce monochrome text presentation. */
export function isEmojiProneMonoSymbol(cp: number): boolean {
  return EMOJI_PRONE_MONO_SYMBOLS.has(cp);
}

/** True when `cp` should be rendered with `fonts.monoSymbols` (`PocketTermSymbols`). */
export function usesTerminalSymbolFont(cp: number): boolean {
  // BMP PUA: Powerline, Seti-UI, Devicons, Codicons, Font Awesome, Octicons, Font Logos
  if (cp >= 0xe000 && cp <= 0xf8ff) return true;
  // Supplementary PUA-A: Nerd Fonts v3 Material Design Icons
  if (cp >= 0xf0000 && cp <= 0xffffd) return true;
  if (cp < 0x2139 || cp > 0x27bf) return false;
  return inSortedRanges(cp, NON_PUA_SYMBOL_FONT_RANGES);
}

/**
 * Splits a terminal run's text into primary mono runs (`symbol: false`) and Nerd Font /
 * fallback symbol runs (`symbol: true`), while appending U+FE0E (VS15) after emoji-prone
 * monochrome terminal symbols so OS emoji fonts never hijack them.
 */
export function splitTerminalSymbolRuns(text: string): TermGlyphRun[] {
  if (!text) return [];

  // Fast path: pure ASCII / Latin / common punctuation (all targets are >= U+2139)
  let needsWork = false;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) >= 0x2139) {
      needsWork = true;
      break;
    }
  }
  if (!needsWork) {
    return [{ text, symbol: false }];
  }

  const runs: TermGlyphRun[] = [];
  let buf = "";
  let curSymbol = false;

  const flush = () => {
    if (buf.length > 0) {
      runs.push({ text: buf, symbol: curSymbol });
      buf = "";
    }
  };

  let i = 0;
  const n = text.length;
  while (i < n) {
    const cp = text.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    const ch = text.slice(i, i + step);
    i += step;

    const sym = usesTerminalSymbolFont(cp);
    const emojiProne = isEmojiProneMonoSymbol(cp);

    if (buf.length > 0 && sym !== curSymbol) {
      flush();
    }
    curSymbol = sym;
    buf += ch;

    if (emojiProne) {
      // Check if next code point is already VS15 (keep) or VS16 (replace with VS15)
      if (i < n) {
        const nextCp = text.codePointAt(i)!;
        if (nextCp === VS15_CP || nextCp === VS16_CP) {
          i += 1;
        }
      }
      buf += VS15;
    } else if (i < n) {
      // Keep any variation selector attached to the same run as its base character
      const nextCp = text.codePointAt(i)!;
      if (nextCp === VS15_CP || nextCp === VS16_CP) {
        buf += text[i]!;
        i += 1;
      }
    }
  }

  flush();
  return runs;
}
