import type { ReactNode } from "react";
import { ScrollView, StyleSheet, View, type TextStyle, type ViewStyle } from "react-native";

/** Unicode Word Joiner inserted around numeric decimal dots and `%` signs for display-only wrap safety. */
export const NUMERIC_WRAP_WORD_JOINER = "\u2060";
/** Minimum width (dp) of any rendered mobile Markdown table column to prevent 1-char vertical collapse. */
export const MD_TABLE_COL_MIN_WIDTH = 68;
/** Maximum estimated width (dp) of a single mobile Markdown table column before internal wrapping. */
export const MD_TABLE_COL_MAX_WIDTH = 240;
/** Horizontal padding + border breathing room (dp) added to estimated column text width. */
export const MD_TABLE_CELL_HORIZONTAL_ALLOWANCE = 24;
/** Estimated dp width per ASCII visual unit inside mobile table cells. */
export const MD_TABLE_ASCII_UNIT_DP = 8.2;
/** Relative visual width weight of CJK / full-width glyphs compared to ASCII characters. */
export const MD_TABLE_CJK_UNIT_WEIGHT = 1.9;
/** Default border width (dp) for crisp Light/Dark mobile Markdown table gridlines. */
export const MD_TABLE_BORDER_WIDTH = 1;
/** Shared tabular-numerals style applied to numeric cells in mobile Markdown tables. */
export const TABULAR_NUMS_TEXT_STYLE: TextStyle = { fontVariant: ["tabular-nums"] };

const DECIMAL_DOT_BETWEEN_DIGITS_RE = /(?<=\d)\.(?=\d)/g;
const DIGIT_BEFORE_PERCENT_RE = /(?<=\d)(?=%)/g;
/** Tokens skipped by `preventNumericDecimalWrap` so URLs, paths, IPv4s, and letter-prefixed versions stay 100% raw. */
const PROTECTED_NON_PROSE_TOKEN_RE =
  /(https?:\/\/\S+|file:\/\/\S+|\S*\/\S+|\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b|\b[A-Za-z][A-Za-z0-9_-]*\d+(?:\.\d+)+\b)/g;
