/**
 * Desktop-parity rich preview renderers for Mobile (`apps/mobile` iOS & Android):
 * - `MobileDataGrid` (virtualized CSV / TSV / PSV / JSONL / XLSX / XLS / ODS spreadsheet viewer)
 * - `MobileDocViewer` (DOCX / ODT / RTF / DOC / previewHtml structured document viewer)
 * - `MobileSlideViewer` (PPTX presentation viewer with scroll & single-slide pager modes)
 * - `MobileInteractiveImageStage` (pinch / double-tap / pan / rotate / swipe / checkerboard image canvas)
 * - `MobilePdfPreviewCard` (PDF page count + direct LAN / native QuickLook / system viewer card)
 * - `MobileSvgViewer` (native `SvgXml` vector preview with zoom & checkerboard)
 * - `MobileHtmlPreviewView` (offline native HTML preview + text fallback)
 */
import { Component, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useState, type ReactNode } from "react";
import {
  Image,
  Linking,
  PanResponder,
  Pressable,
  ScrollView,
  TextInput,
  View,
  useWindowDimensions,
  type GestureResponderEvent,
  type LayoutChangeEvent,
} from "react-native";
import { requireNativeView } from "expo";
import { MarkdownWebContext } from "./MarkdownWebLinks";
import { resolveMobileRemoteLink } from "../lib/mobileRemoteLinkRouter";
import { PocketNative } from "../../modules/pocket-native";
import { prepareMobileHtml, resolveMobileHtmlImages, mobileHtmlFallback, type HtmlImageResolver } from "../lib/mobileHtmlPreview";
import { FlashList, type ListRenderItem } from "@shopify/flash-list";
import { Text } from "react-native-paper";
import * as Clipboard from "expo-clipboard";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import Svg, { Rect, SvgXml } from "react-native-svg";
import type { FileFullLoadProgress } from "../lib/fileFullLoad";
import {
  MOBILE_LIGHTBOX_FIT_ZOOM,
  MOBILE_LIGHTBOX_ZOOM_EPSILON,
  canLightboxPan,
  clampLightboxPan,
  clampLightboxZoom,
  computeFittedImageBox,
  formatLightboxZoomPercent,
  formatMobileByteSize,
  isLightboxSize,
  normalizeRotationDeg,
  parseHtmlToDocBlocks,
  stepLightboxZoom,
  toggleLightboxDoubleTapScale,
  zoomLightboxAt,
  type DocBlock,
  type DocPreviewData,
  type DocRun,
  type LightboxPoint,
  type LightboxSize,
  type LightboxViewState,
  type SlidePreviewData,
  type TablePreviewData,
} from "../lib/filePreview";
import { usePalette } from "../theme/theme";
import { fonts, radius, space, type Palette } from "../theme/tokens";
import { MobileTableScrollHint } from "./MobileFilePreviewChrome";
import { PocketButton, PocketSpinner } from "./pocket";

// ---------------------------------------------------------------------------
// Named Layout & Touch Gesture Constants
// ---------------------------------------------------------------------------

const GRID_ROW_INDEX_WIDTH = 44;
const GRID_MIN_COL_WIDTH = 92;
const GRID_MAX_COL_WIDTH = 240;
const GRID_COL_SAMPLE_ROWS = 60;
const GRID_ROW_HEIGHT = 36;
const CHECKER_TILE_SIZE = 20;
const CHECKER_MAX_TILES_PER_AXIS = 28;
const DOUBLE_TAP_WINDOW_MS = 280;
const DOUBLE_TAP_MAX_DRIFT_PX = 36;
const DRAG_ACTIVATE_PX = 4;
const SWIPE_NAV_THRESHOLD_PX = 56;
const SWIPE_HORIZONTAL_BIAS = 1.35;
const SVG_MIN_ZOOM = 0.5;
const SVG_MAX_ZOOM = 4;
const SVG_ZOOM_STEP = 0.25;
const SAFE_LINK_SCHEME_RE = /^(?:mailto|tel):/i;

// ---------------------------------------------------------------------------
// Shared Checkerboard Backdrop (Cross-platform iOS + Android SVG tiles)
// ---------------------------------------------------------------------------

const CheckerboardBackdrop = memo(function CheckerboardBackdrop({
  width,
  height,
  dark,
}: {
  width: number;
  height: number;
  dark: boolean;
}) {
  const safeW = Math.max(1, Math.round(width));
  const safeH = Math.max(1, Math.round(height));
  const tile = Math.max(
    CHECKER_TILE_SIZE,
    Math.ceil(Math.max(safeW, safeH) / CHECKER_MAX_TILES_PER_AXIS),
  );
  const cols = Math.ceil(safeW / tile);
  const rows = Math.ceil(safeH / tile);
  const baseFill = dark ? "#1C1E26" : "#F3F4F6";
  const altFill = dark ? "#282B36" : "#E1E4E8";

  const rects: Array<{ key: string; x: number; y: number }> = [];
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      if ((r + c) % 2 === 1) {
        rects.push({ key: `${r}:${c}`, x: c * tile, y: r * tile });
      }
    }
  }

  return (
    <View pointerEvents="none" style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, overflow: "hidden" }}>
      <Svg width={safeW} height={safeH}>
        <Rect x={0} y={0} width={safeW} height={safeH} fill={baseFill} />
        {rects.map((item) => (
          <Rect key={item.key} x={item.x} y={item.y} width={tile} height={tile} fill={altFill} />
        ))}
      </Svg>
    </View>
  );
});

// ---------------------------------------------------------------------------
// 1. MobileDataGrid (CSV / TSV / PSV / JSONL / XLSX / XLS / ODS)
// ---------------------------------------------------------------------------

function estimateMobileColWidth(colName: string, rows: string[][], colIdx: number): number {
  let maxChars = colName.length;
  const sampleLimit = Math.min(rows.length, GRID_COL_SAMPLE_ROWS);
  for (let r = 0; r < sampleLimit; r += 1) {
    const val = rows[r]?.[colIdx];
    if (val && val.length > maxChars) maxChars = Math.min(val.length, 32);
  }
  return Math.max(GRID_MIN_COL_WIDTH, Math.min(GRID_MAX_COL_WIDTH, Math.round(maxChars * 8 + 26)));
}

interface GridRowItem {
  rowIndex: number;
  cells: string[];
}

interface GridRowExtra {
  colWidths: number[];
  colCount: number;
  selectedRow: number | null;
  selectedCol: number | null;
  onSelectCell: (rowIndex: number, colIndex: number, text: string) => void;
  p: Palette;
}

