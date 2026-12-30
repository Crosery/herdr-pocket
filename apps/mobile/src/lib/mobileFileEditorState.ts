/**
 * Pure state machine & layout math for Mobile File Viewer:
 * 1. Single-source-of-truth Chrome Plan (`resolveMobileFileViewerChromePlan`) — eliminates
 *    duplicate Header/Toolbar meta capsules, Edit buttons, Save buttons, and Read-Only badges.
 * 2. FullScreen `<Modal>` Android/iOS IME keyboard inset solver (`computeMobileEditorKeyboardBottomInset`)
 *    — keeps the multiline `TextInput` bottom edge strictly above the soft keyboard without
 *    ever altering editor font size.
 * 3. Safe `409` conflict resolution state machine (`reduceFileConflictState`, `summarizeConflictDiff`)
 *    — guarantees read-only disk comparison never mutates draft or `expectedMtime`, cancel does
 *    0 reads/0 writes, and destructive reload or force-overwrite require explicit step-2 confirmation
 *    with single-flight execution guards.
 *
 * Strictly zero `react-native`, `../theme/theme`, or `expo-*` imports so Node tests run directly.
 */

export type MobileFileHeaderPrimaryAction = "save" | "edit" | "readonly" | "none";

export interface MobileFileViewerChromeInput {
  readonly editing: boolean;
  readonly dirty: boolean;
  readonly saving: boolean;
  readonly canEdit: boolean;
  readonly hasReadOnlyReason: boolean;
  readonly isImage: boolean;
  readonly isMedia: boolean;
  readonly isBinary: boolean;
}

export interface MobileFileViewerEditBarPlan {
  readonly visible: boolean;
  readonly statusText: string;
  readonly exitLabel: string;
  readonly exitAccessibilityLabel: string;
  readonly exitDisabled: boolean;
}

export interface MobileFileViewerChromePlan {
  readonly headerPrimaryAction: MobileFileHeaderPrimaryAction;
  readonly showHeaderSearch: boolean;
  /** Architectural invariant: file meta lives strictly ONCE in the Header subtitle. */
  readonly showToolbarMetaPill: false;
  /** Architectural invariant: Edit / Save / Read-Only live strictly ONCE in the Header. */
  readonly showToolbarPrimaryAction: false;
  readonly closeDisabled: boolean;
  readonly editBar: MobileFileViewerEditBarPlan;
}

export function resolveMobileFileViewerChromePlan(
  input: MobileFileViewerChromeInput,
): MobileFileViewerChromePlan {
  const headerPrimaryAction: MobileFileHeaderPrimaryAction = input.editing
    ? "save"
    : input.canEdit
      ? "edit"
      : input.hasReadOnlyReason
        ? "readonly"
        : "none";

  return {
    headerPrimaryAction,
    showHeaderSearch: !input.editing && !input.isImage && !input.isMedia && !input.isBinary,
    showToolbarMetaPill: false,
    showToolbarPrimaryAction: false,
    closeDisabled: input.saving,
    editBar: {
      visible: input.editing,
      statusText: input.saving
        ? "正在保存修改…"
        : input.dirty
          ? "编辑中 · 有未保存改动"
          : "编辑中 · 尚未改动",
      exitLabel: input.dirty ? "放弃修改" : "退出编辑",
      exitAccessibilityLabel: input.dirty ? "放弃修改并返回预览" : "退出编辑返回预览",
      exitDisabled: input.saving,
    },
  };
}

/** Minimum visible editor height (dp) preserved even on small 320dp screens with tall IMEs. */
export const MOBILE_EDITOR_MIN_VISIBLE_HEIGHT_DP = 110;
/** Extra inner bottom padding (dp) inside TextInput while IME is open so the last line never hugs the keyboard top. */
export const MOBILE_EDITOR_CARET_BREATHING_DP = 28;
/** Ratio threshold for detecting native Android adjustResize window shrink on non-modal windows. */
const ANDROID_RESIZED_THRESHOLD_RATIO = 0.65;

export interface MobileEditorKeyboardInsetInput {
  readonly platform: string;
  readonly keyboardVisible: boolean;
  readonly keyboardHeight: number;
  readonly keyboardScreenY?: number;
  readonly windowHeight: number;
  readonly screenHeight: number;
  readonly bottomInset: number;
  /** Measured bottom Y (in window coordinates) of the editor container before padding, when available. */
  readonly containerBottomY?: number | null;
  /** Measured height of the editor container before keyboard padding, when available. */
  readonly containerHeight?: number | null;
  /** Full-screen Modal dialogs on Android often ignore Activity adjustResize; default true. */
  readonly insideFullScreenModal?: boolean;
}

