import {
  buildBrowserTabBadgeItems,
  type BrowserTabBadgeInput,
  type BrowserTabBadgeItem,
} from "../lib/browserTabBadges";

export interface BrowserTabIndexStripProps {
  pages: ReadonlyArray<BrowserTabBadgeInput>;
  maxVisible?: number;
  aiWorking?: boolean;
  onSelectPage?: (page: BrowserTabBadgeItem) => void;
  compact?: boolean;
  className?: string;
  ariaLabel?: string;
}

/**
 * Compact numbered (`1..6` + `+N`) tab index pill strip shared across
 * `AiBrowserTabPane`, `WorkbenchView` (`WebPane`), `BrowserSpacesHub`, and
 * `AiBrowserFloatingPiP`. Zero emojis; styled strictly with Pocket tokens.
 */
export function BrowserTabIndexStrip({
  pages,
  maxVisible = 6,
  aiWorking = false,
  onSelectPage,
  compact = false,
  className,
  ariaLabel = "标签页索引",
}: BrowserTabIndexStripProps) {
  const model = buildBrowserTabBadgeItems(pages, maxVisible);
  if (model.total === 0) return null;

  const rootCls = [
    "btab-strip",
    compact ? "is-compact" : "",
    aiWorking ? "is-ai-working" : "",
    className ?? "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div className={rootCls} role="tablist" aria-label={ariaLabel}>
      {aiWorking ? (
        <span
          className="btab-strip-ai-dot is-ai-working"
          title="AI 正在操作当前浏览器空间"
          aria-hidden="true"
        />
      ) : null}
      {model.visible.map((page) => {
        const tipParts = [
          `#${page.index}`,
          page.title || page.url || page.label,
        ].filter(Boolean);
        return (
          <button
            key={`${page.index}-${page.label}`}
            type="button"
            role="tab"
            data-tab-index={page.index}
            aria-selected={page.active}
            aria-current={page.active ? "page" : undefined}
            className={`btab-pill mono${page.active ? " is-active" : ""}${
              page.active && aiWorking ? " is-working" : ""
            }`}
            title={tipParts.join(" · ")}
            onClick={(e) => {
              e.stopPropagation();
              onSelectPage?.(page);
            }}
          >
            {page.index}
          </button>
        );
      })}
      {model.overflowCount > 0 ? (
        <span
          className="btab-overflow mono"
          title={`共 ${model.total} 个标签页，当前第 ${model.activeIndex} 页`}
        >
          +{model.overflowCount}
        </span>
      ) : null}
    </div>
  );
}
