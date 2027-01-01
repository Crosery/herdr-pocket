/**
 * Official Kitty Graphics Protocol Unicode Placeholder (U+10EEEE) utilities.
 *
 * Kitty encodes inline virtual image placements into terminal cells using
 * `U+10EEEE` followed by 0–3 combining diacritics (row, column, image-id MSB)
 * and the lower 24 bits of the image ID in the cell's foreground color.
 * Clients that render plain text or row snapshots (`terminal_rows`) cannot draw
 * raw `U+10EEEE` cells and must consume/strip them cleanly so they do not render
 * as colored missing-glyph boxes or inflate cell-width calculations.
 */

export const KITTY_VIRTUAL_PLACEHOLDER = 0x10eeee;
export const KITTY_VIRTUAL_PLACEHOLDER_CHAR = "\u{10eeee}";

/** Official 297-entry Kitty row/col/idMsb combining diacritics (always zero-width). */
export const KITTY_COMBINING_DIACRITICS: ReadonlySet<number> = new Set<number>([
  773, 781, 782, 784, 786, 829, 830, 831, 838, 842, 843, 844, 848, 849, 850, 855, 859,
  867, 868, 869, 870, 871, 872, 873, 874, 875, 876, 877, 878, 879, 1155, 1156, 1157,
  1158, 1159, 1426, 1427, 1428, 1429, 1431, 1432, 1433, 1436, 1437, 1438, 1439, 1440,
  1441, 1448, 1449, 1451, 1452, 1455, 1476, 1552, 1553, 1554, 1555, 1556, 1557, 1558,
  1559, 1623, 1624, 1625, 1626, 1627, 1629, 1630, 1750, 1751, 1752, 1753, 1754, 1755,
  1756, 1759, 1760, 1761, 1762, 1764, 1767, 1768, 1771, 1772, 1840, 1842, 1843, 1845,
  1846, 1850, 1853, 1855, 1856, 1857, 1859, 1861, 1863, 1865, 1866, 2027, 2028, 2029,
  2030, 2031, 2032, 2033, 2035, 2070, 2071, 2072, 2073, 2075, 2076, 2077, 2078, 2079,
  2080, 2081, 2082, 2083, 2085, 2086, 2087, 2089, 2090, 2091, 2092, 2093, 2385, 2387,
  2388, 3970, 3971, 3974, 3975, 4957, 4958, 4959, 6109, 6458, 6679, 6773, 6774, 6775,
  6776, 6777, 6778, 6779, 6780, 7019, 7021, 7022, 7023, 7024, 7025, 7026, 7027, 7376,
  7377, 7378, 7386, 7387, 7392, 7616, 7617, 7619, 7620, 7621, 7622, 7623, 7624, 7625,
  7627, 7628, 7633, 7634, 7635, 7636, 7637, 7638, 7639, 7640, 7641, 7642, 7643, 7644,
  7645, 7646, 7647, 7648, 7649, 7650, 7651, 7652, 7653, 7654, 7678, 8400, 8401, 8404,
  8405, 8406, 8407, 8411, 8412, 8417, 8423, 8425, 8432, 11503, 11504, 11505, 11744,
  11745, 11746, 11747, 11748, 11749, 11750, 11751, 11752, 11753, 11754, 11755, 11756,
  11757, 11758, 11759, 11760, 11761, 11762, 11763, 11764, 11765, 11766, 11767, 11768,
  11769, 11770, 11771, 11772, 11773, 11774, 11775, 42607, 42620, 42621, 42736, 42737,
  43232, 43233, 43234, 43235, 43236, 43237, 43238, 43239, 43240, 43241, 43242, 43243,
  43244, 43245, 43246, 43247, 43248, 43249, 43696, 43698, 43699, 43703, 43704, 43710,
  43711, 43713, 65056, 65057, 65058, 65059, 65060, 65061, 65062, 68111, 68152, 119173,
  119174, 119175, 119176, 119177, 119210, 119211, 119212, 119213, 119362, 119363, 119364,
]);

export function isKittyCombiningDiacritic(cp: number): boolean {
  return KITTY_COMBINING_DIACRITICS.has(cp);
}

/**
 * Given `index` pointing at `U+10EEEE` in `input`, returns the UTF-16 index
 * immediately after `U+10EEEE` and up to 3 trailing Kitty combining diacritics.
 */
export function consumeKittyPlaceholder(input: string, index: number): number {
  const first = input.codePointAt(index);
  if (first !== KITTY_VIRTUAL_PLACEHOLDER) return index;
  let i = index + (first > 0xffff ? 2 : 1);
  let consumed = 0;
  while (consumed < 3 && i < input.length) {
    const next = input.codePointAt(i);
    if (next === undefined || !KITTY_COMBINING_DIACRITICS.has(next)) break;
    i += next > 0xffff ? 2 : 1;
    consumed += 1;
  }
  return i;
}

/**
 * Replaces every Kitty `U+10EEEE` placeholder (+ up to 3 trailing Kitty diacritics)
 * with `replacement` (default `""`). Fast-paths strings containing no `U+10EEEE`.
 */
export function stripKittyPlaceholders(input: string, replacement = ""): string {
  if (!input.includes(KITTY_VIRTUAL_PLACEHOLDER_CHAR)) return input;
  let out = "";
  let i = 0;
  while (i < input.length) {
    const hit = input.indexOf(KITTY_VIRTUAL_PLACEHOLDER_CHAR, i);
    if (hit < 0) {
      out += input.slice(i);
      break;
    }
    if (hit > i) out += input.slice(i, hit);
    if (replacement) out += replacement;
    i = consumeKittyPlaceholder(input, hit);
  }
  return out;
}
