import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import { createElement, isValidElement, type ReactNode } from "react";
import ts from "typescript";
import { renderToStaticMarkup } from "react-dom/server";
import { settingsStore } from "../src/lib/store.ts";
import { assistantConfigStore, assistantStore, loadAssistantConfig, loadAssistantSettings } from "../src/lib/assistant.ts";
import { assistantAvatarStore, COMPANION_CHARACTERS } from "../src/lib/assistantAvatarStore.ts";
import { DEMO_URL } from "../src/lib/mock.ts";
import { usePhoneProfile, type PhoneProfile } from "../src/components/mobile/usePhoneProfile.ts";

function openEditor() {
  let current!: PhoneProfile;
  function PhoneSurface() {
    current = usePhoneProfile();
    return null;
  }
  renderToStaticMarkup(createElement(PhoneSurface));
  return current;
}

test("web hero and settings share the active pairing's writer and round-trip through the existing assistant stores", async () => {
  const before = settingsStore.get();
  try {
    settingsStore.set({ server: DEMO_URL });
    assert.ok(await loadAssistantConfig());
    await loadAssistantSettings();
    const first = openEditor();
    const base = first.prompts.find(p => p.id === "base")!;
    const others = first.prompts.filter(p => p.id !== "base");
    const choice = COMPANION_CHARACTERS.find(c => c.id !== first.values.avatar)!;
    first.journal.edit("name", "小栗");
    first.journal.edit("style", "先讲结论");
    first.journal.edit("avatar", choice.id);
    first.journal.dismiss();
    const next = openEditor();
    assert.equal(next.journal, first.journal);
    next.journal.edit("address", "阿宁");
    next.journal.edit("habits", "周一写周报");
    await next.journal.flush();
    assert.equal(next.journal.getSnapshot().phase, "saved");
    await loadAssistantSettings();
    assert.ok(await loadAssistantConfig());
    const loaded = openEditor();
    assert.equal(loaded.values.style, "先讲结论");
    assert.equal(loaded.values.habits, "周一写周报");
    assert.equal(loaded.values.address, "阿宁");
    assert.equal(assistantStore.get().settings.customName, "小栗");
    assert.equal(assistantAvatarStore.get().customName, "小栗");
    assert.equal(assistantConfigStore.get().config?.name, "小栗");
    assert.equal(assistantAvatarStore.get().avatarId, choice.id);
    assert.deepEqual(loaded.prompts.filter(p => p.id !== "base"), others);
    assert.ok(loaded.prompts.find(p => p.id === "base")!.text.startsWith(base.text));

    for (const field of ["address", "habits", "style"] as const) loaded.journal.edit(field, "");
    await loaded.journal.flush();
    assert.equal(openEditor().prompts.find(p => p.id === "base")!.text, base.text);
    loaded.journal.edit("style", "绝不能发给下个连接");
    settingsStore.set({ server: null });
    settingsStore.set({ server: DEMO_URL });
    await loaded.journal.flush();
    assert.notEqual(openEditor().journal, loaded.journal);
    assert.equal(openEditor().values.style, "");
  } finally {
    settingsStore.set(before);
  }
});

test("appearance shortcuts go directly to their catalog tab and a single Back returns to appearance", async () => {
  const hooks = registerHooks({
    load(url, context, next) {
      if (/\.(css|png|jpg|webp|svg|woff2?)$/.test(url)) {
        return { format: "module", source: "export default '';", shortCircuit: true };
      }
      if (!url.endsWith(".tsx")) return next(url, context);
      const { outputText } = ts.transpileModule(readFileSync(fileURLToPath(url), "utf8"), {
        fileName: fileURLToPath(url),
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
      });
      return { format: "module", source: outputText, shortCircuit: true };
    },
  });
  try {
    const { PhoneSettingsWeb } = await import("../src/mobile/PhoneSettingsWeb.tsx");
    const leave = () => assert.fail("a catalog shortcut must not leave the current settings panel");
    for (const [action, expected] of [["more", "themes"], ["onOpenMarketplace", "icon-themes"]] as const) {
      let step = 0;
      function Journey() {
        // Shallow-render the actual settings route. Dispatch each parent callback
        // in a render pass; React replays the component with its new hook state.
        const screen = PhoneSettingsWeb({ onBack: leave, onPairPhone: leave, onConnectRelay: leave, onDevices: leave });
        const controls: Record<string, unknown>[] = [];
        function visit(node: ReactNode) {
          if (Array.isArray(node)) node.forEach(visit);
          else if (isValidElement<Record<string, unknown>>(node)) {
            controls.push(node.props);
            visit(node.props.children as ReactNode);
          }
        }
        visit(screen);
        const trigger = (key: string) => {
          const target = controls.find(p => typeof p[key] === "function");
          assert.ok(target, key);
          (target[key] as () => void)();
        };
        switch (step++) {
          case 0: {
            const entry = controls.find(p => p["data-testid"] === "phone-setting-appearance");
            assert.ok(entry);
            (entry.onClick as () => void)();
            break;
          }
          case 1: trigger(action); break;
          case 2:
            assert.equal(controls.find(p => p.embedded)?.initialTab, expected);
            trigger("back");
            break;
          default:
            assert.ok(controls.some(p => typeof p[action] === "function"));
            assert.ok(!controls.some(p => p.embedded));
        }
        return null;
      }
      renderToStaticMarkup(createElement(Journey));
      assert.equal(step, 4);
    }
  } finally {
    hooks.deregister();
  }
});
