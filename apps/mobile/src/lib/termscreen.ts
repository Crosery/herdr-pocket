/**
 * What the terminal view shows, kept between paints so each paint costs only
 * what changed: lines keep an id while they scroll (React keys), and each
 * distinct line is parsed once (its row object stays the same, so a memoized
 * row does not render again).
 */
import { applyRows, diffRows, type RowsChange, type TerminalRowsEvent } from "@herdr-pocket/protocol";
import { stripKittyPlaceholders } from "../../../../packages/protocol/src/kittyPlaceholders.ts";
import { parseAnsiLine, runColors, sgrKey, type KittyLineMeta, type Sgr, type TermColorTheme } from "./ansi";

export interface ShownRun {
  text: string;
  fg: string;
  bg?: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  /** Every character is double-width. */
  wide?: boolean;
}

export interface ShownRow {
  runs: ShownRun[];
  /** Width in cells. */
  cells: number;
  /** Nothing visible: no text and no background. */
  blank: boolean;
  /** Present when parsed from Kitty U+10EEEE virtual image placeholders. */
  kitty?: KittyLineMeta;
}

export interface TermCursor {
  /** 0-based row index within the visible row array. */
  row: number;
  /** 0-based column index in terminal cells. */
  col: number;
  visible: boolean;
}

export interface ScreenView {
  rows: { id: number; row: ShownRow }[];
  /** Widest row, in cells. */
  widest: number;
  cols?: number;
  height?: number;
  cursor: TermCursor | null;
}

interface Parsed {
  row: ShownRow;
  end: Sgr;
  endKey: string;
}

function parse(line: string, start: Sgr, theme?: TermColorTheme): Parsed {
  const { line: l, end } = parseAnsiLine(line, start);
  const runs = l.runs.map((r): ShownRun => {
    const c = runColors(r, theme);
    return { text: r.text, fg: c.fg, bg: c.bg, bold: r.bold || undefined, italic: r.italic || undefined, underline: r.underline || undefined, wide: r.wide };
  });
  return {
    row: {
      runs,
      cells: l.cells,
      blank: runs.every((r) => !r.text || (!r.text.trim() && !r.bg)),
      ...(l.kitty ? { kitty: l.kitty } : {}),
    },
    end,
    endKey: sgrKey(end),
  };
}

/** Distinct lines kept parsed: several screens' worth (history is at most 600 lines). */
const CACHE_LINES = 3000;

/** Parsed lines by theme, start style, and text. Two generations, so lines still on screen survive a turnover. */
class LineCache {
  private cur = new Map<string, Parsed>();
  private old = new Map<string, Parsed>();

  get(line: string, start: Sgr, startKey: string, theme?: TermColorTheme, themeKey = ""): Parsed {
    const prefix = themeKey ? (startKey ? `${themeKey}\u0001${startKey}` : themeKey) : startKey;
    const key = prefix ? `${prefix}\u0000${line}` : line;
    let hit = this.cur.get(key);
    if (hit) return hit;
    hit = this.old.get(key) ?? parse(line, start, theme);
    this.cur.set(key, hit);
    if (this.cur.size > CACHE_LINES) {
      this.old = this.cur;
      this.cur = new Map();
    }
    return hit;
  }
}

const ESCAPES =
  /\x1b\[[0-?]*[ -/]*(?:[@-~]|$)|\x1b[\]P_^][\s\S]*?(?:\x07|\x1b\\|$)|\x1b[()*+].?|\x1b[\s\S]?/g;

export class TermScreen {
  private lines: string[] = [];
  private ids: number[] = [];
  private nextId = 1;
  /** The rows stream's own lines (its events apply to these), null until its first event. */
  private stream: string[] | null = null;
  private seq = 0;
  /** `lines` are the stream's lines, so its next change applies to them directly. */
  private fromStream = false;
  private cache = new LineCache();
  private explicitCursor: TermCursor | null = null;
  cursor: TermCursor | null = null;
  cols?: number;
  height?: number;

  private readCursor(raw: unknown): TermCursor | null {
    if (!raw || typeof raw !== "object") return null;
    const c = raw as { row?: unknown; col?: unknown; x?: unknown; y?: unknown; visible?: unknown };
    const row = typeof c.row === "number" ? c.row : typeof c.y === "number" ? c.y : NaN;
    const col = typeof c.col === "number" ? c.col : typeof c.x === "number" ? c.x : NaN;
    if (!Number.isFinite(row) || !Number.isFinite(col)) return null;
    return {
      row: Math.max(0, Math.floor(row)),
      col: Math.max(0, Math.floor(col)),
      visible: c.visible !== false,
    };
  }

  /** A `terminal_rows` event. False when one was missed: subscribe again for a whole screen. */
  rows(e: TerminalRowsEvent): boolean {
    const whole = Array.isArray(e.lines);
    if (!whole && (this.stream === null || e.seq !== this.seq + 1)) return false;
    this.seq = e.seq;
    this.stream = applyRows(this.stream ?? [], e);
    this.change(this.fromStream && !whole ? e : diffRows(this.lines, this.stream));
    this.fromStream = true;
    this.size(e.cols, e.rows);
    const cur = this.readCursor((e as { cursor?: unknown }).cursor);
    if (cur) this.explicitCursor = cur;
    return true;
  }

