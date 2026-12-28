// Four spaces at the root are an indented code block in CommonMark. When
// a thumbnail breaks up a list, the original list parent is no longer in
// the same Markdown document. Rebase just orphaned list runs, not all
// indented lines, so child content retains its relative indentation.
const LIST_ITEM = /^( *)(?:[-+*]|\d{1,9}[.)])[ \t]+\S/;
const CODE_INDENT = 4;

export function joinImageBoundaryText(lines: readonly string[]): string {
  let offset = 0;
  let previousBlank = true;
  let keep = false;
  return lines.map(line => {
    if (keep) return line;
    if (!line.trim()) {
      previousBlank = true;
      return line;
    }
    const marker = LIST_ITEM.exec(line);
    if (marker) {
      const spaces = marker[1]!.length;
      if (spaces < CODE_INDENT) keep = true; // a real parent in this fragment
      else if (offset || previousBlank) offset = offset ? Math.min(spaces, offset) : spaces;
    } else if (previousBlank || !line.startsWith(" ".repeat(offset))) {
      offset = 0;
    }
    const result = keep ? line : line.slice(offset);
    // Ambiguous contexts are code until the next real media boundary.
    if (/^[ \t]*(?:`{3}|~{3})/.test(line) ||
        (!offset && previousBlank && /^(?: {4}|\t)/.test(line))) keep = true;
    previousBlank = false;
    return result;
  }).join("\n");
}

// The longest accepted image/video extension is four letters. Carry the
// dot too: chunk boundaries can bisect an extension. A hit is only a hint;
// the full, fence-aware parser still decides what can be displayed.
const EXTENSION_OVERLAP = ".webp".length;

export function createMediaProbe(test: (text: string) => boolean) {
  let previous = "";
  let possible = false;
  return (text: string) => {
    if (text === previous) return possible;
    const append = text.startsWith(previous);
    if (!append || !possible) {
      const start = append ? Math.max(0, previous.length - EXTENSION_OVERLAP) : 0;
      possible = test(text.slice(start));
    }
    previous = text;
    return possible;
  };
}
