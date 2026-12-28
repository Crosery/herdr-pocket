import { useEffect, useMemo, useState } from "react";
import { ChevronDown, MessageSquareText, RotateCcw } from "lucide-react";
import { mergePreferences, readPreferences } from "@herdr-pocket/protocol";
import {
  PocketBadge,
  PocketButton,
  PocketCard,
  PocketTextarea,
  useToast,
} from "../../components/PocketUI";
import {
  assistantActionError,
  assistantConfigStore,
  loadAssistantConfig,
  saveAssistantPrompt,
} from "../../lib/assistant";

const STYLE_QUICK_PHRASES: readonly string[] = [
  "先给结论再展开细节",
  "语气简洁克制，少用客套话",
  "涉及代码改动先说风险与验证方式",
  "遇到不确定的地方直接提问确认",
];

function normalizeSingleLineInstruction(raw: string): string {
  return raw
    .replace(/[\r\n]+/g, "；")
    .replace(/\s{2,}/g, " ")
    .trim();
}

export function AssistantStyleInstructionCard({
  defaultExpanded = false,
  standalone = false,
}: {
  defaultExpanded?: boolean;
  standalone?: boolean;
}) {
  const toast = useToast();
  const prompts = assistantConfigStore.use((v) => v.prompts);
  const loading = assistantConfigStore.use((v) => v.loading);
  const basePrompt = useMemo(() => prompts.find((p) => p.id === "base") ?? null, [prompts]);
  const parsed = useMemo(() => readPreferences(basePrompt?.text ?? ""), [basePrompt?.text]);

  const [expanded, setExpanded] = useState(standalone || defaultExpanded);
  const [draft, setDraft] = useState(parsed.style);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (defaultExpanded || standalone) setExpanded(true);
  }, [defaultExpanded, standalone]);

  useEffect(() => {
    setDraft(parsed.style);
  }, [parsed.style]);

  const normalizedDraft = normalizeSingleLineInstruction(draft);
  const isDirty = normalizedDraft !== parsed.style;
  const hasCustomStyle = Boolean(parsed.style.trim());

  const handleSave = async () => {
    if (saving) return;
    setSaving(true);
    try {
      let target = assistantConfigStore.get().prompts.find((p) => p.id === "base");
      if (!target) {
        await loadAssistantConfig();
        target = assistantConfigStore.get().prompts.find((p) => p.id === "base");
      }
      if (!target) {
        toast("尚未读到助理基础设置，请稍后重试", true);
        return;
      }
      const change = mergePreferences(target, { style: normalizedDraft });
      if (!change) {
        toast("补充指令已是最新");
        return;
      }
      await saveAssistantPrompt("base", change);
      toast(normalizedDraft ? "说话风格与补充指令已保存" : "已清除补充指令");
    } catch (e) {
      toast(assistantActionError(e, "未能保存补充指令，请重试"), true);
    } finally {
      setSaving(false);
    }
  };

  const handleReset = async () => {
    if (saving) return;
    setSaving(true);
    try {
      let target = assistantConfigStore.get().prompts.find((p) => p.id === "base");
      if (!target) {
        await loadAssistantConfig();
        target = assistantConfigStore.get().prompts.find((p) => p.id === "base");
      }
      if (!target) return;
      if (parsed.error) {
        await saveAssistantPrompt("base", { reset: true });
      } else {
        const change = mergePreferences(target, { style: "" });
        if (change) await saveAssistantPrompt("base", change);
      }
      setDraft("");
      toast("已恢复默认说话风格");
    } catch (e) {
      toast(assistantActionError(e, "未能恢复默认，请重试"), true);
    } finally {
      setSaving(false);
    }
  };

  const appendQuickPhrase = (phrase: string) => {
    setDraft((prev) => {
      const clean = prev.trim();
      if (!clean) return phrase;
      if (clean.includes(phrase)) return clean;
      return `${clean.replace(/[；;，,。]+$/, "")}；${phrase}`;
    });
  };

  const body = (
    <div className="asst-style-body" data-testid="assistant-style-instructions-body">
      {parsed.error ? (
        <div className="faint" role="status">
          当前基础指令存在自定义格式，可点击「恢复默认」后重新设置一句话风格。
        </div>
      ) : (
        <>
          <PocketTextarea
            rows={3}
            data-testid="assistant-style-instruction-input"
            aria-label="说话风格与补充指令"
            value={draft}
            disabled={saving || loading}
            onChange={(e) => setDraft(e.target.value)}
            placeholder="一句话定义语气或回复规矩，例如：先给结论再展开细节，语气简洁克制"
          />
          <div className="asst-style-chips" aria-label="快捷风格建议">
            {STYLE_QUICK_PHRASES.map((phrase) => (
              <button
                key={phrase}
                type="button"
                className="asst-style-chip"
                onClick={() => appendQuickPhrase(phrase)}
              >
                + {phrase}
              </button>
            ))}
          </div>
        </>
      )}
      <div className="asst-style-footer">
        <span className="asst-style-note">仅补充语气与回复习惯，所有端实时同步生效</span>
        <div className="row" style={{ gap: 6 }}>
          {hasCustomStyle || parsed.error ? (
            <PocketButton
              size="sm"
              variant="ghost"
              disabled={saving}
              data-testid="assistant-style-reset-btn"
              onClick={() => void handleReset()}
            >
              <RotateCcw size={13} />
              <span>恢复默认</span>
            </PocketButton>
          ) : null}
          {!parsed.error ? (
            <PocketButton
              size="sm"
              variant="primary"
              disabled={saving || loading || !isDirty}
              data-testid="assistant-style-save-btn"
              onClick={() => void handleSave()}
            >
              {saving ? "保存中…" : "保存指令"}
            </PocketButton>
          ) : null}
        </div>
      </div>
    </div>
  );

  return (
    <PocketCard>
      <div className="asst-style-card" data-testid="assistant-style-instructions-section">
        {standalone ? (
          <div className="asst-settings-card-head">
            <span className="asst-style-toggle-title">
              <MessageSquareText size={15} />
              <span>说话风格与补充指令</span>
              {hasCustomStyle ? <PocketBadge tone="pink">已自定义</PocketBadge> : null}
            </span>
            <span className="asst-settings-card-sub">一句话定义小羊的语气和回复习惯</span>
          </div>
        ) : (
          <button
            type="button"
            className="asst-style-toggle"
            aria-expanded={expanded}
            data-testid="assistant-style-toggle-btn"
            onClick={() => setExpanded((v) => !v)}
          >
            <span className="asst-style-toggle-main">
              <span className="asst-style-toggle-title">
                <MessageSquareText size={15} />
                <span>说话风格与补充指令</span>
                {hasCustomStyle ? <PocketBadge tone="pink">已自定义</PocketBadge> : null}
              </span>
              <span className="asst-style-toggle-preview">
                {hasCustomStyle ? parsed.style : "默认自然风格 · 展开后可用一句话补充语气或规矩"}
              </span>
            </span>
            <ChevronDown size={15} className={`asst-style-chevron${expanded ? " is-open" : ""}`} aria-hidden="true" />
          </button>
        )}
        {expanded ? body : null}
      </div>
    </PocketCard>
  );
}