  /** A whole screen: an older host's `terminal` event, or a `terminal.read` result. */
  screen(s: { ansi?: string; text?: string; cols?: number; rows?: number; cursor?: unknown }): void {
    this.restart();
    this.change(diffRows(this.lines, (s.ansi ?? s.text ?? "").split("\n")));
    this.size(s.cols, s.rows);
    this.explicitCursor = this.readCursor(s.cursor);
  }

  /** A new subscription: what it sends starts from a whole screen. */
  restart(): void {
    this.stream = null;
    this.seq = 0;
    this.fromStream = false;
    this.explicitCursor = null;
  }

  private size(cols?: number, rows?: number): void {
    if (cols) this.cols = cols;
    if (rows) this.height = rows;
  }

  /** Applies a change in its shift + set form; moved lines keep their ids. */
  private change(d: RowsChange): void {
    const shift = Math.max(0, d.shift ?? 0);
    this.lines = applyRows(this.lines, d);
    const ids = this.ids.slice(shift);
    while (ids.length < this.lines.length) ids.push(this.nextId++);
    ids.length = this.lines.length;
    this.ids = ids;
  }

  /** Rows to draw; trailing blank lines are left out, and Kitty-only image blocks collapse cleanly. */
  view(theme?: TermColorTheme): ScreenView {
    const themeKey = theme && (theme.bg || theme.fg) ? `${theme.bg ?? ""}/${theme.fg ?? ""}` : "";
    const rawRows: ScreenView["rows"] = [];
    let start: Sgr = {};
    let startKey = "";
    let widest = 0;
    let hasKittyOnly = false;
    for (let i = 0; i < this.lines.length; i++) {
      const p = this.cache.get(this.lines[i]!, start, startKey, theme, themeKey);
      rawRows.push({ id: this.ids[i]!, row: p.row });
      if (p.row.kitty?.only) hasKittyOnly = true;
      if (p.row.cells > widest) widest = p.row.cells;
      start = p.end;
      startKey = p.endKey;
    }
    const minRowsForCursor = this.explicitCursor?.visible ? Math.min(rawRows.length, this.explicitCursor.row + 1) : 0;
    while (rawRows.length > minRowsForCursor && rawRows[rawRows.length - 1]!.row.blank && !rawRows[rawRows.length - 1]!.row.kitty?.only) {
      rawRows.pop();
    }

    let rows = rawRows;
    let mappedCursorRow = this.explicitCursor?.row ?? 0;
    if (hasKittyOnly) {
      const collapsed: ScreenView["rows"] = [];
      widest = 0;
      const targetRawCursor = this.explicitCursor ? Math.max(0, this.explicitCursor.row) : -1;
      let cursorMapped = false;
      let i = 0;
      while (i < rawRows.length) {
        const entry = rawRows[i]!;
        if (entry.row.kitty?.only) {
          const groupColor = entry.row.kitty.color;
          let maxCols = entry.row.kitty.cols;
          let j = i + 1;
          while (j < rawRows.length && rawRows[j]!.row.kitty?.only && rawRows[j]!.row.kitty?.color === groupColor) {
            if (rawRows[j]!.row.kitty!.cols > maxCols) maxCols = rawRows[j]!.row.kitty!.cols;
            j += 1;
          }
          const runHeight = j - i;
          const outIdx = collapsed.length;
          if (targetRawCursor >= i && targetRawCursor < j) {
            mappedCursorRow = outIdx;
            cursorMapped = true;
          }
          const label = `\x1b[2m[终端图片 ${maxCols}×${runHeight} · 桌面端可查看]\x1b[0m`;
          const placeholderRow = this.cache.get(label, {}, "", theme, themeKey).row;
          collapsed.push({ id: entry.id, row: placeholderRow });
          if (placeholderRow.cells > widest) widest = placeholderRow.cells;
          i = j;
          continue;
        }
        if (targetRawCursor === i) {
          mappedCursorRow = collapsed.length;
          cursorMapped = true;
        }
        collapsed.push(entry);
        if (entry.row.cells > widest) widest = entry.row.cells;
        i += 1;
      }
      if (this.explicitCursor && !cursorMapped) {
        mappedCursorRow = Math.max(0, collapsed.length - 1);
      }
      rows = collapsed;
    }

    const cursor: TermCursor = this.explicitCursor
      ? {
          row: Math.min(Math.max(0, mappedCursorRow), Math.max(0, rows.length - 1)),
          col: Math.max(0, this.explicitCursor.col),
          visible: this.explicitCursor.visible,
        }
      : rows.length > 0
        ? { row: rows.length - 1, col: rows[rows.length - 1]!.row.cells, visible: true }
        : { row: 0, col: 0, visible: true };
    this.cursor = cursor;
    return { rows, widest, cols: this.cols, height: this.height, cursor };
  }

  /** The screen as plain text, for copying. */
  plain(): string {
    return this.lines
      .map((l) =>
        stripKittyPlaceholders(l.replace(ESCAPES, ""), " ")
          .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "")
          .replace(/\s+$/, ""),
      )
      .join("\n")
      .replace(/\s+$/, "");
  }
}
