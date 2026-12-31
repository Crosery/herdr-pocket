import { useState } from "react";
import { History, RotateCcw, Trash2, X } from "lucide-react";
import {
  clearRecentBrowserSpaces,
  forgetRecentBrowserSpace,
  restoreRecentBrowserSpace,
  type BrowserSpace,
} from "../lib/browserSpaces";
import { formatSpaceDisplayTitle } from "../lib/browserSpaceDisplay";
import { PocketButton, PocketIconButton } from "./PocketUI";
import "../styles/browser-recent.css";

export function filterRecentlyClosed(spaces: readonly BrowserSpace[] | undefined, query: string) {
  const term = query.trim().toLowerCase();
  return (spaces ?? []).filter(
    (sp) =>
      !term ||
      [sp.name, sp.tabs[0]?.title, sp.tabs[0]?.url].some((text) => text?.toLowerCase().includes(term)),
  );
}

/** Only lightweight local history. Never open a WebView or fetch a favicon on render. */
export function BrowserRecentlyClosed({
  entries,
  onRestore,
  onCleared,
}: {
  entries: readonly BrowserSpace[];
  onRestore: (space: BrowserSpace) => void;
  onCleared?: (count: number) => void;
}) {
  const [limit, setLimit] = useState(4);
  const [removing, setRemoving] = useState<string>();
  const [confirmClearAll, setConfirmClearAll] = useState(false);

  if (!entries.length) return null;

  return (
    <section className="bh-recent" aria-label="最近关闭" data-testid="browser-recently-closed">
      <div className="bh-recent-heading">
        <div className="bh-recent-heading-left">
          <History size={14} aria-hidden="true" />
          <span>最近关闭</span>
          <span className="bh-recent-count mono">{entries.length}</span>
        </div>
        <div className="bh-recent-heading-actions">
          {entries.length > 4 ? (
            <button
              type="button"
              className="bh-recent-more"
              onClick={() => setLimit(limit >= entries.length ? 4 : limit + 12)}
            >
              {limit >= entries.length ? "收起" : "查看更多"}
            </button>
          ) : null}
          {confirmClearAll ? (
            <span className="bh-recent-confirm-group">
              <PocketButton size="sm" variant="ghost" onClick={() => setConfirmClearAll(false)}>
                取消
              </PocketButton>
              <PocketButton
                size="sm"
                variant="danger"
                data-testid="browser-recent-confirm-clear-all"
                onClick={() => {
                  setConfirmClearAll(false);
                  const cleared = clearRecentBrowserSpaces();
                  onCleared?.(cleared);
                }}
              >
                确认清空
              </PocketButton>
            </span>
          ) : (
            <button
              type="button"
              className="bh-recent-clear"
              data-testid="browser-recent-clear-all"
              onClick={() => setConfirmClearAll(true)}
            >
              <Trash2 size={12} aria-hidden="true" />
              <span>清空历史</span>
            </button>
          )}
        </div>
      </div>

      <div className="bh-recent-list">
        {entries.slice(0, limit).map((sp) => {
          const tab = sp.tabs[0];
          const { title, domain } = formatSpaceDisplayTitle({
            spaceName: sp.name,
            pageTitle: tab?.title,
            url: tab?.url,
          });
          return (
            <div className="bh-recent-entry" key={sp.id} data-testid={`browser-recent-item-${sp.id}`}>
              <button
                type="button"
                className="bh-recent-open"
                aria-label={`重新打开 ${title} ${domain}`.trim()}
                onClick={() => {
                  const next = restoreRecentBrowserSpace(sp.id);
                  if (next) onRestore(next);
                }}
              >
                <RotateCcw size={13} aria-hidden="true" />
                <span className="bh-recent-title">{title}</span>
                {domain ? <small className="bh-recent-domain mono">{domain}</small> : null}
              </button>
              {removing === sp.id ? (
                <span className="bh-recent-confirm-group">
                  <PocketButton size="sm" variant="soft" onClick={() => setRemoving(undefined)}>
                    取消
                  </PocketButton>
                  <PocketButton
                    size="sm"
                    variant="danger"
                    onClick={() => {
                      setRemoving(undefined);
                      forgetRecentBrowserSpace(sp.id);
                    }}
                  >
                    确认移除
                  </PocketButton>
                </span>
              ) : (
                <PocketIconButton
                  size="sm"
                  tooltip="从最近关闭中移除"
                  aria-label={`从最近关闭中移除 ${title}`}
                  onClick={() => setRemoving(sp.id)}
                >
                  <X size={13} />
                </PocketIconButton>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}
