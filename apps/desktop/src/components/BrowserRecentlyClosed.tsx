import { useState } from "react";
import { History, RotateCcw, X } from "lucide-react";
import { forgetRecentBrowserSpace, restoreRecentBrowserSpace, type BrowserSpace } from "../lib/browserSpaces";
import { PocketButton, PocketIconButton } from "./PocketUI";
import "../styles/browser-recent.css";

export function filterRecentlyClosed(spaces: readonly BrowserSpace[] | undefined, query: string) {
  const term = query.trim().toLowerCase();
  return (spaces ?? []).filter((sp) => !term || [sp.name, sp.tabs[0]?.title, sp.tabs[0]?.url]
    .some(text => text?.toLowerCase().includes(term)));
}

function labelFor(sp: BrowserSpace) {
  const tab = sp.tabs[0];
  let site = "";
  try {
    const u = new URL(tab?.url ?? "");
    site = u.protocol === "file:" ? "本地文件" : u.host;
  } catch { /* Invalid URLs need no secondary label. */ }
  const label = [tab?.title, sp.name].find(s => s && s !== tab?.url && !/^(https?|file):/i.test(s));
  return { label: label || site || "新标签页", site: label && label !== site ? site : "" };
}

/** Only lightweight local history. Never open a WebView or fetch a favicon on render. */
export function BrowserRecentlyClosed({ entries, onRestore }: {
  entries: readonly BrowserSpace[];
  onRestore: (space: BrowserSpace) => void;
}) {
  const [limit, setLimit] = useState(4);
  const [removing, setRemoving] = useState<string>();
  if (!entries.length) return null;
  return <section className="bh-recent" aria-label="最近关闭">
    <div className="bh-recent-heading">
      <History size={14} aria-hidden="true" />
      <span>最近关闭</span>
      <span className="bh-recent-count">{entries.length}</span>
      {entries.length > 4 && <button type="button" className="bh-recent-more"
        onClick={() => setLimit(limit >= entries.length ? 4 : limit + 12)}>
        {limit >= entries.length ? "收起" : "查看更多"}
      </button>}
    </div>
    <div className="bh-recent-list">
      {entries.slice(0, limit).map(sp => {
        const { label, site } = labelFor(sp);
        return <div className="bh-recent-entry" key={sp.id}>
          <button type="button" className="bh-recent-open" aria-label={`重新打开 ${label} ${site}`.trim()}
            onClick={() => {
              const next = restoreRecentBrowserSpace(sp.id);
              if (next) onRestore(next);
            }}>
            <RotateCcw size={13} aria-hidden="true" />
            <span>{label}</span>
            {site && <small>{site}</small>}
          </button>
          {removing === sp.id ? <>
            <PocketButton size="sm" variant="soft" onClick={() => setRemoving(undefined)}>取消</PocketButton>
            <PocketButton size="sm" variant="soft" onClick={() => {
              setRemoving(undefined);
              forgetRecentBrowserSpace(sp.id);
            }}>确认移除</PocketButton>
          </> : <PocketIconButton size="sm" tooltip="从最近关闭中移除" aria-label={`从最近关闭中移除 ${label}`}
            onClick={() => setRemoving(sp.id)}><X size={13} /></PocketIconButton>}
        </div>;
      })}
    </div>
  </section>;
}
