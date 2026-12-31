/** Maximum snippet lines included inside a single quoted code block to keep prompts concise. */
export const FILE_LINE_QUOTE_MAX_SNIPPET_LINES = 40;
/** Maximum characters included inside a single quoted code block. */
export const FILE_LINE_QUOTE_MAX_SNIPPET_CHARS = 2_400;

export interface FileLineQuoteEvent {
  filePath: string;
  startLine: number;
  endLine: number;
  ref: string;
  selectedText: string;
  payload: string;
}

/**
 * Formats an inline `@path:Lstart-Lend` (or `@path:Lline`) reference token for
 * composer prompt injection.
 */
export function formatFileLineQuoteRef(
  filePath: string,
  startLine: number,
  endLine?: number,
): string {
  const cleanPath = (filePath || "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "");
  const start = Math.max(1, Math.floor(Number.isFinite(startLine) ? startLine : 1));
  const end =
    typeof endLine === "number" && Number.isFinite(endLine)
      ? Math.max(start, Math.floor(endLine))
      : start;
  const rangePart = end > start ? `L${start}-L${end}` : `L${start}`;
  return cleanPath ? `@${cleanPath}:${rangePart}` : `@${rangePart}`;
}

/**
 * Computes a CommonMark-safe backtick fence strictly longer than any backtick
 * run present in `text`, so quoting Markdown containing both triple backticks
 * and tildes (`~~~`) can never break the outer code block.
 */
export function computeSafeCodeFence(text: string): string {
  let maxRun = 0;
  const matches = text.match(/`+/g);
  if (matches) {
    for (const run of matches) {
      if (run.length > maxRun) maxRun = run.length;
    }
  }
  return "`".repeat(Math.max(3, maxRun + 1));
}

/**
 * Builds the quote payload (`@path:L12-L28` + bounded fenced snippet) ready to
 * be merged into an agent composer draft.
 */
export function buildFileLineQuotePayload(input: {
  filePath: string;
  startLine: number;
  endLine?: number;
  selectedText?: string;
  maxSnippetLines?: number;
  maxSnippetChars?: number;
}): FileLineQuoteEvent {
  const start = Math.max(1, Math.floor(Number.isFinite(input.startLine) ? input.startLine : 1));
  const end =
    typeof input.endLine === "number" && Number.isFinite(input.endLine)
      ? Math.max(start, Math.floor(input.endLine))
      : start;
  const ref = formatFileLineQuoteRef(input.filePath, start, end);
  const maxLines =
    typeof input.maxSnippetLines === "number" && input.maxSnippetLines > 0
      ? Math.floor(input.maxSnippetLines)
      : FILE_LINE_QUOTE_MAX_SNIPPET_LINES;
  const maxChars =
    typeof input.maxSnippetChars === "number" && input.maxSnippetChars > 0
      ? Math.floor(input.maxSnippetChars)
      : FILE_LINE_QUOTE_MAX_SNIPPET_CHARS;

  const rawText = (input.selectedText ?? "").replace(/\r\n?/g, "\n").trimEnd();
  if (!rawText.trim()) {
    return {
      filePath: input.filePath,
      startLine: start,
      endLine: end,
      ref,
      selectedText: "",
      payload: ref,
    };
  }

  const lines = rawText.split("\n");
  let snippet = lines.slice(0, maxLines).join("\n");
  const omittedLines = Math.max(0, lines.length - maxLines);
  if (snippet.length > maxChars) {
    snippet = `${snippet.slice(0, maxChars)}\n… (已截断过长内容)`;
  } else if (omittedLines > 0) {
    snippet = `${snippet}\n… (已省略其余 ${omittedLines} 行)`;
  }

  const fence = computeSafeCodeFence(snippet);
  const payload = `${ref}\n${fence}\n${snippet}\n${fence}`;
  return {
    filePath: input.filePath,
    startLine: start,
    endLine: end,
    ref,
    selectedText: rawText,
    payload,
  };
}

/**
 * Merges a file quote into an existing composer draft WITHOUT overwriting or
 * discarding text the user has already typed.
 */
export function mergeQuoteIntoComposerDraft(existingDraft: string, quoteText: string): string {
  const quote = (quoteText || "").trim();
  if (!quote) return existingDraft;
  if (!existingDraft || !existingDraft.trim()) {
    return `${quote}\n`;
  }
  const sep = existingDraft.endsWith("\n\n")
    ? ""
    : existingDraft.endsWith("\n")
      ? "\n"
      : "\n\n";
  return `${existingDraft}${sep}${quote}\n`;
}

function findLineNumberForNode(node: Node | null, root: HTMLElement): number | null {
  let cur: Node | null = node;
  while (cur && cur !== root) {
    if (cur instanceof HTMLElement) {
      const attr = cur.getAttribute("data-cv-line");
      if (attr) {
        const parsed = Number(attr);
        if (Number.isInteger(parsed) && parsed >= 1) return parsed;
      }
    }
    cur = cur.parentNode;
  }
  return null;
}

/**
 * Resolves a browser text selection inside `VirtualizedCodeViewer` into a
 * normalized 1-based inclusive line range plus selected snippet text.
 */
export function resolveDomSelectionLineRange(
  containerEl: HTMLElement | null,
  domSelection: Selection | null,
): { startLine: number; endLine: number; selectedText: string } | null {
  if (!containerEl || !domSelection || domSelection.isCollapsed || domSelection.rangeCount === 0) {
    return null;
  }
  const range = domSelection.getRangeAt(0);
  if (!containerEl.contains(range.startContainer) || !containerEl.contains(range.endContainer)) {
    return null;
  }
  const selectedText = domSelection.toString();
  if (!selectedText.trim()) return null;
  const a = findLineNumberForNode(range.startContainer, containerEl);
  const b = findLineNumberForNode(range.endContainer, containerEl);
  if (a === null && b === null) return null;
  const startLine = Math.min(a ?? b!, b ?? a!);
  const endLine = Math.max(a ?? b!, b ?? a!);
  return { startLine, endLine, selectedText };
}