export interface MobileEditorKeyboardInsetResult {
  /** Bottom padding (dp) to apply to the editor container so TextInput stays strictly above IME. */
  readonly containerPaddingBottom: number;
  /** Extra inner bottom padding (dp) on TextInput content so the bottom line clears the IME toolbar. */
  readonly inputInnerPaddingBottom: number;
  /** Estimated visible editor bottom Y coordinate after inset is applied. */
  readonly visibleBottomY: number;
}

function finiteNonNeg(n: number | null | undefined): number {
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * Computes exact bottom avoidance padding for the full-screen `<Modal>` file editor across
 * Android 14/15/16 edge-to-edge dialogs and iOS sheets without touching font size.
 */
export function computeMobileEditorKeyboardBottomInset(
  input: MobileEditorKeyboardInsetInput,
): MobileEditorKeyboardInsetResult {
  const safeBottom = finiteNonNeg(input.bottomInset);
  const winH = finiteNonNeg(input.windowHeight);
  const scrH = Math.max(winH, finiteNonNeg(input.screenHeight));
  const rawBottomY =
    finiteNonNeg(input.containerBottomY) > 0
      ? finiteNonNeg(input.containerBottomY)
      : Math.max(0, (winH > 0 ? winH : scrH) - safeBottom);

  if (!input.keyboardVisible) {
    return {
      containerPaddingBottom: 0,
      inputInnerPaddingBottom: 0,
      visibleBottomY: rawBottomY,
    };
  }

  const kbH = finiteNonNeg(input.keyboardHeight);
  const kbScreenY = finiteNonNeg(input.keyboardScreenY);
  const effectiveKbFromY = kbScreenY > 0 && scrH > kbScreenY ? scrH - kbScreenY : 0;
  const effectiveKbHeight = Math.max(kbH, effectiveKbFromY);

  if (effectiveKbHeight <= 0) {
    return {
      containerPaddingBottom: 0,
      inputInnerPaddingBottom: 0,
      visibleBottomY: rawBottomY,
    };
  }

  const insideModal = input.insideFullScreenModal !== false;
  const windowAlreadyShrank =
    input.platform === "android" &&
    !insideModal &&
    scrH > winH &&
    scrH - winH >= effectiveKbHeight * ANDROID_RESIZED_THRESHOLD_RATIO;

  if (windowAlreadyShrank) {
    return {
      containerPaddingBottom: 0,
      inputInnerPaddingBottom: MOBILE_EDITOR_CARET_BREATHING_DP,
      visibleBottomY: rawBottomY,
    };
  }

  const measuredBottomY = finiteNonNeg(input.containerBottomY);
  let neededPadding = 0;
  if (kbScreenY > 0 && measuredBottomY > 0) {
    // When OS adjustResize or split-screen already places the container above the IME, lift is 0 (no double gap).
    neededPadding = measuredBottomY > kbScreenY ? Math.ceil(measuredBottomY - kbScreenY) : 0;
  } else if (kbScreenY > 0 && rawBottomY > kbScreenY) {
    // Direct screen-coordinate overlap guarantees TextInput bottom sits strictly <= kbScreenY.
    neededPadding = Math.ceil(rawBottomY - kbScreenY);
  } else {
    // Fallback when OS reports keyboard height without screenY (or full-screen modal extends to screen bottom).
    neededPadding = Math.max(0, Math.ceil(effectiveKbHeight - safeBottom));
  }

  const availHeight = finiteNonNeg(input.containerHeight);
  if (availHeight > 0) {
    const maxSafePadding = Math.max(0, Math.floor(availHeight - MOBILE_EDITOR_MIN_VISIBLE_HEIGHT_DP));
    neededPadding = Math.min(neededPadding, maxSafePadding);
  }

  return {
    containerPaddingBottom: Math.max(0, neededPadding),
    inputInnerPaddingBottom: MOBILE_EDITOR_CARET_BREATHING_DP,
    visibleBottomY: Math.max(0, rawBottomY - Math.max(0, neededPadding)),
  };
}

// ---------------------------------------------------------------------------
// Safe 409 Conflict Resolution State Machine
// ---------------------------------------------------------------------------

export type MobileFileConflictPhase =
  | "overview"
  | "confirm_discard_reload"
  | "confirm_force_overwrite";

export type MobileFileConflictCompareTab = "draft" | "remote";

export interface MobileFileConflictState {
  readonly open: boolean;
  readonly phase: MobileFileConflictPhase;
  readonly activeTab: MobileFileConflictCompareTab;
  readonly remoteLoading: boolean;
  readonly remoteError: string | null;
  readonly remoteText: string | null;
  readonly remoteMtime: number | undefined;
  readonly remoteSize: number | undefined;
  readonly copiedDraft: boolean;
  readonly committing: null | "reload" | "overwrite";
}

export type MobileFileConflictAction =
  | { readonly type: "OPEN" }
  | { readonly type: "CLOSE" }
  | { readonly type: "SET_TAB"; readonly tab: MobileFileConflictCompareTab }
  | { readonly type: "REQUEST_DISCARD_RELOAD" }
  | { readonly type: "REQUEST_FORCE_OVERWRITE" }
  | { readonly type: "BACK_TO_OVERVIEW" }
  | { readonly type: "REMOTE_FETCH_START" }
  | {
      readonly type: "REMOTE_FETCH_SUCCESS";
      readonly text: string;
      readonly mtime: number | undefined;
      readonly size: number | undefined;
    }
  | { readonly type: "REMOTE_FETCH_ERROR"; readonly error: string }
  | { readonly type: "MARK_DRAFT_COPIED" }
  | { readonly type: "COMMIT_START"; readonly kind: "reload" | "overwrite" }
  | { readonly type: "COMMIT_END" };

export function createInitialFileConflictState(): MobileFileConflictState {
  return {
    open: false,
    phase: "overview",
    activeTab: "draft",
    remoteLoading: false,
    remoteError: null,
    remoteText: null,
    remoteMtime: undefined,
    remoteSize: undefined,
    copiedDraft: false,
    committing: null,
  };
}

export function reduceFileConflictState(
  state: MobileFileConflictState,
  action: MobileFileConflictAction,
): MobileFileConflictState {
  switch (action.type) {
    case "OPEN":
      return {
        ...createInitialFileConflictState(),
        open: true,
      };
    case "CLOSE":
      if (state.committing) return state;
      return createInitialFileConflictState();
    case "SET_TAB":
      return { ...state, activeTab: action.tab };
    case "REQUEST_DISCARD_RELOAD":
      if (state.committing) return state;
      return { ...state, phase: "confirm_discard_reload" };
    case "REQUEST_FORCE_OVERWRITE":
      if (state.committing) return state;
      return { ...state, phase: "confirm_force_overwrite" };
    case "BACK_TO_OVERVIEW":
      if (state.committing) return state;
      return { ...state, phase: "overview" };
    case "REMOTE_FETCH_START":
      return { ...state, remoteLoading: true, remoteError: null, activeTab: "remote" };
    case "REMOTE_FETCH_SUCCESS":
      return {
        ...state,
        remoteLoading: false,
        remoteError: null,
        remoteText: action.text,
        remoteMtime: action.mtime,
        remoteSize: action.size,
        activeTab: "remote",
      };
    case "REMOTE_FETCH_ERROR":
      return { ...state, remoteLoading: false, remoteError: action.error, activeTab: "remote" };
    case "MARK_DRAFT_COPIED":
      return { ...state, copiedDraft: true };
    case "COMMIT_START":
      if (state.committing) return state;
      return { ...state, committing: action.kind };
    case "COMMIT_END":
      return { ...state, committing: null };
    default:
      return state;
  }
}

export interface MobileConflictDiffSummary {
  readonly draftLines: number;
  readonly remoteLines: number;
  readonly identical: boolean;
  readonly firstDiffLine: number | null;
  readonly lineDelta: number;
}

export function summarizeConflictDiff(
  draftText: string,
  remoteText: string | null,
): MobileConflictDiffSummary | null {
  if (remoteText === null) return null;
  const dLines = draftText.split(/\r?\n/);
  const rLines = remoteText.split(/\r?\n/);
  const maxLen = Math.max(dLines.length, rLines.length);
  let firstDiffLine: number | null = null;
  for (let i = 0; i < maxLen; i += 1) {
    if ((dLines[i] ?? null) !== (rLines[i] ?? null)) {
      firstDiffLine = i + 1;
      break;
    }
  }
  return {
    draftLines: dLines.length,
    remoteLines: rLines.length,
    identical: draftText === remoteText,
    firstDiffLine,
    lineDelta: dLines.length - rLines.length,
  };
}

// ---------------------------------------------------------------------------
// Syntax & Markdown Viewer Style Builders (pure, zero React Native imports)
// ---------------------------------------------------------------------------

export interface ViewerStylePaletteLike {
  readonly dark: boolean;
  readonly ink: string;
  readonly muted: string;
  readonly accentText: string;
  readonly surface2: string;
  readonly surface3: string;
  readonly divider: string;
  readonly syntax?: Record<string, string>;
}

export interface ViewerStyleTokensLike {
  readonly fonts: { readonly body: string; readonly bodyBold: string; readonly cute: string; readonly mono: string };
  readonly radius: { readonly xs: number; readonly sm: number };
  readonly space: { readonly md: number };
}

export function buildMobileViewerSyntaxColors<K extends string = string>(
  p: ViewerStylePaletteLike,
): Record<K, string> {
  const syn = p.syntax;
  const map = p.dark
    ? {
        plain: p.ink,
        keyword: syn?.keyword ?? "#93C5FD",
        string: syn?.string ?? "#7EE2B8",
        comment: syn?.comment ?? p.muted,
        number: syn?.number ?? "#F8C078",
        boolean: syn?.number ?? "#F8C078",
        type: syn?.type ?? "#A5B4FC",
        property: syn?.property ?? syn?.prop ?? "#7CE0E8",
        tag: syn?.tag ?? "#FCA5A5",
        attr: syn?.attr ?? "#A5B4FC",
        operator: syn?.operator ?? "#93C5FD",
        punctuation: syn?.punctuation ?? syn?.punct ?? p.muted,
        diffAdd: syn?.diffAdd ?? "#7EE2B8",
        diffDel: syn?.diffDel ?? "#FDA4AF",
        diffHunk: syn?.keyword ?? "#93C5FD",
        heading: syn?.keyword ?? "#93C5FD",
      }
    : {
        plain: p.ink,
        keyword: syn?.keyword ?? "#1D4ED8",
        string: syn?.string ?? "#157347",
        comment: syn?.comment ?? p.muted,
        number: syn?.number ?? "#A65200",
        boolean: syn?.number ?? "#A65200",
        type: syn?.type ?? "#4338CA",
        property: syn?.property ?? syn?.prop ?? "#0E6B74",
        tag: syn?.tag ?? "#B42352",
        attr: syn?.attr ?? "#4338CA",
        operator: syn?.operator ?? "#1D4ED8",
        punctuation: syn?.punctuation ?? syn?.punct ?? p.muted,
        diffAdd: syn?.diffAdd ?? "#15803D",
        diffDel: syn?.diffDel ?? "#B91C1C",
        diffHunk: syn?.keyword ?? "#1D4ED8",
        heading: syn?.keyword ?? "#1D4ED8",
      };
  return map as unknown as Record<K, string>;
}

export function buildMobileViewerMdStyles(
  p: ViewerStylePaletteLike,
  scale: number,
  tokens: ViewerStyleTokensLike,
) {
  const base = 15 * scale;
  const { fonts, radius, space } = tokens;
  return {
    body: { color: p.ink, fontFamily: fonts.body, fontSize: base, lineHeight: base * 1.6 },
    strong: { fontFamily: fonts.bodyBold, fontWeight: "700" as const },
    em: { fontStyle: "italic" as const },
    heading1: { fontFamily: fonts.cute, fontSize: base * 1.4, lineHeight: base * 1.9, color: p.ink },
    heading2: { fontFamily: fonts.cute, fontSize: base * 1.25, lineHeight: base * 1.7, color: p.ink },
    heading3: { fontFamily: fonts.bodyBold, fontSize: base * 1.12, color: p.ink },
    link: { color: p.accentText },
    bullet_list_icon: { color: p.accentText, marginTop: 1 },
    ordered_list_icon: { color: p.accentText },
    code_inline: {
      fontFamily: fonts.mono,
      fontSize: base * 0.86,
      backgroundColor: p.surface3,
      color: p.ink,
      borderRadius: radius.xs,
      paddingHorizontal: 4,
    },
    fence: {
      fontFamily: fonts.mono,
      fontSize: 12.5 * scale,
      lineHeight: 12.5 * scale * 1.55,
      backgroundColor: p.surface2,
      color: p.ink,
      borderRadius: radius.sm,
      borderWidth: 1,
      borderColor: p.divider,
      padding: space.md,
    },
    code_block: {
      fontFamily: fonts.mono,
      fontSize: 12.5 * scale,
      backgroundColor: p.surface2,
      color: p.ink,
      borderRadius: radius.sm,
      padding: space.md,
      borderWidth: 0,
    },
    blockquote: {
      backgroundColor: p.surface2,
      borderLeftColor: p.accentText,
      borderLeftWidth: 3,
      paddingHorizontal: space.md,
      borderRadius: radius.xs,
    },
    hr: { backgroundColor: p.divider },
    table: { borderColor: p.divider, borderRadius: radius.xs },
    th: { padding: 6 },
    td: { padding: 6, borderColor: p.divider },
  };
}
