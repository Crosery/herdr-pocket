import { useEffect, useRef, useState, type ReactNode } from "react";
import { Pressable, View } from "react-native";
import { Text } from "react-native-paper";
import {
  formatEffortLabel,
  resolveHttpModelThinkingLevels,
  type AssistantConfigView,
  type ModelRef,
  type ProviderView,
} from "@herdr-pocket/protocol";
import { PocketButton, PocketSpinner, RowAction } from "../../components/pocket";
import { ModelBrandIcon } from "../../components/ModelBrandIcon";
import { Row, RowDivider } from "../../components/rows";
import { SectionHeader } from "../../components/ui";
import { modelKey, providerName, PROTOCOL_LABEL, testModel, useAssistantConfig, type ModelTest } from "../../lib/assistantConfig";
import { modelErrorText } from "../../lib/modelErrors";
import { usePalette } from "../../theme/theme";
import { fonts, space, statusColors } from "../../theme/tokens";

// The relay configuration store rejects longer lists (configstore.MAX_MODELS).
const MAX_MODELS = 12;

/** Labels are presentation only. The saved chain always uses the original provider ID. */
export function distinguishProviders(providers: ProviderView[]): ProviderView[] {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const provider of providers) {
    const name = providerName(provider).trim();
    if (seen.has(name)) repeated.add(name);
    seen.add(name);
  }
  return providers.map(provider => {
    const name = providerName(provider).trim();
    return repeated.has(name) && provider.id !== name
      ? { ...provider, label: `${provider.id} · ${name}` }
      : provider;
  });
}

export function EffortChoices({ levels, selected, disabled, onChange }: {
  levels: readonly string[];
  selected: string;
  disabled: boolean;
  onChange: (level: string) => void;
}) {
  const p = usePalette();
  if (!levels.length) return null;
  if (levels.length === 1) {
    return <Text style={{ fontSize: 13, color: p.muted }}>思考深度固定为{formatEffortLabel(levels[0], true)}</Text>;
  }
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs }}>
      <Text style={{ color: p.muted, fontSize: 13, marginRight: space.xs }}>思考深度</Text>
      {["", ...levels].map(level => {
        const label = level ? formatEffortLabel(level, true) : "默认";
        const active = selected === level;
        return (
          <PocketButton key={level || "default"} size="sm" variant={active ? "soft" : "text"}
            a11y={`思考深度：${label}${active ? "，已选" : ""}`} disabled={disabled}
            style={{ maxWidth: "100%" }} onPress={() => { if (!active) onChange(level); }}>
            {label}
          </PocketButton>
        );
      })}
    </View>
  );
}

function ProviderRow({ provider, used, onOpen }: { provider: ProviderView; used: number; onOpen: () => void }) {
  const p = usePalette();
  const { key, protocol, auth, from, baseUrl } = provider;
  const missing = !key.set && auth !== "none" && protocol !== "ollama";
  const keyText = missing ? "缺少密钥" : !key.set ? "无需密钥" : key.hint ? `密钥尾号 ${key.hint}` : "已设密钥";
  return (
    <Row icon={from === "server" ? "server-outline" : "cellphone-cog"} title={providerName(provider)}
      sub={`${PROTOCOL_LABEL[protocol]} · ${from === "server" ? "服务器" : "应用内添加"} · ${used} 个模型`} onPress={onOpen}>
      <Text numberOfLines={1} ellipsizeMode="middle" style={{ color: missing ? p.error : p.muted, fontSize: 12, fontFamily: fonts.mono }}>
        {keyText} · {baseUrl || "未填地址"}
      </Text>
    </Row>
  );
}

function latency(ms: number) {
  return `${(ms / 1000).toFixed(2)} 秒`;
}

function TestFeedback({ test, fastest }: { test?: ModelTest; fastest: boolean }) {
  const p = usePalette();
  if (!test) return null;
  if (test.running) return <Text style={{ color: p.muted, fontSize: 13 }}>等待模型回复…</Text>;
  if (!test.ok) {
    const problem = modelErrorText(test.error);
    return (
      <View accessibilityRole="alert" style={{ gap: space.xs }}>
        <Text style={{ color: p.error, fontSize: 13 }}>{problem.title}</Text>
        {problem.detail ? <Text selectable style={{ color: p.muted, fontSize: 12 }}>{problem.detail}</Text> : null}
      </View>
    );
  }
  const timing = test.firstMs != null ? `首字 ${latency(test.firstMs)}`
    : test.totalMs != null ? `总耗时 ${latency(test.totalMs)}` : "连接正常";
  return <Text style={{ color: statusColors("working", p).fg, fontSize: 13 }}>{timing}{fastest ? " · 首字最快" : ""}</Text>;
}