const CJK_OR_FULLWIDTH_RE = /[\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/;
const NUMERIC_CELL_VALUE_RE =
  /^[+-]?(?:[$€£¥₹])?\s*\d[\d,]*(?:\.\d+)?(?:\s*(?:%|ms|s|us|ns|kb|mb|gb|tb|k|m|b|x|倍|次|行|条|个|项))?$/i;

export interface MdTableAstNode {
  key: string;
  type?: string;
  index?: number;
  content?: string;
  children?: MdTableAstNode[];
}
export interface MdTableColumnSpec { width: number; minWidth: number; maxWidth: number; isNumeric: boolean; }
export interface MdTableLayoutSpec { columns: readonly MdTableColumnSpec[]; totalWidth: number; bodyRowCount: number; }
type StyleMap = Record<string, object>;
const tableLayoutCache = new WeakMap<MdTableAstNode, MdTableLayoutSpec>();

function protectNumericSegment(segment: string): string {
  if (!segment) return segment;
  const hasDot = segment.includes(".");
  const hasPct = segment.includes("%");
  if (!hasDot && !hasPct) return segment;
  let out = hasDot ? segment.replace(DECIMAL_DOT_BETWEEN_DIGITS_RE, `${NUMERIC_WRAP_WORD_JOINER}.${NUMERIC_WRAP_WORD_JOINER}`) : segment;
  if (hasPct) out = out.replace(DIGIT_BEFORE_PERCENT_RE, NUMERIC_WRAP_WORD_JOINER);
  return out;
}

/**
 * Pure display-only helper preventing decimal numbers (`38.2%`, `78.7%`, `0.0%`, `1.2.3`)
 * from breaking mid-number at `.` or before `%` in mobile prose & numeric inline code nodes.
 * Preserves URLs, file paths, IPv4 addresses, and letter-prefixed versions (`v0.3.46`) untouched.
 * Never apply to fenced code blocks, links, or clipboard copy payloads.
 */
export function preventNumericDecimalWrap(text: string): string {
  if (!text) return text;
  if (!text.includes(".") && !text.includes("%")) return text;
  const parts = text.split(PROTECTED_NON_PROSE_TOKEN_RE);
  if (parts.length === 1) return protectNumericSegment(text);
  return parts.map((part, idx) => (idx % 2 === 1 ? part : protectNumericSegment(part))).join("");
}

/** True when a trimmed cell string represents a numeric/percentage/metric value suitable for `tabular-nums`. */
export function isNumericTableValue(raw: string): boolean {
  const clean = raw.replaceAll(NUMERIC_WRAP_WORD_JOINER, "").trim();
  return clean.length > 0 && NUMERIC_CELL_VALUE_RE.test(clean);
}

function extractNodePlainText(node: MdTableAstNode | undefined): string {
  if (!node) return "";
  let out = typeof node.content === "string" ? node.content : "";
  for (const ch of node.children ?? []) out += extractNodePlainText(ch);
  return out;
}

function estimateVisualUnits(raw: string): number {
  const clean = raw.replaceAll(NUMERIC_WRAP_WORD_JOINER, "").replace(/\s+/g, " ").trim();
  let units = 0;
  for (const ch of clean) units += CJK_OR_FULLWIDTH_RE.test(ch) ? MD_TABLE_CJK_UNIT_WEIGHT : 1;
  return units;
}

/** Estimates deterministic per-column widths and numeric flags from a parsed Markdown `table` AST node. */
export function computeTableColumnLayout(tableNode: MdTableAstNode | undefined): MdTableLayoutSpec {
  if (!tableNode) return { columns: [], totalWidth: 0, bodyRowCount: 0 };
  const cached = tableLayoutCache.get(tableNode);
  if (cached) return cached;
  const maxUnitsByCol: number[] = [];
  const bodyNonEmptyByCol: number[] = [];
  const bodyNumericByCol: number[] = [];
  let bodyRowCount = 0;
  for (const section of tableNode.children ?? []) {
    const isBody = section.type === "tbody";
    const rows = (section.children ?? []).filter((r) => r.type === "tr");
    if (isBody) bodyRowCount += rows.length;
    for (const row of rows) {
      const cells = (row.children ?? []).filter((c) => c.type === "th" || c.type === "td");
      for (let col = 0; col < cells.length; col += 1) {
        const text = extractNodePlainText(cells[col]).trim();
        maxUnitsByCol[col] = Math.max(maxUnitsByCol[col] ?? 0, estimateVisualUnits(text));
        if (isBody && text.length > 0) {
          bodyNonEmptyByCol[col] = (bodyNonEmptyByCol[col] ?? 0) + 1;
          if (isNumericTableValue(text)) bodyNumericByCol[col] = (bodyNumericByCol[col] ?? 0) + 1;
        }
      }
    }
  }
  const columns: MdTableColumnSpec[] = maxUnitsByCol.map((units, idx) => {
    const raw = Math.ceil(units * MD_TABLE_ASCII_UNIT_DP) + MD_TABLE_CELL_HORIZONTAL_ALLOWANCE;
    const width = Math.max(MD_TABLE_COL_MIN_WIDTH, Math.min(MD_TABLE_COL_MAX_WIDTH, raw));
    const nonEmpty = bodyNonEmptyByCol[idx] ?? 0;
    return { width, minWidth: width, maxWidth: MD_TABLE_COL_MAX_WIDTH, isNumeric: nonEmpty > 0 && (bodyNumericByCol[idx] ?? 0) === nonEmpty };
  });
  const spec: MdTableLayoutSpec = { columns, totalWidth: columns.reduce((s, c) => s + c.width, 0), bodyRowCount };
  tableLayoutCache.set(tableNode, spec);
  return spec;
}

function findAncestor(parent: readonly MdTableAstNode[] | undefined, type: string): MdTableAstNode | undefined {
  return Array.isArray(parent) ? parent.find((n) => n?.type === type) : undefined;
}

/** True when an inline text/code node sits inside a numeric `td` cell so `tabular-nums` should apply. */
export function isNumericTableCellContext(parent: readonly MdTableAstNode[] | undefined, leafText: string): boolean {
  const td = findAncestor(parent, "td");
  if (!td) return false;
  if (isNumericTableValue(leafText)) return true;
  const table = findAncestor(parent, "table");
  return Boolean(table && typeof td.index === "number" && computeTableColumnLayout(table).columns[td.index]?.isNumeric);
}

function pickTableColors(styles: StyleMap): { borderColor: string; cellBorderColor: string; headerBg: string; bodyBg?: string; borderRadius: number } {
  const tableStyle = StyleSheet.flatten(styles.table) as ViewStyle | undefined;
  const theadStyle = StyleSheet.flatten(styles.thead) as ViewStyle | undefined;
  const thStyle = StyleSheet.flatten(styles.th) as ViewStyle | undefined;
  const tdStyle = StyleSheet.flatten(styles.td) as ViewStyle | undefined;
  const borderColor = String(tableStyle?.borderColor ?? tdStyle?.borderColor ?? "#D4D4D8");
  const cellBorderColor = String(thStyle?.borderRightColor ?? tdStyle?.borderRightColor ?? borderColor);
  const headerBg = String(
    theadStyle?.backgroundColor ?? thStyle?.backgroundColor ?? (StyleSheet.flatten(styles.blockquote) as ViewStyle | undefined)?.backgroundColor ?? "rgba(128,128,128,0.10)",
  );
  const bodyBg = (tableStyle?.backgroundColor ?? (StyleSheet.flatten(styles.tbody) as ViewStyle | undefined)?.backgroundColor) as string | undefined;
  const borderRadius = typeof tableStyle?.borderRadius === "number" ? tableStyle.borderRadius : 10;
  return { borderColor, cellBorderColor, headerBg, bodyBg, borderRadius };
}

/** Horizontally scrollable wide-table container for mobile Markdown (`RULES.table`). */
export function MdTableBlock({ node, children, styles }: { node: MdTableAstNode; children: ReactNode; styles: StyleMap }) {
  const layout = computeTableColumnLayout(node);
  const { borderColor, bodyBg, borderRadius } = pickTableColors(styles);
  return (
    <ScrollView horizontal nestedScrollEnabled showsHorizontalScrollIndicator testID="md-table-scroll" style={{ marginVertical: 8 }}>
      <View
        testID="md-table-container"
        style={{
          width: layout.totalWidth > 0 ? layout.totalWidth : undefined,
          alignSelf: "flex-start",
          borderWidth: MD_TABLE_BORDER_WIDTH,
          borderColor,
          borderRadius,
          overflow: "hidden",
          ...(bodyBg ? { backgroundColor: bodyBg } : {}),
        }}
      >
        {children}
      </View>
    </ScrollView>
  );
}

/** Styled table header wrapper (`RULES.thead`) with distinct Light/Dark surface contrast. */
export function MdTableHead({ children, styles }: { children: ReactNode; styles: StyleMap }) {
  return <View testID="md-table-head" style={{ backgroundColor: pickTableColors(styles).headerBg }}>{children}</View>;
}

/** Table body wrapper (`RULES.tbody`). */
export function MdTableBody({ children }: { children: ReactNode }) {
  return <View testID="md-table-body">{children}</View>;
}

/** Table row (`RULES.tr`) with hairline horizontal separators matching desktop Light/Dark parity. */
export function MdTableRow({ node, parent, children, styles }: { node: MdTableAstNode; parent: readonly MdTableAstNode[] | undefined; children: ReactNode; styles: StyleMap }) {
  const inHead = Boolean(findAncestor(parent, "thead"));
  const layout = computeTableColumnLayout(findAncestor(parent, "table"));
  const isLastBodyRow = !inHead && typeof node.index === "number" && node.index === layout.bodyRowCount - 1;
  return (
    <View
      testID={inHead ? "md-table-header-row" : "md-table-row"}
      style={{ flexDirection: "row", alignItems: "stretch", borderBottomWidth: isLastBodyRow ? 0 : MD_TABLE_BORDER_WIDTH, borderBottomColor: pickTableColors(styles).borderColor }}
    >
      {children}
    </View>
  );
}

/** Table header or body cell (`RULES.th` / `RULES.td`) with content-estimated width bounds and tabular numbers. */
export function MdTableCell({ node, parent, isHeader, children, styles }: { node: MdTableAstNode; parent: readonly MdTableAstNode[] | undefined; isHeader: boolean; children: ReactNode; styles: StyleMap }) {
  const layout = computeTableColumnLayout(findAncestor(parent, "table"));
  const colIndex = typeof node.index === "number" ? node.index : 0;
  const colSpec = layout.columns[colIndex];
  const isLastCol = layout.columns.length > 0 && colIndex === layout.columns.length - 1;
  const numericCell = !isHeader && (Boolean(colSpec?.isNumeric) || isNumericTableValue(extractNodePlainText(node)));
  return (
    <View
      testID={isHeader ? `md-table-th-${colIndex}` : `md-table-td-${colIndex}`}
      style={{
        width: colSpec?.width ?? MD_TABLE_COL_MIN_WIDTH,
        minWidth: colSpec?.minWidth ?? MD_TABLE_COL_MIN_WIDTH,
        maxWidth: colSpec?.maxWidth ?? MD_TABLE_COL_MAX_WIDTH,
        flexGrow: 0,
        flexShrink: 0,
        paddingHorizontal: 10,
        paddingVertical: isHeader ? 8 : 7,
        borderRightWidth: isLastCol ? 0 : MD_TABLE_BORDER_WIDTH,
        borderRightColor: pickTableColors(styles).cellBorderColor,
        justifyContent: "center",
        alignItems: numericCell ? "flex-end" : "flex-start",
      }}
    >
      {children}
    </View>
  );
}

/** Returns AstRenderer rule overrides for `table`, `thead`, `tbody`, `tr`, `th`, and `td`. */
export function createMdTableRules() {
  return {
    table: (node: MdTableAstNode, children: ReactNode, _parent: unknown, styles: StyleMap) => (
      <MdTableBlock key={node.key} node={node} styles={styles}>{children}</MdTableBlock>
    ),
    thead: (node: MdTableAstNode, children: ReactNode, _parent: unknown, styles: StyleMap) => (
      <MdTableHead key={node.key} styles={styles}>{children}</MdTableHead>
    ),
    tbody: (node: MdTableAstNode, children: ReactNode) => <MdTableBody key={node.key}>{children}</MdTableBody>,
    tr: (node: MdTableAstNode, children: ReactNode, parent: MdTableAstNode[], styles: StyleMap) => (
      <MdTableRow key={node.key} node={node} parent={parent} styles={styles}>{children}</MdTableRow>
    ),
    th: (node: MdTableAstNode, children: ReactNode, parent: MdTableAstNode[], styles: StyleMap) => (
      <MdTableCell key={node.key} node={node} parent={parent} isHeader styles={styles}>{children}</MdTableCell>
    ),
    td: (node: MdTableAstNode, children: ReactNode, parent: MdTableAstNode[], styles: StyleMap) => (
      <MdTableCell key={node.key} node={node} parent={parent} isHeader={false} styles={styles}>{children}</MdTableCell>
    ),
  };
}