const MobileDataGridRow = memo(function MobileDataGridRow({
  item,
  extra,
}: {
  item: GridRowItem;
  extra: GridRowExtra;
}) {
  const { p, colWidths, colCount, selectedRow, selectedCol, onSelectCell } = extra;
  const stripeBg = item.rowIndex % 2 === 1 ? p.surface2 : p.surface;

  return (
    <View
      style={{
        flexDirection: "row",
        minHeight: GRID_ROW_HEIGHT,
        backgroundColor: stripeBg,
        borderBottomWidth: 1,
        borderBottomColor: p.divider,
      }}
    >
      <View
        style={{
          width: GRID_ROW_INDEX_WIDTH,
          justifyContent: "center",
          alignItems: "flex-end",
          paddingRight: 8,
          borderRightWidth: 1,
          borderRightColor: p.divider,
          backgroundColor: p.surface2,
        }}
      >
        <Text style={{ color: p.faint, fontFamily: fonts.mono, fontSize: 11 }}>{item.rowIndex + 1}</Text>
      </View>
      {Array.from({ length: colCount }, (_, ci) => {
        const val = item.cells[ci] ?? "";
        const isSelected = selectedRow === item.rowIndex && selectedCol === ci;
        return (
          <Pressable
            key={ci}
            accessibilityRole="button"
            accessibilityLabel={`第 ${item.rowIndex + 1} 行第 ${ci + 1} 列：${val || "空"}`}
            onPress={() => onSelectCell(item.rowIndex, ci, val)}
            style={{
              width: colWidths[ci] ?? GRID_MIN_COL_WIDTH,
              justifyContent: "center",
              paddingHorizontal: 9,
              paddingVertical: 6,
              borderRightWidth: 1,
              borderRightColor: p.divider,
              backgroundColor: isSelected ? p.accentContainer : "transparent",
            }}
          >
            <Text
              numberOfLines={1}
              style={{
                color: isSelected ? p.accentText : p.ink,
                fontFamily: fonts.body,
                fontSize: 12.5,
              }}
            >
              {val}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
});

export function MobileDataGrid({
  data,
  onCopyNotice,
}: {
  data: TablePreviewData;
  onCopyNotice?: (msg: string) => void;
}) {
  const p = usePalette();
  const { width: screenWidth } = useWindowDimensions();
  const [sheetIdx, setSheetIdx] = useState(0);
  const [query, setQuery] = useState("");
  const [sortState, setSortState] = useState<{ col: number; dir: "asc" | "desc" } | null>(null);
  const [selectedCell, setSelectedCell] = useState<{ row: number; col: number; text: string } | null>(null);

  const safeIdx = sheetIdx < data.sheets.length ? sheetIdx : 0;
  const sheet = data.sheets[safeIdx] ?? { name: "Sheet1", columns: ["列 1"], rows: [] };

  useEffect(() => {
    setSheetIdx(0);
    setQuery("");
    setSortState(null);
    setSelectedCell(null);
  }, [data]);

  useEffect(() => {
    setSortState(null);
    setSelectedCell(null);
  }, [safeIdx]);

  const colWidths = useMemo(
    () => sheet.columns.map((col, ci) => estimateMobileColWidth(col, sheet.rows, ci)),
    [sheet.columns, sheet.rows],
  );
  const totalWidth = useMemo(
    () => Math.max(screenWidth, GRID_ROW_INDEX_WIDTH + colWidths.reduce((acc, w) => acc + w, 0)),
    [colWidths, screenWidth],
  );

  const filteredItems = useMemo<GridRowItem[]>(() => {
    const q = query.trim().toLowerCase();
    const base = !q
      ? sheet.rows
      : sheet.rows.filter((r) => r.some((cell) => cell.toLowerCase().includes(q)));
    const ordered = !sortState
      ? base
      : [...base].sort((a, b) => {
          const av = a[sortState.col] ?? "";
          const bv = b[sortState.col] ?? "";
          if (av === bv) return 0;
          if (av === "") return 1;
          if (bv === "") return -1;
          const mult = sortState.dir === "asc" ? 1 : -1;
          const an = Number(av);
          const bn = Number(bv);
          if (Number.isFinite(an) && Number.isFinite(bn)) return (an - bn) * mult;
          return av.localeCompare(bv, "zh-CN", { numeric: true, sensitivity: "base" }) * mult;
        });
    return ordered.map((cells, rowIndex) => ({ rowIndex, cells }));
  }, [query, sheet.rows, sortState]);

  const toggleSort = useCallback((colIdx: number) => {
    setSortState((prev) => {
      if (!prev || prev.col !== colIdx) return { col: colIdx, dir: "asc" };
      if (prev.dir === "asc") return { col: colIdx, dir: "desc" };
      return null;
    });
  }, []);

  const handleSelectCell = useCallback((row: number, col: number, text: string) => {
    setSelectedCell({ row, col, text });
  }, []);

  const rowExtra = useMemo<GridRowExtra>(
    () => ({
      colWidths,
      colCount: sheet.columns.length,
      selectedRow: selectedCell?.row ?? null,
      selectedCol: selectedCell?.col ?? null,
      onSelectCell: handleSelectCell,
      p,
    }),
    [colWidths, handleSelectCell, p, selectedCell?.col, selectedCell?.row, sheet.columns.length],
  );

  const renderRow: ListRenderItem<GridRowItem> = useCallback(
    ({ item }) => <MobileDataGridRow item={item} extra={rowExtra} />,
    [rowExtra],
  );

  return (
    <View style={{ flex: 1, minHeight: 0, backgroundColor: p.page }}>
      {/* Multi-sheet selector */}
      {data.sheets.length > 1 ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          style={{
            flexGrow: 0,
            borderBottomWidth: 1,
            borderBottomColor: p.divider,
            backgroundColor: p.surface2,
          }}
          contentContainerStyle={{ paddingHorizontal: space.md, paddingVertical: 6, gap: space.xs }}
        >
          {data.sheets.map((s, idx) => {
            const active = idx === safeIdx;
            return (
              <Pressable
                key={`${s.name}-${idx}`}
                accessibilityRole="tab"
                accessibilityState={{ selected: active }}
                onPress={() => setSheetIdx(idx)}
                style={{
                  paddingHorizontal: 10,
                  paddingVertical: 5,
                  borderRadius: radius.pill,
                  backgroundColor: active ? p.accentContainer : p.surface,
                  borderWidth: 1,
                  borderColor: active ? p.accentText : p.divider,
                }}
              >
                <Text
                  style={{
                    color: active ? p.accentText : p.muted,
                    fontFamily: active ? fonts.bodyBold : fonts.bodySemi,
                    fontSize: 12,
                  }}
                >
                  {s.name}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>
      ) : null}

      {/* Filter & stats bar */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: space.xs,
          paddingHorizontal: space.md,
          paddingVertical: 7,
          borderBottomWidth: 1,
          borderBottomColor: p.divider,
          backgroundColor: p.surface,
        }}
      >
        <View
          style={{
            flex: 1,
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            height: 34,
            paddingHorizontal: space.sm,
            borderRadius: radius.sm,
            backgroundColor: p.surface2,
            borderWidth: 1,
            borderColor: p.divider,
          }}
        >
          <MaterialCommunityIcons name="magnify" size={15} color={p.faint} />
          <TextInput
            value={query}
            onChangeText={setQuery}
            placeholder="筛选行内容…"
            placeholderTextColor={p.faint}
            autoCapitalize="none"
            autoCorrect={false}
            style={{
              flex: 1,
              color: p.ink,
              fontFamily: fonts.body,
              fontSize: 12.5,
              paddingVertical: 0,
            }}
          />
          {query ? (
            <Pressable accessibilityRole="button" accessibilityLabel="清空筛选" onPress={() => setQuery("")} hitSlop={6}>
              <MaterialCommunityIcons name="close-circle" size={14} color={p.faint} />
            </Pressable>
          ) : null}
        </View>
        <View
          style={{
            paddingHorizontal: 8,
            paddingVertical: 4,
            borderRadius: radius.pill,
            backgroundColor: p.surface2,
            borderWidth: 1,
            borderColor: p.divider,
          }}
        >
          <Text style={{ color: p.muted, fontFamily: fonts.mono, fontSize: 11 }}>
            {filteredItems.length === sheet.rows.length
              ? `${sheet.rows.length}×${sheet.columns.length}`
              : `${filteredItems.length}/${sheet.rows.length} 行`}
          </Text>
        </View>
        {data.truncated ? (
          <View
            style={{
              paddingHorizontal: 7,
              paddingVertical: 4,
              borderRadius: radius.pill,
              backgroundColor: p.warnContainer,
            }}
          >
            <Text style={{ color: p.warn, fontFamily: fonts.bodyBold, fontSize: 10.5 }}>已截断</Text>
          </View>
        ) : null}
      </View>

      {/* Wide table horizontal scroll hint */}
      {totalWidth > screenWidth ? <MobileTableScrollHint columnCount={sheet.columns.length} /> : null}

      {/* Horizontally scrollable grid with vertically virtualized FlashList */}
      <ScrollView horizontal showsHorizontalScrollIndicator style={{ flex: 1 }} contentContainerStyle={{ flexGrow: 1 }}>
        <View style={{ width: totalWidth, flex: 1, minHeight: 0 }}>
          {/* Sticky table header */}
          <View
            style={{
              flexDirection: "row",
              backgroundColor: p.surface2,
              borderBottomWidth: 1,
              borderBottomColor: p.divider,
              minHeight: GRID_ROW_HEIGHT,
            }}
          >
            <View
              style={{
                width: GRID_ROW_INDEX_WIDTH,
                justifyContent: "center",
                alignItems: "flex-end",
                paddingRight: 8,
                borderRightWidth: 1,
                borderRightColor: p.divider,
              }}
            >
              <Text style={{ color: p.faint, fontFamily: fonts.monoBold, fontSize: 11 }}>#</Text>
            </View>
            {sheet.columns.map((col, ci) => {
              const dir = sortState?.col === ci ? sortState.dir : null;
              return (
                <Pressable
                  key={ci}
                  accessibilityRole="button"
                  accessibilityLabel={`按列 ${col} 排序`}
                  onPress={() => toggleSort(ci)}
                  style={{
                    width: colWidths[ci] ?? GRID_MIN_COL_WIDTH,
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 4,
                    paddingHorizontal: 9,
                    paddingVertical: 7,
                    borderRightWidth: 1,
                    borderRightColor: p.divider,
                    backgroundColor: dir ? p.accentContainer : "transparent",
                  }}
                >
                  <Text
                    numberOfLines={1}
                    style={{
                      flex: 1,
                      color: dir ? p.accentText : p.ink,
                      fontFamily: fonts.bodyBold,
                      fontSize: 12,
                    }}
                  >
                    {col}
                  </Text>
                  <MaterialCommunityIcons
                    name={dir === "asc" ? "arrow-up" : dir === "desc" ? "arrow-down" : "swap-vertical"}
                    size={13}
                    color={dir ? p.accentText : p.faint}
                  />
                </Pressable>
              );
            })}
          </View>

          <View style={{ flex: 1, minHeight: 0 }}>
            {filteredItems.length === 0 ? (
              <View style={{ padding: space.xl, alignItems: "center" }}>
                <Text style={{ color: p.muted, fontSize: 13 }}>
                  {query ? "没有匹配的记录" : "表格暂无数据行"}
                </Text>
              </View>
            ) : (
              <FlashList
                data={filteredItems}
                keyExtractor={(item) => String(item.rowIndex)}
                renderItem={renderRow}
                extraData={rowExtra}
                keyboardShouldPersistTaps="handled"
              />
            )}
          </View>
        </View>
      </ScrollView>

      {/* Selected cell inspector bar */}
      {selectedCell ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: space.xs,
            paddingHorizontal: space.md,
            paddingVertical: 8,
            borderTopWidth: 1,
            borderTopColor: p.divider,
            backgroundColor: p.surface,
          }}
        >
          <View
            style={{
              paddingHorizontal: 7,
              paddingVertical: 3,
              borderRadius: radius.xs,
              backgroundColor: p.accentContainer,
            }}
          >
            <Text style={{ color: p.accentText, fontFamily: fonts.monoBold, fontSize: 11 }}>
              {`R${selectedCell.row + 1} · ${sheet.columns[selectedCell.col] || `C${selectedCell.col + 1}`}`}
            </Text>
          </View>
          <Text numberOfLines={2} selectable style={{ flex: 1, minWidth: 0, color: p.ink, fontFamily: fonts.mono, fontSize: 12 }}>
            {selectedCell.text || "（空）"}
          </Text>
          <PocketButton
            size="sm"
            variant="soft"
            icon="content-copy"
            onPress={() => {
              void Clipboard.setStringAsync(selectedCell.text).then(() => {
                onCopyNotice?.("已复制单元格内容");
              });
            }}
          >
            复制
          </PocketButton>
        </View>
      ) : null}
    </View>
  );
}

// ---------------------------------------------------------------------------
// 2. MobileDocViewer (DOCX / ODT / RTF / DOC / previewHtml)
// ---------------------------------------------------------------------------

function DocRunsText({
  runs,
  baseSize,
  baseLineHeight,
  baseWeight,
  align,
  p,
}: {
  runs: DocRun[];
  baseSize: number;
  baseLineHeight: number;
  baseWeight?: "400" | "600" | "700";
  align?: "left" | "center" | "right";
  p: Palette;
}) {
  const openRemote = useContext(MarkdownWebContext);
  if (runs.length === 0 || (runs.length === 1 && runs[0]!.text === "")) {
    return <View style={{ height: Math.round(baseLineHeight * 0.5) }} />;
  }
  return (
    <Text
      selectable
      style={{
        color: p.ink,
        fontFamily: baseWeight === "700" ? fonts.bodyBold : fonts.body,
        fontSize: baseSize,
        lineHeight: baseLineHeight,
        textAlign: align,
      }}
    >
      {runs.map((run, idx) => {
        const decoration =
          run.underline && run.strike
            ? ("underline line-through" as const)
            : run.underline
              ? ("underline" as const)
              : run.strike
                ? ("line-through" as const)
                : ("none" as const);
        const remote = run.href && resolveMobileRemoteLink(run.href).kind !== "other";
        const safeHref = run.href && (remote ? openRemote : SAFE_LINK_SCHEME_RE.test(run.href)) ? run.href : undefined;
        return (
          <Text
            key={idx}
            onPress={safeHref ? () => {
              if (remote) openRemote?.(safeHref);
              else void Linking.openURL(safeHref).catch(() => {});
            } : undefined}
            style={{
              fontFamily: run.code ? fonts.mono : run.bold ? fonts.bodyBold : undefined,
              fontWeight: run.bold ? "700" : undefined,
              fontStyle: run.italic ? "italic" : undefined,
              textDecorationLine: safeHref ? "underline" : decoration,
              color: safeHref ? p.accentText : run.color ?? (run.code ? p.accentText : undefined),
              backgroundColor: run.code ? p.surface3 : undefined,
            }}
          >
            {run.text}
          </Text>
        );
      })}
    </Text>
  );
}

export function MobileDocViewer({
  doc,
  previewHtml,
  fileName,
  formatLabel,
  onPreviewImage,
  onOpenExternal,
}: {
  doc?: DocPreviewData | null;
  previewHtml?: string;
  fileName: string;
  formatLabel?: string;
  onPreviewImage?: (uri: string, alt?: string) => void;
  onOpenExternal?: () => void;
}) {
  const p = usePalette();
  const openRemote = useContext(MarkdownWebContext);
  const resolvedDoc = useMemo<DocPreviewData | null>(() => {
    if (doc && doc.blocks.length > 0) return doc;
    if (previewHtml && previewHtml.trim().length > 0) return parseHtmlToDocBlocks(previewHtml);
    return doc ?? null;
  }, [doc, previewHtml]);

  return (
    <View style={{ flex: 1, minHeight: 0, backgroundColor: p.page }}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: space.xs,
          paddingHorizontal: space.md,
          paddingVertical: 7,
          borderBottomWidth: 1,
          borderBottomColor: p.divider,
          backgroundColor: p.surface2,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 1 }}>
          <MaterialCommunityIcons name="file-document-outline" size={15} color={p.accentText} />
          <Text style={{ color: p.ink, fontFamily: fonts.bodySemi, fontSize: 12 }}>
            {formatLabel || "文档预览"}
          </Text>
          {resolvedDoc ? (
            <View
              style={{
                paddingHorizontal: 7,
                paddingVertical: 2,
                borderRadius: radius.pill,
                backgroundColor: p.surface,
                borderWidth: 1,
                borderColor: p.divider,
              }}
            >
              <Text style={{ color: p.muted, fontFamily: fonts.mono, fontSize: 10.5 }}>
                {`${resolvedDoc.blocks.length} 块 · ${resolvedDoc.parseMs} ms`}
              </Text>
            </View>
          ) : null}
        </View>
        {onOpenExternal ? (
          <PocketButton size="sm" variant="soft" icon="open-in-new" onPress={onOpenExternal}>
            系统打开
          </PocketButton>
        ) : null}
      </View>

      {resolvedDoc && resolvedDoc.blocks.length > 0 ? (
        <ScrollView
          contentContainerStyle={{
            padding: space.md,
            paddingBottom: space.xxxl,
          }}
        >
          <View
            style={{
              backgroundColor: p.surface,
              borderRadius: radius.md,
              borderWidth: 1,
              borderColor: p.divider,
              padding: space.lg,
              gap: space.sm,
            }}
          >
            {resolvedDoc.blocks.map((block: DocBlock, bi: number) => {
              if (block.kind === "heading") {
                const headingSizes: Record<1 | 2 | 3 | 4 | 5 | 6, number> = {
                  1: 21,
                  2: 18.5,
                  3: 16.5,
                  4: 15,
                  5: 14,
                  6: 13.5,
                };
                const sz = headingSizes[block.level];
                return (
                  <View key={bi} style={{ marginTop: bi > 0 ? space.xs : 0 }}>
                    <DocRunsText
                      runs={block.runs}
                      baseSize={sz}
                      baseLineHeight={Math.round(sz * 1.45)}
                      baseWeight="700"
                      p={p}
                    />
                  </View>
                );
              }
              if (block.kind === "image") {
                if (resolveMobileRemoteLink(block.src).kind !== "other") return openRemote ?
                  <PocketButton key={bi} variant="soft" onPress={() => openRemote(block.src)}>在来源电脑查看图片</PocketButton> : null;
                return (
                  <Pressable
                    key={bi}
                    accessibilityRole="button"
                    accessibilityLabel={`全屏查看文档插图 ${block.alt || fileName}`}
                    onPress={() => onPreviewImage?.(block.src, block.alt || fileName)}
                    style={{
                      borderRadius: radius.sm,
                      overflow: "hidden",
                      borderWidth: 1,
                      borderColor: p.divider,
                      backgroundColor: p.surface2,
                      alignItems: "center",
                    }}
                  >
                    <Image source={{ uri: block.src }} resizeMode="contain" style={{ width: "100%", height: 220 }} />
                  </Pressable>
                );
              }
              if (block.kind === "table") {
                return (
                  <ScrollView
                    key={bi}
                    horizontal
                    showsHorizontalScrollIndicator
                    style={{
                      borderRadius: radius.sm,
                      borderWidth: 1,
                      borderColor: p.divider,
                    }}
                  >
                    <View>
                      {block.rows.map((row, ri) => (
                        <View
                          key={ri}
                          style={{
                            flexDirection: "row",
                            backgroundColor: ri === 0 ? p.surface2 : p.surface,
                            borderBottomWidth: ri < block.rows.length - 1 ? 1 : 0,
                            borderBottomColor: p.divider,
                          }}
                        >
                          {row.map((cell, ci) => (
                            <View
                              key={ci}
                              style={{
                                width: Math.max(110, (cell.colspan ?? 1) * 120),
                                paddingHorizontal: 10,
                                paddingVertical: 7,
                                borderRightWidth: ci < row.length - 1 ? 1 : 0,
                                borderRightColor: p.divider,
                              }}
                            >
                              <DocRunsText
                                runs={cell.runs}
                                baseSize={13}
                                baseLineHeight={19}
                                baseWeight={ri === 0 ? "700" : "400"}
                                p={p}
                              />
                            </View>
                          ))}
                        </View>
                      ))}
                    </View>
                  </ScrollView>
                );
              }
              if (block.listLevel !== undefined) {
                return (
                  <View
                    key={bi}
                    style={{
                      flexDirection: "row",
                      alignItems: "flex-start",
                      gap: 8,
                      paddingLeft: 8 + block.listLevel * 16,
                    }}
                  >
                    <Text style={{ color: p.accentText, fontFamily: fonts.bodyBold, fontSize: 14, lineHeight: 22 }}>
                      {block.ordered ? "•" : "•"}
                    </Text>
                    <View style={{ flex: 1, minWidth: 0 }}>
                      <DocRunsText runs={block.runs} baseSize={14.5} baseLineHeight={22} p={p} />
                    </View>
                  </View>
                );
              }
              return (
                <DocRunsText
                  key={bi}
                  runs={block.runs}
                  baseSize={14.5}
                  baseLineHeight={23}
                  align={block.align}
                  p={p}
                />
              );
            })}
          </View>
        </ScrollView>
      ) : (
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: space.xl, gap: space.md }}>
          <MaterialCommunityIcons name="file-document-alert-outline" size={36} color={p.faint} />
          <Text style={{ color: p.muted, fontSize: 13.5, textAlign: "center" }}>
            这篇文档暂无可提取的正文内容，可使用系统默认应用查看完整版式。
          </Text>
          {onOpenExternal ? (
            <PocketButton variant="primary" size="sm" icon="open-in-new" onPress={onOpenExternal}>
              用系统应用打开
            </PocketButton>
          ) : null}
        </View>
      )}
    </View>
  );
}