type OrderProps = {
  config: AssistantConfigView;
  busy: boolean;
  onSave: (next: ModelRef[], message: string) => void;
  onAdd: () => void;
  onProvider: (id?: string) => void;
  failoverControl?: ReactNode;
};

/** This order belongs to the direct model client, even while a computer assistant is primary. */
export function DirectModelOrder({ config, busy, onSave, onAdd, onProvider, failoverControl }: OrderProps) {
  const p = usePalette();
  const { models, providers } = config;
  const acp = config.executionMode === "acp";
  const main = models[0];
  const tests = useAssistantConfig(s => s.tests);
  const [editing, setEditing] = useState(false);
  const [round, setRound] = useState<{ at: number; total: number; stopping: boolean } | null>(null);
  const batch = useRef<{ stop: boolean } | null>(null);
  useEffect(() => () => { if (batch.current) batch.current.stop = true; }, [config.rev]);
  useEffect(() => { if (models.length < 2) setEditing(false); }, [models.length]);
  const byId = new Map(providers.map(provider => [provider.id, provider]));
  const source = (model: ModelRef) => providerName(byId.get(model.provider), model.provider);
  const identify = (model: ModelRef) => `${model.model}（${source(model)}）`;
  const full = models.length >= MAX_MODELS;
  const testing = models.some(m => tests[modelKey(m)]?.running);
  const locked = busy || !!round;
  const levels = main && !acp ? resolveHttpModelThinkingLevels({
    modelId: main.model, provider: main.provider, protocol: byId.get(main.provider)?.protocol,
  }) : [];

  async function testAll() {
    if (batch.current) {
      batch.current.stop = true;
      setRound(previous => previous && { ...previous, stopping: true });
      return;
    }
    if (busy || testing) return;
    const run = { stop: false };
    batch.current = run;
    try {
      for (const [index, model] of models.entries()) {
        if (run.stop) break;
        setRound({ at: index + 1, total: models.length, stopping: false });
        await testModel(model);
      }
    } finally {
      batch.current = null;
      setRound(null);
    }
  }

  const times = models.flatMap(model => {
    const result = tests[modelKey(model)];
    return result && !result.running && result.ok && result.firstMs != null ? [{ model, ms: result.firstMs }] : [];
  });
  const best = times.sort((a, b) => a.ms - b.ms)[0];
  const fastest = times.length > 1 ? best : undefined;
  const first = main && tests[modelKey(main)];
  const suggestion = !editing && !testing && !round && best && best.model !== main && first && !first.running &&
    (!first.ok || (first.firstMs != null && best.ms < first.firstMs)) ? best : undefined;
  const primaryLabel = acp ? "直连首选" : "主模型";
  const promote = (model: ModelRef) => {
    onSave([model, ...models.filter(other => modelKey(other) !== modelKey(model))], `${primaryLabel}已换为 ${identify(model)}`);
  };
  const move = (index: number, direction: -1 | 1) => {
    const target = index + direction;
    const current = models[index], adjacent = models[target];
    if (!current || !adjacent) return;
    const next = [...models];
    [next[index], next[target]] = [adjacent, current];
    onSave(next, next[0] !== main ? `${primaryLabel}已换为 ${identify(next[0]!)}` : "备用顺序已保存");
  };

  function renderModel(model: ModelRef, index: number) {
    const primary = index === 0;
    const test = tests[modelKey(model)];
    const provider = byId.get(model.provider);
    const from = source(model);
    const name = identify(model);
    const role = primary ? primaryLabel : `备用 ${index}`;
    return (
      <View key={modelKey(model)} style={{ gap: space.xs, paddingVertical: space.md,
        borderTopWidth: primary ? 0 : 1, borderColor: p.divider }}>
        <View style={{ flexDirection: "row", gap: space.sm, alignItems: "center", flexWrap: "wrap" }}>
          <Text style={{ color: primary ? p.accentText : p.muted, fontFamily: fonts.bodyBold, fontSize: 13 }}>{role}</Text>
          {model.effort ? <Text style={{ color: p.muted, fontSize: 13 }}>思考：{formatEffortLabel(model.effort, true)}</Text> : null}
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <ModelBrandIcon model={model.model} provider={from} size={20} color={p.ink} />
          <Pressable accessibilityRole={primary || editing ? "text" : "button"} disabled={primary || editing || locked}
            accessibilityLabel={`${role}：${name}${primary || editing ? "" : "，设为" + primaryLabel}`}
            onPress={() => promote(model)} style={{ flex: 1, minWidth: 0, gap: space.xs, minHeight: 44, justifyContent: "center" }}>
            <Text selectable={primary || editing} style={{ color: p.ink, fontFamily: fonts.bodyBold, fontSize: primary ? 18 : 16 }}>
              {model.model}
            </Text>
            <Text style={{ color: provider ? p.muted : p.error, fontSize: 13 }}>
              {provider ? `${from} · ${PROTOCOL_LABEL[provider.protocol]}` : `${model.provider} · 服务商不存在`}
            </Text>
          </Pressable>
        </View>
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
          {editing ? (
            <>
              <RowAction icon="arrow-up" a11y={`上移 ${name}`} disabled={busy || primary} onPress={() => move(index, -1)} />
              <RowAction icon="arrow-down" a11y={`下移 ${name}`} disabled={busy || index === models.length - 1} onPress={() => move(index, 1)} />
              <RowAction icon="close" danger a11y={`移除 ${name}`} disabled={busy || models.length <= 1}
                onPress={() => onSave(models.filter((_, i) => i !== index), `已移除 ${name}`)} />
            </>
          ) : (
            <>
              <PocketButton size="sm" variant="text" a11y={`测速 ${name}`} icon="speedometer" disabled={locked || test?.running}
                loading={test?.running} onPress={() => void testModel(model)}>
                {test?.running ? "测速中" : test ? "重新测速" : "测速"}
              </PocketButton>
              {!primary ? (
                <PocketButton size="sm" variant="soft" a11y={`把 ${name} 设为${primaryLabel}`} disabled={locked}
                  onPress={() => promote(model)}>设为{primaryLabel}</PocketButton>
              ) : null}
            </>
          )}
        </View>
        <TestFeedback test={test} fastest={fastest?.model === model} />
        {primary && levels.length > 1 && !editing ? (
          <EffortChoices levels={levels} selected={model.effort?.trim().toLowerCase() || ""} disabled={locked}
            onChange={level => {
              const updated: ModelRef = { provider: model.provider, model: model.model, ...(level ? { effort: level } : {}) };
              onSave([updated, ...models.slice(1)], `思考深度已设为${level ? formatEffortLabel(level, true) : "默认"}`);
            }} />
        ) : null}
      </View>
    );
  }

  return (
    <View>
      {acp ? <SectionHeader title="直连模型顺序" /> : null}
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, flexWrap: "wrap", marginTop: space.xs }}>
        {main && !editing ? (
          <PocketButton size="sm" variant="text" icon={round ? undefined : "speedometer"}
            lead={round ? <PocketSpinner size={14} /> : undefined} disabled={round ? round.stopping : busy || testing}
            a11y={round ? `正测速第 ${round.at} 个，共 ${round.total} 个，当前完成后停止` : "全部测速"} onPress={testAll}>
            {round ? `${round.at}/${round.total} · ${round.stopping ? "正在停止" : "停止"}` : "全部测速"}
          </PocketButton>
        ) : null}
        {models.length > 1 ? (
          <PocketButton size="sm" variant={editing ? "soft" : "text"} disabled={locked}
            icon={editing ? "check" : "swap-vertical"} onPress={() => setEditing(value => !value)}>
            {editing ? "完成调整" : "调整顺序"}
          </PocketButton>
        ) : null}
        {!editing && providers.length ? (
          <PocketButton size="sm" variant={main ? "text" : "soft"} icon="plus" disabled={locked || full} onPress={onAdd}>添加模型</PocketButton>
        ) : null}
      </View>
      {editing || full ? (
        <Text style={{ fontSize: 13, color: p.muted }}>
          {editing ? "调整后直接保存，可在提示中撤销。" : `已达 ${MAX_MODELS} 个模型上限，先移除一个再添加。`}
        </Text>
      ) : null}
      {main ? renderModel(main, 0) : (
        <Text style={{ color: p.muted, fontSize: 14, paddingVertical: space.sm }}>
          {providers.length ? "还没有直连模型，添加的第一个模型将排在首位。" : "还没有直连模型，先添加一个服务商。"}
        </Text>
      )}
      {failoverControl}
      {suggestion ? (
        <Text style={{ fontSize: 13, color: p.accentText, paddingVertical: space.xs }}>
          {first && !first.running && !first.ok ? `${primaryLabel}测速失败，` : ""}
          {identify(suggestion.model)} 首字仅需 {latency(suggestion.ms)}，可在下方设为{primaryLabel}。
        </Text>
      ) : null}
      {models.slice(1).map((model, index) => renderModel(model, index + 1))}
      <SectionHeader title="服务商" right={
        <PocketButton size="sm" variant="text" icon="plus" disabled={busy} onPress={() => onProvider()}>添加服务商</PocketButton>
      } />
      {providers.map((provider, index) => (
        <View key={provider.id}>
          {index ? <RowDivider /> : null}
          <ProviderRow provider={provider} used={models.filter(model => model.provider === provider.id).length}
            onOpen={() => onProvider(provider.id)} />
        </View>
      ))}
    </View>
  );
}
