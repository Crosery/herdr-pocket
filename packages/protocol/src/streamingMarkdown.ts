/** Rendering only: pass all text written so far, never a previous rendering. */
export function closeStreamingMarkdown(raw: string): string {
  if (!raw || !/[`~*\[]/.test(raw)) return raw;
  let fence: { marker: string; prefix: string } | undefined;
  let tail = 0;
  for (const row of raw.matchAll(/[^\n]*(?:\n|$)/g)) {
    const line = row[0].replace(/\r?\n$/, "");
    const marker = /^((?: {0,3}> ?)* {0,3})(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && !marker[3]!.trim() && marker[2]![0] === fence.marker[0] && marker[2]!.length >= fence.marker.length) {
        fence = undefined;
        tail = row.index + row[0].length;
      }
      continue;
    }
    if (marker && !(marker[2]![0] === "`" && marker[3]!.includes("`"))) {
      fence = { marker: marker[2]!, prefix: marker[1]! };
    } else if (row[0] && !line.trim()) {
      tail = row.index + row[0].length;
    }
  }
  if (fence) {
    const eol = raw.includes("\r\n") ? "\r\n" : "\n";
    return raw + (raw.endsWith("\n") ? "" : eol) + fence.prefix + fence.marker;
  }
  return raw.slice(0, tail) + finishParagraph(raw.slice(tail));
}

function finishParagraph(text: string): string {
  const open: string[] = [];
  const brackets: number[] = [];
  let code = "";
  let link: { from: number; labelEnd: number; depth: number } | undefined;
  for (let i = 0; i < text.length;) {
    const token = text[i]!;
    if (token === "\\" && !code) {
      i += 2;
      continue;
    }
    if (link) {
      if (token === "(") link.depth++;
      if (token === ")" && --link.depth === 0) link = undefined;
      i++;
      continue;
    }
    if (token === "`") {
      const start = i++;
      while (text[i] === "`") i++;
      const run = text.slice(start, i);
      if (!code) code = run;
      else if (code === run) code = "";
      continue;
    }
    if (code) {
      i++;
      continue;
    }
    if (token === "[") brackets.push(i);
    if (token === "]" && brackets.length) {
      const from = brackets.pop()!;
      if (text[i + 1] === "(") {
        link = { from, labelEnd: i, depth: 1 };
        i += 2;
        continue;
      }
    }
    if (token !== "*" && token !== "~") {
      i++;
      continue;
    }
    const start = i++;
    while (text[i] === token) i++;
    let n = i - start;
    const left = text[start - 1], right = text[i];
    if (left && !/\s/.test(left)) {
      while (open.length && open.at(-1)![0] === token && open.at(-1)!.length <= n) {
        n -= open.pop()!.length;
      }
    }
    // A list bullet, horizontal rule, or arithmetic operator is not emphasis.
    if ((right && /\s/.test(right)) || (!right && (!left || /\s/.test(left)))) continue;
    if (n >= 2) {
      open.push(token.repeat(2));
      n -= 2;
    }
    if (n === 1 && token === "*") open.push("*");
  }
  if (link) {
    const image = text[link.from - 1] === "!" && text[link.from - 2] !== "\\";
    text = text.slice(0, link.from - Number(image)) + text.slice(link.from + 1, link.labelEnd);
  }
  if (code) text += code;
  if (!open.length) return text;
  const body = text.trimEnd();
  return body + open.reverse().join("") + text.slice(body.length);
}