// ---------------------------------------------------------------------------
// 3. MobileSlideViewer (PPTX Presentations)
// ---------------------------------------------------------------------------

export function MobileSlideViewer({
  data,
  onPreviewImage,
  onOpenExternal,
}: {
  data: SlidePreviewData;
  onPreviewImage?: (uri: string, alt?: string) => void;
  onOpenExternal?: () => void;
}) {
  const openRemote = useContext(MarkdownWebContext);
  const p = usePalette();
  const [singleMode, setSingleMode] = useState(false);
  const [curSlide, setCurSlide] = useState(0);

  useEffect(() => {
    setCurSlide(0);
  }, [data]);

  const safeIdx = Math.min(curSlide, Math.max(0, data.slides.length - 1));
  const shown = singleMode ? data.slides.slice(safeIdx, safeIdx + 1) : data.slides;

  return (
    <View style={{ flex: 1, minHeight: 0, backgroundColor: p.page }}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: space.xs,
          paddingHorizontal: space.md,
          paddingVertical: 7,
          borderBottomWidth: 1,
          borderBottomColor: p.divider,
          backgroundColor: p.surface2,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <MaterialCommunityIcons name="presentation" size={15} color={p.accentText} />
          <Text style={{ color: p.ink, fontFamily: fonts.monoBold, fontSize: 12 }}>
            {`共 ${data.slides.length} 页`}
          </Text>
          <Text style={{ color: p.faint, fontFamily: fonts.mono, fontSize: 11 }}>{`${data.parseMs} ms`}</Text>
        </View>

        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <View
            style={{
              flexDirection: "row",
              borderRadius: radius.pill,
              backgroundColor: p.segmentedTrack,
              padding: 2,
            }}
          >
            {(
              [
                { id: false, label: "全部" },
                { id: true, label: "单页" },
              ] as const
            ).map((opt) => {
              const active = singleMode === opt.id;
              return (
                <Pressable
                  key={opt.label}
                  accessibilityRole="button"
                  accessibilityState={{ selected: active }}
                  onPress={() => setSingleMode(opt.id)}
                  style={{
                    paddingHorizontal: 10,
                    paddingVertical: 4,
                    borderRadius: radius.pill,
                    backgroundColor: active ? p.surface : "transparent",
                  }}
                >
                  <Text
                    style={{
                      color: active ? p.accentText : p.muted,
                      fontFamily: active ? fonts.bodyBold : fonts.bodySemi,
                      fontSize: 11.5,
                    }}
                  >
                    {opt.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
          {onOpenExternal ? (
            <PocketButton size="sm" variant="soft" icon="open-in-new" onPress={onOpenExternal}>
              系统打开
            </PocketButton>
          ) : null}
        </View>
      </View>

      {singleMode && data.slides.length > 1 ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "center",
            gap: space.md,
            paddingVertical: 7,
            borderBottomWidth: 1,
            borderBottomColor: p.divider,
            backgroundColor: p.surface,
          }}
        >
          <PocketButton
            size="sm"
            variant="soft"
            icon="chevron-left"
            disabled={safeIdx <= 0}
            onPress={() => setCurSlide((v) => Math.max(0, v - 1))}
          >
            上一页
          </PocketButton>
          <Text style={{ color: p.ink, fontFamily: fonts.monoBold, fontSize: 12.5 }}>
            {`${safeIdx + 1} / ${data.slides.length}`}
          </Text>
          <PocketButton
            size="sm"
            variant="soft"
            icon="chevron-right"
            disabled={safeIdx >= data.slides.length - 1}
            onPress={() => setCurSlide((v) => Math.min(data.slides.length - 1, v + 1))}
          >
            下一页
          </PocketButton>
        </View>
      ) : null}

      <ScrollView contentContainerStyle={{ padding: space.md, gap: space.md, paddingBottom: space.xxxl }}>
        {shown.length === 0 ? (
          <View style={{ padding: space.xl, alignItems: "center" }}>
            <Text style={{ color: p.muted, fontSize: 13 }}>演示文稿暂无幻灯片内容</Text>
          </View>
        ) : (
          shown.map((slide) => (
            <View
              key={slide.index}
              style={{
                backgroundColor: p.surface,
                borderRadius: radius.md,
                borderWidth: 1,
                borderColor: p.divider,
                padding: space.lg,
                gap: space.sm,
              }}
            >
              <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                <View
                  style={{
                    paddingHorizontal: 8,
                    paddingVertical: 3,
                    borderRadius: radius.pill,
                    backgroundColor: p.accentContainer,
                  }}
                >
                  <Text style={{ color: p.accentText, fontFamily: fonts.monoBold, fontSize: 11.5 }}>
                    {`#${slide.index}`}
                  </Text>
                </View>
                <Text selectable style={{ flex: 1, minWidth: 0, color: p.ink, fontFamily: fonts.bodyBold, fontSize: 16 }}>
                  {slide.title}
                </Text>
              </View>

              {slide.bullets.length > 0 ? (
                <View style={{ gap: 6, paddingLeft: 4 }}>
                  {slide.bullets.map((line, li) => (
                    <View key={li} style={{ flexDirection: "row", alignItems: "flex-start", gap: 7 }}>
                      <Text style={{ color: p.accentText, fontFamily: fonts.bodyBold, fontSize: 14, lineHeight: 21 }}>
                        •
                      </Text>
                      <Text selectable style={{ flex: 1, minWidth: 0, color: p.ink, fontSize: 14, lineHeight: 21 }}>
                        {line}
                      </Text>
                    </View>
                  ))}
                </View>
              ) : null}

              {slide.tables.map((tbl, ti) => {
                const maxCols = Math.max(1, ...tbl.map((r) => r.length));
                return (
                  <ScrollView
                    key={ti}
                    horizontal
                    showsHorizontalScrollIndicator
                    style={{ borderRadius: radius.sm, borderWidth: 1, borderColor: p.divider }}
                  >
                    <View>
                      {tbl.map((row, ri) => (
                        <View
                          key={ri}
                          style={{
                            flexDirection: "row",
                            backgroundColor: ri === 0 ? p.surface2 : p.surface,
                            borderBottomWidth: ri < tbl.length - 1 ? 1 : 0,
                            borderBottomColor: p.divider,
                          }}
                        >
                          {Array.from({ length: maxCols }, (_, ci) => (
                            <View
                              key={ci}
                              style={{
                                width: 120,
                                paddingHorizontal: 8,
                                paddingVertical: 6,
                                borderRightWidth: ci < maxCols - 1 ? 1 : 0,
                                borderRightColor: p.divider,
                              }}
                            >
                              <Text
                                selectable
                                style={{
                                  color: p.ink,
                                  fontFamily: ri === 0 ? fonts.bodyBold : fonts.body,
                                  fontSize: 12.5,
                                }}
                              >
                                {row[ci] ?? ""}
                              </Text>
                            </View>
                          ))}
                        </View>
                      ))}
                    </View>
                  </ScrollView>
                );
              })}

              {slide.images.length > 0 ? (
                <View style={{ gap: space.xs }}>
                  {slide.images.map((src, ii) => resolveMobileRemoteLink(src).kind !== "other" ?
                    (openRemote ? <PocketButton key={ii} variant="soft" onPress={() => openRemote(src)}>在来源电脑查看图片</PocketButton> : null) : (
                    <Pressable key={ii} accessibilityRole="button"
                      accessibilityLabel={`全屏查看第 ${slide.index} 页图片 ${ii + 1}`}
                      onPress={() => onPreviewImage?.(src, `第 ${slide.index} 页 · 图片 ${ii + 1}`)}
                      style={{
                        borderRadius: radius.sm,
                        overflow: "hidden",
                        borderWidth: 1,
                        borderColor: p.divider,
                        backgroundColor: p.surface2,
                      }}
                    >
                      <Image source={{ uri: src }} resizeMode="contain" style={{ width: "100%", height: 200 }} />
                    </Pressable>
                  ))}
                </View>
              ) : null}
            </View>
          ))
        )}
      </ScrollView>
    </View>
  );
}

// ---------------------------------------------------------------------------
// 4. MobileInteractiveImageStage (Pinch, Double-Tap, Pan, Rotate & Swipe)
// ---------------------------------------------------------------------------

// The stage owns all touches (box-only), so local positions never follow the transformed image.
function lightboxTouch(touch: { locationX: number; locationY: number }, stage: LightboxSize): LightboxPoint {
  return { x: touch.locationX - stage.w / 2, y: touch.locationY - stage.h / 2 };
}

function lightboxPinch(evt: GestureResponderEvent, stage: LightboxSize) {
  const [a, b] = evt.nativeEvent.touches;
  if (!a || !b) return null;
  return {
    distance: Math.hypot(a.pageX - b.pageX, a.pageY - b.pageY),
    midpoint: lightboxTouch({
      locationX: (a.locationX + b.locationX) / 2,
      locationY: (a.locationY + b.locationY) / 2,
    }, stage),
  };
}

export interface MobileInteractiveImageStageProps {
  uri: string;
  alt?: string;
  darkBackdrop?: boolean;
  checker?: boolean;
  initialNatural?: LightboxSize | null;
  scale: number;
  rotationDeg: number;
  onScaleChange: (nextScale: number) => void;
  onNaturalSize?: (size: LightboxSize) => void;
  onStageSize?: (size: LightboxSize) => void;
  onSwipePrev?: () => void;
  onSwipeNext?: () => void;
  onSingleTap?: () => void;
  onError?: () => void;
  onRetry?: () => void;
  onOpenExternal?: () => void;
}

type ImageGestureContext = Pick<
  MobileInteractiveImageStageProps,
  "uri" | "scale" | "onScaleChange" | "onSwipePrev" | "onSwipeNext" | "onSingleTap"
> & { pan: LightboxPoint; visual: LightboxSize; stage: LightboxSize };

function createImageResponder(setPan: (point: LightboxPoint) => void) {
  let cur: ImageGestureContext;
  let pinch: ReturnType<typeof lightboxPinch> = null;
  let start: LightboxViewState = { scale: MOBILE_LIGHTBOX_FIT_ZOOM, x: 0, y: 0 };
  let moved = false;
  let wasPinch = false;
  let lastTap: (LightboxPoint & { time: number }) | null = null;
  const snapshot = () => ({ scale: cur.scale, ...cur.pan });
  const apply = (view: LightboxViewState) => {
    // The next finger may land or lift before React commits this move.
    if (view.scale !== cur.scale) {
      cur.scale = view.scale;
      cur.onScaleChange(view.scale);
    }
    if (view.x !== cur.pan.x || view.y !== cur.pan.y) {
      cur.pan = { x: view.x, y: view.y };
      setPan(cur.pan);
    }
  };
  const rebase = (evt: GestureResponderEvent) => {
    start = snapshot();
    pinch = lightboxPinch(evt, cur.stage);
    if (pinch) {
      wasPinch = true;
      lastTap = null;
    } else if (evt.nativeEvent.touches[0]) {
      // Store the offset from the remaining finger. PanResponder dx/dy span the whole gesture.
      const finger = lightboxTouch(evt.nativeEvent.touches[0], cur.stage);
      start.x -= finger.x;
      start.y -= finger.y;
    }
  };
  const responder = PanResponder.create({
    onStartShouldSetPanResponder: () => true,
    onMoveShouldSetPanResponder: (_evt, gs) =>
      Math.abs(gs.dx) > DRAG_ACTIVATE_PX || Math.abs(gs.dy) > DRAG_ACTIVATE_PX,
    onPanResponderGrant: (evt) => {
      moved = false;
      wasPinch = false;
      rebase(evt);
    },
    onPanResponderStart: rebase,
    onPanResponderEnd: rebase,
    onPanResponderMove: (evt, gs) => {
      const next = lightboxPinch(evt, cur.stage);
      if (next) {
        if (!pinch || !pinch.distance) {
          rebase(evt);
          return;
        }
        const scale = clampLightboxZoom(start.scale * next.distance / pinch.distance);
        apply(zoomLightboxAt(start, scale, pinch.midpoint, next.midpoint, cur.visual, cur.stage));
        return;
      }
      if (Math.abs(gs.dx) > DRAG_ACTIVATE_PX || Math.abs(gs.dy) > DRAG_ACTIVATE_PX) {
        moved = true;
        lastTap = null;
      }
      const touch = evt.nativeEvent.touches[0];
      if (touch && canLightboxPan(cur.scale, cur.visual, cur.stage)) {
        const finger = lightboxTouch(touch, cur.stage);
        apply(clampLightboxPan(
          { scale: cur.scale, x: start.x + finger.x, y: start.y + finger.y }, cur.visual, cur.stage,
        ));
      }
    },
    onPanResponderRelease: (evt, gs) => {
      if (wasPinch) return;
      if (!moved) {
        const pos = lightboxTouch(evt.nativeEvent, cur.stage);
        const time = evt.nativeEvent.timestamp;
        if (
          lastTap && time > lastTap.time && time - lastTap.time <= DOUBLE_TAP_WINDOW_MS &&
          Math.hypot(pos.x - lastTap.x, pos.y - lastTap.y) <= DOUBLE_TAP_MAX_DRIFT_PX
        ) {
          lastTap = null;
          apply(zoomLightboxAt(snapshot(), toggleLightboxDoubleTapScale(cur.scale), pos, pos, cur.visual, cur.stage));
        } else {
          lastTap = { ...pos, time };
          cur.onSingleTap?.();
        }
      } else if (
        cur.scale <= MOBILE_LIGHTBOX_FIT_ZOOM + MOBILE_LIGHTBOX_ZOOM_EPSILON &&
        Math.abs(gs.dx) >= SWIPE_NAV_THRESHOLD_PX &&
        Math.abs(gs.dx) > Math.abs(gs.dy) * SWIPE_HORIZONTAL_BIAS
      ) {
        if (gs.dx > 0) cur.onSwipePrev?.();
        else cur.onSwipeNext?.();
      }
    },
    onPanResponderTerminate: () => {
      pinch = null;
      lastTap = null;
    },
  });
  return {
    panHandlers: responder.panHandlers,
    update(next: ImageGestureContext) {
      if (cur && cur.uri !== next.uri) {
        pinch = null;
        wasPinch = true;
        lastTap = null;
      }
      cur = next;
    },
    isCurrent: (uri: string) => cur?.uri === uri,
  };
}

export function MobileInteractiveImageStage({
  uri,
  alt,
  darkBackdrop = false,
  checker = false,
  initialNatural = null,
  scale,
  rotationDeg,
  onScaleChange,
  onNaturalSize,
  onStageSize,
  onSwipePrev,
  onSwipeNext,
  onSingleTap,
  onError,
  onRetry,
  onOpenExternal,
}: MobileInteractiveImageStageProps) {
  const p = usePalette();
  const [stage, setStage] = useState<LightboxSize>({ w: 0, h: 0 });
  const [decoded, setDecoded] = useState<LightboxSize | null>(null);
  const natural = isLightboxSize(initialNatural) ? initialNatural : decoded;
  const [pan, setPan] = useState<LightboxPoint>({ x: 0, y: 0 });
  const [imgError, setImgError] = useState(false);
  const [imgLoaded, setImgLoaded] = useState(false);
  const [retrySeq, setRetrySeq] = useState(0);

  const normRot = normalizeRotationDeg(rotationDeg);
  const fitted = useMemo(() => computeFittedImageBox(natural, stage, normRot), [natural, normRot, stage]);

  // Clamp during the same render so an old image or pan cannot flash after layout changes.
  const [shownUri, setShownUri] = useState(uri);
  const clamped = clampLightboxPan({ scale, x: pan.x, y: pan.y }, fitted.visual, stage);
  if (shownUri !== uri) {
    setShownUri(uri);
    setDecoded(null);
    setPan({ x: 0, y: 0 });
    setImgError(false);
    setImgLoaded(false);
  } else if (clamped.x !== pan.x || clamped.y !== pan.y) {
    setPan({ x: clamped.x, y: clamped.y });
  }

  const panResponder = useMemo(() => createImageResponder(setPan), []);
  useLayoutEffect(() => {
    panResponder.update({ uri, scale, pan, visual: fitted.visual, stage, onScaleChange, onSwipePrev, onSwipeNext, onSingleTap });
  });

  const handleLayout = useCallback(
    (e: LayoutChangeEvent) => {
      const next = { w: e.nativeEvent.layout.width, h: e.nativeEvent.layout.height };
      if (!isLightboxSize(next)) return;
      setStage((prev) => (prev.w === next.w && prev.h === next.h ? prev : next));
      onStageSize?.(next);
    },
    [onStageSize],
  );

  return (
    <View
      onLayout={handleLayout}
      pointerEvents={imgError ? "box-none" : "box-only"}
      {...(imgError ? {} : panResponder.panHandlers)}
      style={{
        flex: 1,
        minHeight: 0,
        alignItems: "center",
        justifyContent: "center",
        overflow: "hidden",
        backgroundColor: darkBackdrop ? "#0E0F12" : p.dark ? "#0B0C0F" : p.surface2,
      }}
    >
      {checker && stage.w > 0 && stage.h > 0 ? (
        <CheckerboardBackdrop width={stage.w} height={stage.h} dark={darkBackdrop || p.dark} />
      ) : null}

      {imgError ? (
        <View testID="mobile-image-stage-error" style={{ alignItems: "center", gap: space.sm, padding: space.lg }}>
          <MaterialCommunityIcons
            name="image-broken-variant"
            size={38}
            color={darkBackdrop ? "#A1A1AA" : p.faint}
          />
          <Text style={{ color: darkBackdrop ? "#D4D4D8" : p.muted, fontSize: 13, textAlign: "center" }}>
            图片解码失败，可重试加载或使用系统应用打开
          </Text>
          <View style={{ flexDirection: "row", gap: space.sm, marginTop: 4 }}>
            <PocketButton
              size="sm"
              variant="soft"
              icon="refresh"
              onPress={() => {
                setImgError(false);
                setImgLoaded(false);
                setRetrySeq((n) => n + 1);
                onRetry?.();
              }}
            >
              重试加载
            </PocketButton>
            {onOpenExternal ? (
              <PocketButton size="sm" variant="ghost" icon="open-in-new" onPress={onOpenExternal}>
                系统打开
              </PocketButton>
            ) : null}
          </View>
        </View>
      ) : stage.w > 0 && stage.h > 0 ? (
        <View
          style={{
            width: fitted.base.w,
            height: fitted.base.h,
            alignItems: "center",
            justifyContent: "center",
            transform: [
              { translateX: pan.x },
              { translateY: pan.y },
              { scale },
              { rotate: `${normRot}deg` },
            ],
          }}
        >
          <Image
            key={`${uri}#${retrySeq}`}
            source={{ uri }}
            accessibilityLabel={alt || "图片预览"}
            resizeMode="contain"
            style={{ width: fitted.base.w, height: fitted.base.h }}
            onLoad={(e) => {
              if (!panResponder.isCurrent(uri)) return;
              setImgLoaded(true);
              const src = e.nativeEvent?.source;
              if (!src || isLightboxSize(initialNatural)) return;
              const measured = { w: src.width, h: src.height };
              if (!isLightboxSize(measured)) return;
              setDecoded(measured);
              onNaturalSize?.(measured);
            }}
            onError={() => {
              if (!panResponder.isCurrent(uri)) return;
              setImgLoaded(false);
              setImgError(true);
              onError?.();
            }}
          />
        </View>
      ) : null}

      {!imgError && !imgLoaded && stage.w > 0 && stage.h > 0 ? (
        <View
          testID="mobile-image-stage-skeleton"
          pointerEvents="none"
          style={{
            position: "absolute",
            width: Math.min(220, Math.max(120, fitted.base.w * 0.7)),
            height: Math.min(150, Math.max(96, fitted.base.h * 0.55)),
            borderRadius: radius.md,
            backgroundColor: darkBackdrop ? "rgba(255, 255, 255, 0.06)" : p.surface3,
            borderWidth: 1,
            borderColor: darkBackdrop ? "rgba(255, 255, 255, 0.1)" : p.divider,
            alignItems: "center",
            justifyContent: "center",
            gap: 6,
          }}
        >
          <PocketSpinner size={22} />
          <Text style={{ color: darkBackdrop ? "#A1A1AA" : p.muted, fontSize: 11.5 }}>正在解码图片…</Text>
        </View>
      ) : null}
    </View>
  );
}

// ---------------------------------------------------------------------------
// 5. MobilePdfPreviewCard (PDF Page Count + Direct LAN / Native QuickLook)
// ---------------------------------------------------------------------------

export function MobilePdfPreviewCard({
  fileName,
  sizeBytes,
  pageCount,
  streamUrl,
  cachedReady,
  caching,
  cacheProgress,
  cacheError,
  overLimit,
  onOpenDirect,
  onOpenCached,
  onDownloadAndOpen,
  onOpenFolder,
  onRetry,
}: {
  fileName: string;
  sizeBytes?: number;
  pageCount?: number | null;
  streamUrl?: string | null;
  cachedReady: boolean;
  caching: boolean;
  cacheProgress?: FileFullLoadProgress | null;
  cacheError?: string | null;
  overLimit?: boolean;
  onOpenDirect?: () => void;
  onOpenCached?: () => void;
  onDownloadAndOpen?: () => void;
  onOpenFolder?: () => void;
  onRetry?: () => void;
}) {
  const p = usePalette();
  const metaParts = [
    "PDF 文档",
    pageCount && pageCount > 0 ? `共 ${pageCount} 页` : null,
    formatMobileByteSize(sizeBytes),
  ].filter(Boolean);

  const pct =
    cacheProgress && cacheProgress.totalBytes > 0
      ? Math.min(100, Math.round((cacheProgress.loadedBytes / cacheProgress.totalBytes) * 100))
      : 12;

  return (
    <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: space.lg }}>
      <View
        style={{
          width: "100%",
          maxWidth: 340,
          padding: space.xl,
          borderRadius: radius.card,
          backgroundColor: p.surface,
          borderWidth: 1,
          borderColor: p.divider,
          alignItems: "center",
          gap: space.md,
        }}
      >
        <View style={{ width: 72, height: 72, borderRadius: radius.card, backgroundColor: p.errorContainer, alignItems: "center", justifyContent: "center" }}>
          <MaterialCommunityIcons name="file-pdf-box" size={40} color={p.error} />
        </View>
        <Text numberOfLines={2} ellipsizeMode="middle" style={{ color: p.ink, fontFamily: fonts.bodyBold, fontSize: 16, textAlign: "center" }}>
          {fileName}
        </Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "center", gap: 6 }}>
          {metaParts.map((label) => (
            <View key={label} style={{ paddingHorizontal: 9, paddingVertical: 3, borderRadius: radius.pill, backgroundColor: p.surface2, borderWidth: 1, borderColor: p.divider }}>
              <Text style={{ color: p.muted, fontFamily: fonts.mono, fontSize: 11.5 }}>{label}</Text>
            </View>
          ))}
        </View>
        {caching ? (
          <View style={{ alignItems: "center", gap: space.xs, width: "100%", maxWidth: 280 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
              <PocketSpinner size={16} />
              <Text style={{ color: p.muted, fontSize: 12.5 }}>
                {cacheProgress && cacheProgress.totalBytes > 0
                  ? `正在缓存 PDF ${formatMobileByteSize(cacheProgress.loadedBytes)} / ${formatMobileByteSize(cacheProgress.totalBytes)}…`
                  : "正在通过中继缓存 PDF…"}
              </Text>
            </View>
            <View style={{ width: "100%", height: 6, borderRadius: radius.pill, backgroundColor: p.surface3, overflow: "hidden" }}>
              <View style={{ width: `${pct}%`, height: "100%", backgroundColor: p.primary }} />
            </View>
          </View>
        ) : (
          <Text style={{ color: cacheError ? p.error : p.muted, fontSize: 12.5, textAlign: "center", maxWidth: 300, lineHeight: 19 }}>
            {cacheError
              ? `缓存失败：${cacheError}`
              : streamUrl
                ? "已建立局域网直连地址，点按即可通过系统 PDF 阅读器流式浏览。"
                : cachedReady
                  ? "PDF 已安全缓存至本地，点按立即唤起系统 QuickLook / PDF 阅读器预览或分享。"
                  : overLimit
                    ? "文件超过中继缓存上限，请在局域网直连环境下查看。"
                    : "点按下方按钮即可通过中继分片缓存并调起系统 PDF 阅读器完整浏览。"}
          </Text>
        )}
        <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "center", gap: space.sm }}>
          {cacheError && onRetry ? (
            <PocketButton variant="primary" size="sm" icon="refresh" onPress={onRetry}>
              重试加载
            </PocketButton>
          ) : cachedReady && onOpenCached ? (
            <PocketButton variant="primary" size="sm" icon="file-eye-outline" onPress={onOpenCached}>
              用系统阅读 PDF
            </PocketButton>
          ) : streamUrl && onOpenDirect ? (
            <PocketButton variant="primary" size="sm" icon="open-in-new" onPress={onOpenDirect}>
              直连查看 PDF
            </PocketButton>
          ) : onDownloadAndOpen ? (
            <PocketButton variant="primary" size="sm" icon="cloud-download-outline" loading={caching} disabled={overLimit} onPress={onDownloadAndOpen}>
              下载并用系统预览
            </PocketButton>
          ) : null}
          {streamUrl && cachedReady && onOpenDirect ? (
            <PocketButton variant="soft" size="sm" icon="open-in-new" onPress={onOpenDirect}>
              浏览器打开
            </PocketButton>
          ) : null}
          {onOpenFolder ? (
            <PocketButton variant="soft" size="sm" icon="folder-open-outline" onPress={onOpenFolder}>
              查看所在目录
            </PocketButton>
          ) : null}
        </View>
      </View>
    </View>
  );
}

