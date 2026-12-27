/**
 * Read-only Advisor consultation surface rendered as a flat editorial continuation
 * inside `AssistantProjectProxyCard` (zero nested card frame or loud colored banner).
 * - Preserves the exact 5-column `<thead>` contract, read-only attribution, and 0 time estimates.
 * - Adapts seamlessly via `@container proxy-card` from a hairline horizontal 5-column table on wide
 *   screens to readable inline key-value option stacks on narrow / 1.6x viewports.
 * - Defensively handles null/partial/malformed payloads with zero crashes.
 */
import { memo, useState } from "react";
import { Check, ChevronDown, ChevronUp, ShieldCheck } from "lucide-react";
import {
  ADVISOR_COLUMN_LABELS,
  ADVISOR_READ_ONLY_BADGE_LABEL,
  ADVISOR_TABLE_COLUMNS,
  type AdvisorOptionRow,
  type AdvisorRecommendationTable,
} from "@herdr-pocket/protocol";

export interface AdvisorConsultCardProps {
  table: AdvisorRecommendationTable | null | undefined;
  onAdoptOption?: (optionLabel: string) => void;
  onCollapse?: () => void;
  defaultCollapsed?: boolean;
}

export const AdvisorConsultCard = memo(function AdvisorConsultCard({
  table,
  onAdoptOption,
  onCollapse,
  defaultCollapsed = false,
}: AdvisorConsultCardProps) {
  const [collapsed, setCollapsed] = useState(defaultCollapsed);

  const safeTable = table && typeof table === "object" ? table : null;
  const rows: AdvisorOptionRow[] = Array.isArray(safeTable?.rows)
    ? safeTable.rows.filter((r): r is AdvisorOptionRow => Boolean(r && typeof r === "object"))
    : [];
  const badgeLabel =
    typeof safeTable?.badgeLabel === "string" && safeTable.badgeLabel.trim()
      ? safeTable.badgeLabel
      : ADVISOR_READ_ONLY_BADGE_LABEL;
  const preferredOption =
    typeof safeTable?.preferredOption === "string" && safeTable.preferredOption.trim()
      ? safeTable.preferredOption
      : rows[0]?.option ?? "";
  const plainLanguageSummary =
    typeof safeTable?.plainLanguageSummary === "string" && safeTable.plainLanguageSummary.trim()
      ? safeTable.plainLanguageSummary
      : "暂无顾问摘要说明，本角色仅作只读参考。";

  if (!safeTable) {
    return (
      <div data-testid="advisor-consult-card" className="asst-adv-flat is-empty">
        暂无顾问对比数据
      </div>
    );
  }

  const handleToggleCollapse = () => {
    if (onCollapse) {
      onCollapse();
      return;
    }
    setCollapsed((v) => !v);
  };

  const isExpanded = onCollapse ? true : !collapsed;

  return (
    <div data-testid="advisor-consult-card" className="asst-adv-flat">
      <div className="asst-adv-head">
        <div className="asst-adv-title-group">
          <strong className="asst-adv-title">方案对比</strong>
          <span data-testid="advisor-readonly-badge" className="asst-adv-readonly">
            <ShieldCheck size={12} aria-hidden="true" />
            <span>{badgeLabel}</span>
          </span>
        </div>
        <button
          type="button"
          className="asst-proxy-text-act asst-adv-collapse-btn"
          data-testid="advisor-card-collapse-btn"
          onClick={handleToggleCollapse}
        >
          {isExpanded ? <ChevronUp size={12.5} aria-hidden="true" /> : <ChevronDown size={12.5} aria-hidden="true" />}
          <span>{isExpanded ? "收起对比" : "展开对比"}</span>
        </button>
      </div>

      <div data-testid="advisor-preferred-strip" className="asst-adv-lead">
        <div className="asst-adv-lead-copy">
          <div className="asst-adv-lead-headline">
            倾向建议：{preferredOption || "待补充"}
          </div>
          <div className="asst-adv-lead-reason">{plainLanguageSummary}</div>
        </div>
        {onAdoptOption && preferredOption ? (
          <button
            type="button"
            className="asst-adv-adopt-btn"
            data-testid="advisor-adopt-preferred-btn"
            onClick={() => onAdoptOption(preferredOption)}
          >
            <Check size={12} aria-hidden="true" />
            <span>采纳此倾向</span>
          </button>
        ) : null}
      </div>

      {isExpanded ? (
        rows.length === 0 ? (
          <div className="asst-adv-empty">当前没有可对比的备选方案。</div>
        ) : (
          <div className="asst-adv-table-wrap">
            <table data-testid="advisor-five-col-table" className="asst-adv-table">
              <colgroup>
                <col className="asst-adv-col-option" />
                <col className="asst-adv-col-pros" />
                <col className="asst-adv-col-cons" />
                <col className="asst-adv-col-blast" />
                <col className="asst-adv-col-rec" />
              </colgroup>
              <thead>
                <tr>
                  {ADVISOR_TABLE_COLUMNS.map((col) => (
                    <th key={col} scope="col">
                      {ADVISOR_COLUMN_LABELS[col]}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((row, idx) => {
                  const isPreferred = Boolean(preferredOption && row.option === preferredOption);
                  return (
                    <tr
                      key={`${row.option ?? "opt"}-${idx}`}
                      className={isPreferred ? "is-preferred" : undefined}
                    >
                      {ADVISOR_TABLE_COLUMNS.map((col) => (
                        <td
                          key={col}
                          data-col={col}
                          data-label={ADVISOR_COLUMN_LABELS[col]}
                          className={col === "option" ? "is-option-cell" : "is-detail-cell"}
                        >
                          {typeof row[col] === "string" ? row[col] : ""}
                        </td>
                      ))}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )
      ) : null}
    </div>
  );
});
