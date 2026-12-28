import { useMemo, useState, type MouseEvent } from "react";
import { ArrowUpRight, Check, Copy } from "lucide-react";
import { copyToClipboard, openExternalUrl } from "./bridge";
import { isSafeLinkUrl } from "./markdownHtmlAst";
import { HighlightedCodeBlock } from "./syntaxHighlight";

// Only literal web addresses. URL() alone would normalize controls,
// power-user placeholders and credential-like forms into other destinations.
const SCHEME = /https?:\/\//i;
export function literalWebAddress(text: string): string | null {
  const scheme = /^https?:\/\/([^/?#]+)/i.exec(text);
  if (!scheme || scheme[1]!.includes("@") || SCHEME.test(text.slice(scheme[0].indexOf(":") + 3)) ||
      /[\s\p{Cc}\p{Cf}\\"<>{}`…]/u.test(text) || text.includes("...") || !isSafeLinkUrl(text)) return null;
  try {
    const url = new URL(text);
    return url.hostname && !url.username && !url.password ? text : null;
  } catch {
    return null;
  }
}

// A plain URL, a GET request or a labelled/quoted value is unambiguous.
// Avoid a catch-all URL regexp over source lines: long runs of spaces in
// code must not backtrack, read-only samples must not become commands.
function addressLine(line: string, start: number) {
  let label = line.slice(0, start).trim();
  let value = line.slice(start).trimEnd();
  const quote = label.at(-1);
  if (quote === "'" || quote === '"' || quote === "<") {
    label = label.slice(0, -1).trimEnd();
    if (/[,;]$/.test(value)) value = value.slice(0, -1).trimEnd();
    if (!value.endsWith(quote === "<" ? ">" : quote)) return null;
    value = value.slice(0, -1);
  }
  if (label && label !== "GET") {
    if (!/[:=：]$/.test(label)) return null;
    const key = label.slice(0, -1).trim();
    if (!/^(?:[\p{L}\p{N}_.$ -]+|"[\w.-]+"|'[\w.-]+')$/u.test(key)) return null;
  }
  return literalWebAddress(value);
}

export function singleCodeAddress(code: string): string | null {
  let found: string | null = null;
  for (const line of code.split("\n")) {
    const start = line.search(SCHEME);
    if (start < 0) continue;
    const url = addressLine(line, start);
    if (!url || (found && found !== url)) return null;
    found = url;
  }
  return found;
}

const linkHint = "在浏览器中打开 · 桌面端按住 Alt 点击可在工作台打开";

function openCodeLink(event: MouseEvent<HTMLElement>, url: string) {
  event.preventDefault();
  event.stopPropagation();
  // Match the terminal's modifier. H5 and mobile don't mount a tab workbench.
  if (event.altKey && event.currentTarget.closest(".v3")) {
    void import("../shell/shellStore").then(({ openWebTab }) => openWebTab(url));
  } else {
    void openExternalUrl(url);
  }
}

export function CodeLink({ href }: { href: string }) {
  return (
    <a href={href} target="_blank" className="md-link md-code-link" rel="noopener noreferrer"
       title={linkHint} onClick={event => openCodeLink(event, href)}>
      <code className="md-code">{href}</code>
    </a>
  );
}

export function StandardCodeFence({ lang, code, active }: { lang: string; code: string; active: boolean }) {
  const [copied, setCopied] = useState(false);
  const href = useMemo(() => active ? null : singleCodeAddress(code), [active, code]);
  return (
    <div className="md-pre-wrap">
      <div className="md-pre-head">
        <span className="md-pre-lang mono" title={lang || undefined}>{lang || "text"}</span>
        {href && (
          <button type="button" className="md-pre-open" title={href + "\n" + linkHint} onClick={event => openCodeLink(event, href)}>
            <ArrowUpRight size={13} aria-hidden />
            <span>打开链接</span>
          </button>
        )}
        <button
          type="button"
          className="md-pre-copy"
          aria-label="复制代码"
          title="复制代码"
          onClick={() => {
            void copyToClipboard(code).then((ok) => {
              if (!ok) return;
              setCopied(true);
              window.setTimeout(() => setCopied(false), 1400);
            });
          }}
        >
          {copied ? <Check size={12} /> : <Copy size={12} />}
          <span>{copied ? "已复制" : "复制"}</span>
        </button>
      </div>
      <HighlightedCodeBlock code={code} language={lang} className="md-pre mono" />
    </div>
  );
}
