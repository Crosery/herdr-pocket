/**
 * In-place custom reply and 6-field alignment completion form rendered inside
 * `AssistantProjectProxyCard` when `activePanel === "reply"`.
 * - While a confirming write (`writeLocked`) is in flight, every input/textarea becomes `readOnly`
 *   (preserving text selection, copy, and scrolling while blocking edits) and discard/hide/submit
 *   actions are locked until settlement or error unlock.
 */
import { memo } from "react";
import {
  PROJECT_ALIGNMENT_FIELD_LABELS,
  PROJECT_ALIGNMENT_REQUIRED_FIELDS,
  type ProjectAlignmentField,
  type ProjectAlignmentSpec,
} from "@herdr-pocket/protocol";
import { PocketButton, PocketInput, PocketTextarea } from "./PocketUI";

export interface ProxyCardReplyPaneProps {
  serverAlignment: Partial<ProjectAlignmentSpec>;
  draftEdits: Partial<ProjectAlignmentSpec>;
  replyText: string;
  hasDirtyDraft: boolean;
  /** True ONLY while a confirming write (`reply` / `accept_all`) is in flight — never set for read-only Advisor queries. */
  writeLocked: boolean;
  onFieldChange: (field: ProjectAlignmentField, value: string) => void;
  onReplyTextChange: (value: string) => void;
  onDiscard: () => void;
  onHide: () => void;
  onSubmit: () => void;
}

export const ProxyCardReplyPane = memo(function ProxyCardReplyPane({
  serverAlignment,
  draftEdits,
  replyText,
  hasDirtyDraft,
  writeLocked,
  onFieldChange,
  onReplyTextChange,
  onDiscard,
  onHide,
  onSubmit,
}: ProxyCardReplyPaneProps) {
  return (
    <div
      data-testid="proxy-custom-reply-form"
      data-write-locked={writeLocked ? "true" : "false"}
      aria-busy={writeLocked || undefined}
      className={`asst-proxy-reply-pane${writeLocked ? " is-write-locked" : ""}`}
    >
      <div className="asst-proxy-reply-grid">
        {PROJECT_ALIGNMENT_REQUIRED_FIELDS.map((field) => {
          const val = field in draftEdits ? (draftEdits[field] ?? "") : (serverAlignment[field] ?? "");
          return (
            <label
              key={field}
              className={`asst-proxy-reply-field${field === "outOfScope" ? " is-out-of-scope" : ""}`}
            >
              <span>
                {PROJECT_ALIGNMENT_FIELD_LABELS[field]}
                {field === "outOfScope" ? "（必填边界）" : ""}
              </span>
              <PocketInput
                data-testid={`proxy-field-input-${field}`}
                value={val}
                readOnly={writeLocked}
                aria-readonly={writeLocked || undefined}
                placeholder={`填写明确的${PROJECT_ALIGNMENT_FIELD_LABELS[field]}`}
                onChange={(e) => {
                  if (writeLocked) return;
                  onFieldChange(field, e.target.value);
                }}
              />
            </label>
          );
        })}
      </div>
      <PocketTextarea
        data-testid="proxy-reply-textarea"
        rows={2}
        value={replyText}
        readOnly={writeLocked}
        aria-readonly={writeLocked || undefined}
        placeholder="补充拍板说明（禁止只写「随便 / 看着办 / 都行」）"
        onChange={(e) => {
          if (writeLocked) return;
          onReplyTextChange(e.target.value);
        }}
      />
      <div className="asst-proxy-reply-foot">
        {hasDirtyDraft ? (
          <button
            type="button"
            className="asst-proxy-text-act"
            data-testid="proxy-form-discard-btn"
            disabled={writeLocked}
            onClick={onDiscard}
          >
            放弃草稿
          </button>
        ) : null}
        <button
          type="button"
          className="asst-proxy-text-act"
          data-testid="proxy-form-hide-btn"
          disabled={writeLocked}
          onClick={onHide}
        >
          {hasDirtyDraft ? "暂存收起" : "取消"}
        </button>
        <PocketButton
          size="sm"
          variant="primary"
          data-testid="proxy-custom-submit-btn"
          disabled={writeLocked}
          onClick={onSubmit}
        >
          <span>{writeLocked ? "提交中…" : "提交给项目经理"}</span>
        </PocketButton>
      </div>
    </div>
  );
});
