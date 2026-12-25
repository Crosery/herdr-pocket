/**
 * Read-only Advisor consultation card rendering the mandatory 5-column conditional
 * recommendation table, preferred option highlight, and explicit read-only badge.
 * Defensively handles null/partial/malformed payloads with zero crashes.
 */
import { memo, useState } from "react";
import { Check, ChevronDown, ChevronUp, Scale, ShieldCheck } from "lucide-react";
import {
  ADVISOR_COLUMN_LABELS,
  ADVISOR_READ_ONLY_BADGE_LABEL,
  ADVISOR_TABLE_COLUMNS,
  type AdvisorOptionRow,
  type AdvisorRecommendationTable,
} from "@herdr-pocket/protocol";
import { PocketBadge, PocketButton, fs } from "./PocketUI";

export interface AdvisorConsultCardProps {
  table: AdvisorRecommendationTable | null | undefined;
  onAdoptOption?: (optionLabel: string) => void;
  defaultCollapsed?: boolean;
}

export const AdvisorConsultCard = memo(function AdvisorConsultCard({
  table,
  onAdoptOption,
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
      <div
        data-testid="advisor-consult-card"
        style={{
          marginTop: 10,
          borderRadius: 12,
          border: "1px solid var(--divider)",
          background: "var(--surface-2)",
          padding: "10px 12px",
          fontSize: fs(12),
          color: "var(--muted)",
        }}
      >
        暂无顾问对比数据
      </div>
    );
  }

  return (
    <div
      data-testid="advisor-consult-card"
      style={{
        marginTop: 10,
        borderRadius: 12,
        border: "1px solid var(--divider)",
        background: "var(--surface-2)",
        padding: "10px 12px",
        display: "flex",
        flexDirection: "column",
        gap: 8,
        minWidth: 0,
        maxWidth: "100%",
        boxSizing: "border-box",
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          flexWrap: "wrap",
          minWidth: 0,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", minWidth: 0 }}>
          <Scale size={14} style={{ color: "var(--accent-text)", flexShrink: 0 }} />
          <strong style={{ fontSize: fs(12.5), color: "var(--ink)" }}>方案选型对比</strong>
          <span data-testid="advisor-readonly-badge">
            <PocketBadge tone="pink">
              <ShieldCheck size={11} style={{ marginRight: 3, verticalAlign: "-1px" }} />
              <span>{badgeLabel}</span>
            </PocketBadge>
          </span>
        </div>
        <PocketButton
          size="sm"
          variant="ghost"
          data-testid="advisor-card-collapse-btn"
          onClick={() => setCollapsed((v) => !v)}
        >
          {collapsed ? <ChevronDown size={12} /> : <ChevronUp size={12} />}
          <span>{collapsed ? "展开对比表" : "收起对比表"}</span>
        </PocketButton>
      </div>

      <div
        data-testid="advisor-preferred-strip"
        style={{
          borderRadius: 8,
          background: "var(--accent-soft)",
          border: "1px solid var(--line-pink)",
          padding: "7px 10px",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          flexWrap: "wrap",
          minWidth: 0,
        }}
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 0, flex: 1 }}>
          <span style={{ fontSize: fs(12), fontWeight: 600, color: "var(--accent-text)", overflowWrap: "anywhere" }}>
            倾向建议：{preferredOption || "待补充"}
          </span>
          <span style={{ fontSize: fs(11.5), color: "var(--ink)", overflowWrap: "anywhere" }}>
            {plainLanguageSummary}
          </span>
        </div>
        {onAdoptOption && preferredOption ? (
          <PocketButton
            size="sm"
            variant="soft"
            data-testid="advisor-adopt-preferred-btn"
            onClick={() => onAdoptOption(preferredOption)}
          >
            <Check size={12} />
            <span>采纳此倾向</span>
          </PocketButton>
        ) : null}
      </div>

      {!collapsed ? (
        rows.length === 0 ? (
          <div style={{ fontSize: fs(11.5), color: "var(--muted)", padding: "6px 2px" }}>
            当前没有可对比的备选方案。
          </div>
        ) : (
          <div
            style={{
              width: "100%",
              maxWidth: "100%",
              overflowX: "auto",
              borderRadius: 8,
              border: "1px solid var(--divider)",
              background: "var(--surface)",
            }}
          >
            <table
              data-testid="advisor-five-col-table"
              style={{
                width: "100%",
                minWidth: 560,
                borderCollapse: "collapse",
                tableLayout: "fixed",
                fontSize: fs(11.5),
              }}
            >
              <colgroup>
                <col style={{ width: "17%" }} />
                <col style={{ width: "21%" }} />
                <col style={{ width: "21%" }} />
                <col style={{ width: "20%" }} />
                <col style={{ width: "21%" }} />
              </colgroup>
              <thead>
                <tr style={{ background: "var(--surface-2)", borderBottom: "1px solid var(--divider)" }}>
                  {ADVISOR_TABLE_COLUMNS.map((col) => (
                    <th
                      key={col}
                      style={{
                        textAlign: "left",
                        padding: "7px 8px",
                        color: "var(--muted)",
                        fontWeight: 600,
                        verticalAlign: "top",
                      }}
                    >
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
                      style={{
                        borderTop: idx > 0 ? "1px solid var(--divider)" : undefined,
                        background: isPreferred ? "var(--accent-soft)" : "transparent",
                      }}
                    >
                      {ADVISOR_TABLE_COLUMNS.map((col) => (
                        <td
                          key={col}
                          style={{
                            padding: "7px 8px",
                            color: "var(--ink)",
                            verticalAlign: "top",
                            overflowWrap: "anywhere",
                            lineHeight: 1.45,
                            fontWeight: col === "option" ? 600 : 400,
                          }}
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