// ---------------------------------------------------------------------------
// 6. MobileSvgViewer (Native SvgXml Vector Preview + Zoom + Checkerboard)
// ---------------------------------------------------------------------------

class SvgRenderBoundary extends Component<
  { children: ReactNode; fallback: ReactNode; resetKey: string },
  { hasError: boolean }
> {
  state = { hasError: false };

  static getDerivedStateFromError(): { hasError: boolean } {
    return { hasError: true };
  }

  componentDidUpdate(prevProps: { resetKey: string }) {
    if (prevProps.resetKey !== this.props.resetKey && this.state.hasError) {
      this.setState({ hasError: false });
    }
  }

  render() {
    if (this.state.hasError) return this.props.fallback;
    return this.props.children;
  }
}

function sanitizeSvgForNative(raw: string): string | null {
  const cleaned = raw.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "").trim();
  if (!/<svg\b/i.test(cleaned)) return null;
  return cleaned;
}

function extractSvgAspect(svg: string): number {
  const vb = /viewBox\s*=\s*["']\s*[-\d.]+\s+[-\d.]+\s+([\d.]+)\s+([\d.]+)\s*["']/i.exec(svg);
  if (vb) {
    const w = Number.parseFloat(vb[1]!);
    const h = Number.parseFloat(vb[2]!);
    if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) return w / h;
  }
  const wm = /\bwidth\s*=\s*["']\s*([\d.]+)/i.exec(svg);
  const hm = /\bheight\s*=\s*["']\s*([\d.]+)/i.exec(svg);
  if (wm && hm) {
    const w = Number.parseFloat(wm[1]!);
    const h = Number.parseFloat(hm[1]!);
    if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) return w / h;
  }
  return 1;
}

export function MobileSvgViewer({
  svgText,
  fileName,
  onOpenExternal,
}: {
  svgText: string;
  fileName: string;
  onOpenExternal?: () => void;
}) {
  const p = usePalette();
  const { width: screenWidth, height: screenHeight } = useWindowDimensions();
  const [zoom, setZoom] = useState(1);
  const [checker, setChecker] = useState(true);
  const [stageSize, setStageSize] = useState<LightboxSize>({ w: 0, h: 0 });

  const safeSvg = useMemo(() => sanitizeSvgForNative(svgText), [svgText]);
  const aspect = useMemo(() => (safeSvg ? extractSvgAspect(safeSvg) : 1), [safeSvg]);

  const baseMaxW = Math.max(220, (stageSize.w || screenWidth) - space.lg * 2);
  const baseMaxH = Math.max(220, (stageSize.h || screenHeight * 0.6) - space.lg * 2);
  let renderW = baseMaxW;
  let renderH = renderW / aspect;
  if (renderH > baseMaxH) {
    renderH = baseMaxH;
    renderW = renderH * aspect;
  }
  const zoomedW = Math.max(48, Math.round(renderW * zoom));
  const zoomedH = Math.max(48, Math.round(renderH * zoom));

  return (
    <View style={{ flex: 1, minHeight: 0, backgroundColor: p.page }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.xs, paddingHorizontal: space.md, paddingVertical: 7, borderBottomWidth: 1, borderBottomColor: p.divider, backgroundColor: p.surface2 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="缩小 SVG"
            hitSlop={4}
            onPress={() => setZoom((z) => Math.max(SVG_MIN_ZOOM, Number((z - SVG_ZOOM_STEP).toFixed(2))))}
            style={{ width: 32, height: 32, borderRadius: radius.sm, alignItems: "center", justifyContent: "center", backgroundColor: p.surface, borderWidth: 1, borderColor: p.divider }}
          >
            <MaterialCommunityIcons name="magnify-minus-outline" size={16} color={p.ink} />
          </Pressable>
          <Text style={{ color: p.ink, fontFamily: fonts.monoBold, fontSize: 12, minWidth: 44, textAlign: "center" }}>
            {formatLightboxZoomPercent(zoom)}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="放大 SVG"
            hitSlop={4}
            onPress={() => setZoom((z) => Math.min(SVG_MAX_ZOOM, Number((z + SVG_ZOOM_STEP).toFixed(2))))}
            style={{ width: 32, height: 32, borderRadius: radius.sm, alignItems: "center", justifyContent: "center", backgroundColor: p.surface, borderWidth: 1, borderColor: p.divider }}
          >
            <MaterialCommunityIcons name="magnify-plus-outline" size={16} color={p.ink} />
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="重置 SVG 缩放"
            hitSlop={4}
            onPress={() => setZoom(1)}
            style={{ height: 32, paddingHorizontal: 10, borderRadius: radius.sm, alignItems: "center", justifyContent: "center", backgroundColor: zoom === 1 ? p.accentContainer : p.surface, borderWidth: 1, borderColor: zoom === 1 ? p.accentText : p.divider }}
          >
            <Text style={{ color: zoom === 1 ? p.accentText : p.ink, fontFamily: fonts.bodySemi, fontSize: 11.5 }}>适应</Text>
          </Pressable>
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Pressable
            accessibilityRole="switch"
            accessibilityState={{ checked: checker }}
            accessibilityLabel="切换透明网格背景"
            hitSlop={4}
            onPress={() => setChecker((v) => !v)}
            style={{ height: 32, paddingHorizontal: 10, borderRadius: radius.sm, flexDirection: "row", alignItems: "center", gap: 4, backgroundColor: checker ? p.accentContainer : p.surface, borderWidth: 1, borderColor: checker ? p.accentText : p.divider }}
          >
            <MaterialCommunityIcons name="checkerboard" size={14} color={checker ? p.accentText : p.muted} />
            <Text style={{ color: checker ? p.accentText : p.muted, fontFamily: fonts.bodySemi, fontSize: 11.5 }}>底纹</Text>
          </Pressable>
          {onOpenExternal ? <PocketButton size="sm" variant="soft" icon="open-in-new" onPress={onOpenExternal}>打开</PocketButton> : null}
        </View>
      </View>

      <View
        style={{ flex: 1, minHeight: 0 }}
        onLayout={(e) => setStageSize({ w: e.nativeEvent.layout.width, h: e.nativeEvent.layout.height })}
      >
        {checker && stageSize.w > 0 && stageSize.h > 0 ? (
          <CheckerboardBackdrop width={stageSize.w} height={stageSize.h} dark={p.dark} />
        ) : null}

        {safeSvg ? (
          <ScrollView
            style={{ flex: 1 }}
            contentContainerStyle={{
              flexGrow: 1,
              alignItems: "center",
              justifyContent: "center",
              padding: space.lg,
            }}
          >
            <ScrollView
              horizontal
              nestedScrollEnabled
              contentContainerStyle={{
                flexGrow: 1,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <SvgRenderBoundary
                resetKey={safeSvg}
                fallback={
                  <View style={{ alignItems: "center", gap: space.sm, padding: space.lg }}>
                    <MaterialCommunityIcons name="vector-square" size={34} color={p.faint} />
                    <Text style={{ color: p.muted, fontSize: 13, textAlign: "center" }}>
                      {`${fileName} 包含高级 SVG 特性，可切至「源码」查看或使用系统打开。`}
                    </Text>
                  </View>
                }
              >
                <SvgXml xml={safeSvg} width={zoomedW} height={zoomedH} />
              </SvgRenderBoundary>
            </ScrollView>
          </ScrollView>
        ) : (
          <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: space.lg }}>
            <Text style={{ color: p.muted, fontSize: 13 }}>未检测到有效的 SVG 矢量内容</Text>
          </View>
        )}
      </View>
    </View>
  );
}

// ---------------------------------------------------------------------------
// 7. MobileHtmlPreviewView (Static HTML Preview + Open in Browser/System)
// ---------------------------------------------------------------------------

// Expo Go and older native builds have no preview view manager.
const NativeHtmlPreview = PocketNative?.supportsHtmlPreview
  ? requireNativeView<{ html: string; style: { flex: number }; onPreviewError: () => void }>("PocketNative")
  : null;

export function MobileHtmlPreviewView({
  htmlText,
  fileName,
  directUrl,
  onOpenBrowser,
  onOpenCached,
  onPreviewImage,
  resolveImage,
}: {
  htmlText: string;
  resolveImage?: HtmlImageResolver;
  fileName: string;
  directUrl?: string | null;
  onOpenBrowser?: () => void;
  onOpenCached?: () => void;
  onPreviewImage?: (uri: string, alt?: string) => void;
}) {
  const p = usePalette();
  const doc = useMemo(() => prepareMobileHtml(htmlText), [htmlText]);
  const [resolved, setResolved] = useState<{ doc: typeof doc; resolver: HtmlImageResolver; html: string } | null>(null);
  const [failed, setFailed] = useState<typeof doc | null>(null);
  useEffect(() => {
    if (!resolveImage || !doc.paths.length) return;
    const controller = new AbortController();
    void resolveMobileHtmlImages(doc, resolveImage, controller.signal).then((html) => {
      if (!controller.signal.aborted) setResolved({ doc, resolver: resolveImage, html });
    });
    return () => controller.abort();
  }, [doc, resolveImage]);
  const html = resolved?.doc === doc && resolved.resolver === resolveImage ? resolved.html : doc.html;
  const fallback = !NativeHtmlPreview || failed === doc;
  const parsedDoc = useMemo(() => (fallback ? mobileHtmlFallback(html) : null), [fallback, html]);

  return (
    <View style={{ flex: 1, minHeight: 0, backgroundColor: p.page }}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: space.sm,
          paddingHorizontal: space.md,
          paddingVertical: 7,
          borderBottomWidth: 1,
          borderBottomColor: p.divider,
          backgroundColor: p.accentContainer,
        }}
      >
        <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 6 }}>
          <MaterialCommunityIcons name="language-html5" size={16} color={p.accentText} />
          <Text numberOfLines={1} style={{ flex: 1, color: p.accentText, fontFamily: fonts.bodySemi, fontSize: 12 }}>
            {fallback ? "网页预览不可用，已切换到文字" : "静态预览 · 脚本和外部资源已停用"}
          </Text>
        </View>
        {directUrl && onOpenBrowser ? (
          <PocketButton size="sm" variant="primary" icon="open-in-new" onPress={onOpenBrowser}>
            浏览器打开
          </PocketButton>
        ) : onOpenCached ? (
          <PocketButton size="sm" variant="soft" icon="open-in-new" onPress={onOpenCached}>
            系统打开
          </PocketButton>
        ) : null}
      </View>

      {NativeHtmlPreview && !fallback ? (
        <NativeHtmlPreview html={html} style={{ flex: 1 }} onPreviewError={() => setFailed(doc)} />
      ) : (
        <MobileDocViewer
          doc={parsedDoc}
          fileName={fileName}
          formatLabel="HTML 文档"
          onPreviewImage={onPreviewImage}
        />
      )}
    </View>
  );
}

// Re-export stepLightboxZoom for consumers that import directly from renderers
export { stepLightboxZoom };
