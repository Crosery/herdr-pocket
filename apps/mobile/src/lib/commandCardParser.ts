/**
 * Structured parser for ChatUI captured slash-command outputs (e.g. `/session`, `/status`,
 * `/context`, `/model`, `/help`), turning plain terminal text into clean read-only metadata
 * rows and selectable list cards with raw-text fallback.
 */

export interface CommandCardField {
  key: string;
  value: string;
  copyable: boolean;
}

export interface CommandCardListItem {
  id: string;
  label: string;
  meta?: string;
  active: boolean;
  index?: number;
}

export interface ParsedCommandCard {
  kind: "structured" | "raw";
  title?: string;
  fields: CommandCardField[];
  items: CommandCardListItem[];
  notes: string[];
  rawLines: string[];
}

const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_CSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const KV_LINE_RE = /^([A-Za-z\u4e00-\u9fff][A-Za-z0-9\u4e00-\u9fff _./-]{0,28})\s*[:：]\s+(.+)$/;
const ACTIVE_LIST_RE = /^(?:[▸▶❯>*●•]|\[[xX*]\]|\(\*\))\s+(.+)$/;
const NUMBERED_LIST_RE = /^(\d{1,3})[.)]\s+(.+)$/;
const BULLET_LIST_RE = /^[-–—•·]\s+(.+)$/;
const COPYABLE_KEY_RE = /(?:id|path|cwd|dir|session|branch|commit|hash|url|file|路径|目录|会话|分支)/i;
const COPYABLE_VAL_RE = /^(?:\/|~\/|[A-Za-z]:\\|https?:\/\/|[a-f0-9]{7,64}$)/i;
const BORDER_ONLY_RE = /^[\s─━═\-_=+|┌┐└┘├┤┬┴┼╭╮╰╯]+$/;
const META_SPLIT_RE = /\s+(?:·|\||—|--)\s+/;

const MAX_KEY_CHARS = 32;

export function stripCommandAnsi(raw: string): string {
  return raw.replace(ANSI_OSC_RE, "").replace(ANSI_CSI_RE, "").replace(/\r/g, "");
}

function splitItemMeta(text: string): { label: string; meta?: string } {
  const trimmed = text.trim();
  const m = META_SPLIT_RE.exec(trimmed);
  if (!m || m.index <= 0) return { label: trimmed };
  const label = trimmed.slice(0, m.index).trim();
  const meta = trimmed.slice(m.index + m[0].length).trim();
  return meta ? { label, meta } : { label: trimmed };
}

/**
 * Parses captured command text into structured metadata fields and/or list items.
 * Falls back to `kind: "raw"` whenever no clear structure is present so arbitrary logs
 * still render cleanly in monospace.
 */
export function parseCommandCardOutput(command: string, rawOutput: string): ParsedCommandCard {
  const clean = stripCommandAnsi(rawOutput || "");
  const rawLines = clean
    .split("\n")
    .map((l) => l.replace(/\s+$/, ""))
    .filter((l, idx, arr) => l.trim().length > 0 || (idx > 0 && arr[idx - 1]!.trim().length > 0));

  while (rawLines.length > 0 && !rawLines[0]!.trim()) rawLines.shift();
  while (rawLines.length > 0 && !rawLines[rawLines.length - 1]!.trim()) rawLines.pop();

  const fields: CommandCardField[] = [];
  const items: CommandCardListItem[] = [];
  const notes: string[] = [];
  let title: string | undefined;

  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i]!.trim();
    if (!line || BORDER_ONLY_RE.test(line)) continue;

    // Leading section header (e.g. "Session Info" or "## Current Session")
    if (i === 0 && /^#{1,3}\s+/.test(line)) {
      title = line.replace(/^#{1,3}\s+/, "").trim();
      continue;
    }

    const activeMatch = ACTIVE_LIST_RE.exec(line);
    if (activeMatch) {
      const body = activeMatch[1]!.trim();
      const numberedInside = NUMBERED_LIST_RE.exec(body);
      const { label, meta } = splitItemMeta(numberedInside ? numberedInside[2]! : body);
      items.push({
        id: `item-${items.length}`,
        label,
        ...(meta ? { meta } : {}),
        active: true,
        ...(numberedInside ? { index: Number.parseInt(numberedInside[1]!, 10) } : {}),
      });
      continue;
    }

    const numMatch = NUMBERED_LIST_RE.exec(line);
    if (numMatch) {
      const body = numMatch[2]!.trim();
      const isActive = /\((?:current|active|当前)\)|\[(?:current|active|当前)\]/i.test(body);
      const { label, meta } = splitItemMeta(body);
      items.push({
        id: `item-${items.length}`,
        label,
        ...(meta ? { meta } : {}),
        active: isActive,
        index: Number.parseInt(numMatch[1]!, 10),
      });
      continue;
    }

    const bulletMatch = BULLET_LIST_RE.exec(line);
    if (bulletMatch) {
      const body = bulletMatch[1]!.trim();
      const kvInside = KV_LINE_RE.exec(body);
      if (kvInside && kvInside[1]!.trim().length <= MAX_KEY_CHARS) {
        const key = kvInside[1]!.trim();
        const value = kvInside[2]!.trim();
        fields.push({
          key,
          value,
          copyable: COPYABLE_KEY_RE.test(key) || COPYABLE_VAL_RE.test(value),
        });
      } else {
        const isActive = /\((?:current|active|当前)\)|\[(?:current|active|当前)\]/i.test(body);
        const { label, meta } = splitItemMeta(body);
        items.push({
          id: `item-${items.length}`,
          label,
          ...(meta ? { meta } : {}),
          active: isActive,
        });
      }
      continue;
    }

    const kvMatch = KV_LINE_RE.exec(line);
    if (kvMatch && kvMatch[1]!.trim().length <= MAX_KEY_CHARS && !/^https?$/i.test(kvMatch[1]!.trim())) {
      const key = kvMatch[1]!.trim();
      const value = kvMatch[2]!.trim();
      fields.push({
        key,
        value,
        copyable: COPYABLE_KEY_RE.test(key) || COPYABLE_VAL_RE.test(value),
      });
      continue;
    }

    notes.push(line);
  }

  const cmdLower = command.trim().toLowerCase();
  const isKnownStructuredCmd = /^\/(?:session|status|context|model|models|resume|help)\b/.test(cmdLower);
  const structuredCount = fields.length + items.length;
  const hasStrongStructure =
    structuredCount >= 2 || (isKnownStructuredCmd && structuredCount >= 1);

  return {
    kind: hasStrongStructure ? "structured" : "raw",
    ...(title ? { title } : {}),
    fields,
    items,
    notes,
    rawLines,
  };
}
