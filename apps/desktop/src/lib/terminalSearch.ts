import type { TerminalBufferCellLike, TerminalBufferLike } from "./terminalLinks";
import { buildSafeSearchMatcher, type PaneFindOptions } from "./paneFind";

export interface TerminalSearchMatch {
  row0: number;
  col0: number;
  length: number;
}

const MAX_WRAPPED_SPAN = 12;
const MAX_TERMINAL_SEARCH_MATCHES = 5_000;

function readPhysicalLineCells(
  buf: TerminalBufferLike,
  row: number,
  reusable: TerminalBufferCellLike,
): { text: string; coords: Array<{ row: number; col: number; width: number }> } | null {
  const line = buf.getLine(row);
  if (!line) return null;
  let lastNonEmpty = -1;
  for (let x = line.length - 1; x >= 0; x--) {
    const c = line.getCell(x, reusable);
    if (c && c.getWidth() > 0 && c.getChars().length > 0) {
      lastNonEmpty = x;
      break;
    }
  }
  const maxCol = Math.min(line.length - 1, lastNonEmpty);
  let text = "";
  const coords: Array<{ row: number; col: number; width: number }> = [];
  for (let x = 0; x <= maxCol; x++) {
    const c = line.getCell(x, reusable);
    if (!c) continue;
    const w = c.getWidth();
    if (w === 0) continue;
    const chars = c.getChars() || " ";
    const cellWidth = Math.max(1, w);
    for (let k = 0; k < chars.length; k++) {
      text += chars[k]!;
      coords.push({ row, col: x, width: cellWidth });
    }
  }
  return { text, coords };
}

/**
 * Searches `buf` across soft-wrapped paragraphs for `query`, returning ordered matches
 * with exact cell coordinates `(row0, col0, length)` compatible with `xterm.select(...)`.
 */
export function searchTerminalBuffer(
  buf: TerminalBufferLike,
  query: string,
  cols = 80,
  opts?: Partial<PaneFindOptions>,
): TerminalSearchMatch[] {
  const clean = query;
  if (!clean) return [];
  const caseSensitive = Boolean(opts?.caseSensitive);
  const wholeWord = Boolean(opts?.wholeWord);
  const useRegex = Boolean(opts?.regex);
  const needsMatcher = wholeWord || useRegex;
  let compiledRegex: RegExp | null = null;
  if (needsMatcher) {
    const compiled = buildSafeSearchMatcher(clean, { caseSensitive, wholeWord, regex: useRegex });
    if (!compiled.regex) return [];
    compiledRegex = compiled.regex;
  }

  const lowerQuery = caseSensitive ? clean : clean.toLowerCase();
  const reusable = buf.getNullCell();
  const out: TerminalSearchMatch[] = [];

  let row = 0;
  while (row < buf.length && out.length < MAX_TERMINAL_SEARCH_MATCHES) {
    let paraText = "";
    const coords: Array<{ row: number; col: number; width: number }> = [];
    const first = readPhysicalLineCells(buf, row, reusable);
    if (first) {
      paraText += first.text;
      coords.push(...first.coords);
    }
    let nextRow = row + 1;
    let span = 0;
    while (nextRow < buf.length && span < MAX_WRAPPED_SPAN) {
      const nextLine = buf.getLine(nextRow);
      if (!nextLine || !nextLine.isWrapped) break;
      const chunk = readPhysicalLineCells(buf, nextRow, reusable);
      if (chunk) {
        paraText += chunk.text;
        coords.push(...chunk.coords);
      }
      nextRow += 1;
      span += 1;
    }

    if (paraText) {
      if (compiledRegex) {
        compiledRegex.lastIndex = 0;
        while (out.length < MAX_TERMINAL_SEARCH_MATCHES) {
          const m = compiledRegex.exec(paraText);
          if (!m) break;
          const matchLen = m[0].length;
          if (matchLen === 0) {
            compiledRegex.lastIndex += 1;
            if (compiledRegex.lastIndex > paraText.length) break;
            continue;
          }
          const hitIdx = m.index;
          const endIdx = hitIdx + matchLen - 1;
          const startCell = coords[hitIdx];
          const endCell = coords[endIdx];
          if (startCell && endCell) {
            const cellSpan =
              (endCell.row - startCell.row) * Math.max(1, cols) +
              (endCell.col + endCell.width - startCell.col);
            out.push({
              row0: startCell.row,
              col0: startCell.col,
              length: Math.max(1, cellSpan),
            });
          }
        }
      } else if (caseSensitive) {
        let from = 0;
        while (from <= paraText.length - clean.length && out.length < MAX_TERMINAL_SEARCH_MATCHES) {
          const hitIdx = paraText.indexOf(clean, from);
          if (hitIdx < 0) break;
          const endIdx = hitIdx + clean.length - 1;
          const startCell = coords[hitIdx];
          const endCell = coords[endIdx];
          if (startCell && endCell) {
            const cellSpan =
              (endCell.row - startCell.row) * Math.max(1, cols) +
              (endCell.col + endCell.width - startCell.col);
            out.push({
              row0: startCell.row,
              col0: startCell.col,
              length: Math.max(1, cellSpan),
            });
          }
          from = hitIdx + Math.max(1, clean.length);
        }
      } else {
        const lowerPara = paraText.toLowerCase();
        let searchCoords = coords;
        if (lowerPara.length !== paraText.length) {
          const mapped: Array<{ row: number; col: number; width: number }> = [];
          for (let i = 0; i < paraText.length; ) {
            const code = paraText.charCodeAt(i);
            const step =
              code >= 0xd800 &&
              code <= 0xdbff &&
              i + 1 < paraText.length &&
              paraText.charCodeAt(i + 1) >= 0xdc00 &&
              paraText.charCodeAt(i + 1) <= 0xdfff
                ? 2
                : 1;
            const lowerLen = paraText.slice(i, i + step).toLowerCase().length;
            const cell = coords[i]!;
            for (let k = 0; k < lowerLen; k++) {
              mapped.push(cell);
            }
            i += step;
          }
          searchCoords = mapped;
        }
        let from = 0;
        while (from <= lowerPara.length - lowerQuery.length && out.length < MAX_TERMINAL_SEARCH_MATCHES) {
          const hitIdx = lowerPara.indexOf(lowerQuery, from);
          if (hitIdx < 0) break;
          const endIdx = hitIdx + lowerQuery.length - 1;
          const startCell = searchCoords[hitIdx];
          const endCell = searchCoords[endIdx];
          if (startCell && endCell) {
            const cellSpan =
              (endCell.row - startCell.row) * Math.max(1, cols) +
              (endCell.col + endCell.width - startCell.col);
            out.push({
              row0: startCell.row,
              col0: startCell.col,
              length: Math.max(1, cellSpan),
            });
          }
          from = hitIdx + Math.max(1, lowerQuery.length);
        }
      }
    }

    row = nextRow;
  }

  return out;
}
