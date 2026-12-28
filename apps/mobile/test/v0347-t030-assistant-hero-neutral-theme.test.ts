import assert from "node:assert/strict";
import test from "node:test";
import type { PromptView } from "@herdr-pocket/protocol";
import { CONDENSED, createHeroScroll, PORTRAIT } from "../src/lib/phoneHeroScroll.ts";
import { seeded } from "../../../tests/_seed.ts";
import { contrast } from "../src/lib/ansi.ts";
import { MOBILE_BUILTIN_THEME_JSON } from "../src/lib/themePresets.ts";
import { PAPER_TONES, PHONE_BLOSSOM, PHONE_PAPER, PHONE_PAPER_CSS, PHONE_PRESETS, phoneTheme } from "../src/lib/phoneAppearance.ts";
import { createProfileDraft, mergePreferences, PROFILE_PROMPT_LIMIT, readPreferences, type ProfileIO } from "../src/lib/phoneAssistantProfile.ts";
import { installMobileTsxHooks } from "./_tsxRenderHelper.mjs";

installMobileTsxHooks({ namespace: "phone-profile-domain" });
const { phoneEngineChoices, phoneVoiceChoice } = await import("../src/lib/phoneAssistantEngine.ts");

// The UI acceptance gate requires 1,000 deterministic trials per property.
const PROPERTY_TRIALS = 1_000;

function rejectsChange(run: () => unknown, message: RegExp) {
  let error: unknown;
  try { run(); } catch (e) { error = e; }
  assert.ok(error instanceof Error && message.test(error.message));
}

function base(text: string, edited = false): PromptView {
  return {
    id: "base", title: "基础", group: "性格", about: "", slots: [], text,
    defaultText: edited ? "默认" : text, edited,
  };
}

test("compact preferences round-trip custom text byte for byte, preserve slots and rebase on edits in the raw editor", () => {
  const sample = "你是{{name}}。\n{{acting}}\n";
  const generate = seeded(30);
  const edits = ["偏好：不要碰这里", "\n\n", "空 格", "{{name}}", "## 工作习惯", "<!-- 备注 -->", "中文 / δοκιμή"];
  for (let i = 0; i < PROPERTY_TRIALS; i++) {
    const original = sample + Array.from({ length: generate(edits.length) }, () => edits[generate(edits.length)]).join("");
    const prompt = base(original, true);
    const style = "简短直说：" + i;
    const patch = mergePreferences(prompt, { style, address: "阿宁", habits: "周一开会" });
    assert.ok(patch && "text" in patch);
    assert.ok(patch.text.startsWith(original));
    const suffix = "\n\n新增段落";
    const second = mergePreferences({ ...prompt, text: patch.text + suffix }, { habits: "早班" });
    assert.ok(second && "text" in second);
    assert.deepEqual(readPreferences(second.text), { style, address: "阿宁", habits: "早班", error: "" });
    assert.equal(mergePreferences({ ...prompt, text: second.text }, { habits: "早班" }), null);
    assert.deepEqual(mergePreferences({ ...prompt, text: second.text }, { style: "", address: "", habits: "" }), {
      text: original + suffix,
    });
  }
});

test("the last cleared preference restores a default only when it really was the untouched default", () => {
  const prompt = base("你是{{name}}。");
  for (const edited of [false, true]) {
    const patch = mergePreferences({ ...prompt, edited }, { style: "慢一点" });
    assert.ok(patch && "text" in patch);
    assert.deepEqual(mergePreferences({ ...prompt, edited: true, text: patch.text }, { style: "" }),
      edited ? { text: prompt.text } : { reset: true });
    const broken = { ...prompt, text: patch.text.replace("慢一点", "慢一点\n这是用户写的注释") };
    assert.ok(readPreferences(broken.text).error.includes("原文"));
    rejectsChange(() => mergePreferences(broken, { style: "修改" }), /原文/);
  }
  rejectsChange(() => mergePreferences(base("长".repeat(PROFILE_PROMPT_LIMIT)), { address: "阿宁" }), /已满/);
  rejectsChange(() => mergePreferences(prompt, { habits: "好\n第二段" }), /一句话/);
  rejectsChange(() => mergePreferences({ ...prompt, id: "call" }, { style: "改" }), /基础/);
});

function fakeIO(events: string[]): ProfileIO {
  return {
    current: () => true,
    rename: async name => { events.push("name:" + name); },
    choose: async id => { events.push("avatar:" + id); },
    latestBase: async () => base("已经在另一台设备添加的内容"),
    writeBase: async patch => { if ("text" in patch) events.push(patch.text); },
  };
}

test("avatar tap, blur and dismissal share an ordered writer; an old response never clears newer typing", async () => {
  const events: string[] = [];
  const io = fakeIO(events);
  let release!: () => void;
  const latch = new Promise<void>(resolve => { release = resolve; });
  const writer = createProfileDraft({
    ...io,
    async rename(value) { await io.rename(value); await latch; },
  });
  writer.edit("name", "甲");
  writer.dismiss();
  await Promise.resolve();
  assert.deepEqual(events, ["name:甲"]);
  writer.edit("name", "乙");
  writer.edit("name", "丙");
  writer.edit("style", "先说结论");
  writer.edit("avatar", "kuro-cat");
  const saving = writer.flush();
  assert.equal(writer.getSnapshot().draft.name, "丙");
  release();
  await saving;
  assert.deepEqual(events.slice(0, 3), ["name:甲", "avatar:kuro-cat", "name:丙"]);
  assert.ok(events[3]!.startsWith("已经在另一台设备添加的内容"));
  assert.equal(readPreferences(events[3]!).style, "先说结论");
  assert.deepEqual(writer.getSnapshot(), { draft: {}, phase: "saved" });
});

test("a failed prompt keeps only the unsaved fields and can be retried without rewriting the name", async () => {
  const events: string[] = [];
  const io = fakeIO(events);
  let online = false;
  const writer = createProfileDraft({ ...io, async latestBase() { return online ? io.latestBase() : undefined; } });
  writer.edit("name", "  阿 白  ");
  writer.edit("habits", "上午不打扰");
  await writer.flush();
  assert.equal(writer.getSnapshot().phase, "error");
  assert.deepEqual(writer.getSnapshot().draft, { habits: "上午不打扰" });
  online = true;
  await writer.flush();
  assert.equal(events.length, 2);
  assert.equal(events[0], "name:阿 白");
  assert.equal(readPreferences(events[1]!).habits, "上午不打扰");
  writer.edit("name", " ");
  await writer.flush();
  assert.equal(writer.getSnapshot().phase, "error");
  writer.discard();
  assert.equal(writer.getSnapshot().phase, "idle");
});

test("changing pairing while refreshing the base fences every delayed write, including A to B to A", async () => {
  const events: string[] = [];
  let release!: (value: PromptView) => void;
  const latch = new Promise<PromptView>(resolve => { release = resolve; });
  const writer = createProfileDraft({ ...fakeIO(events), latestBase: () => latch });
  writer.edit("address", "阿宁");
  const saving = writer.flush();
  await Promise.resolve();
  writer.invalidate();
  release(base("之前的配置"));
  await saving;
  writer.edit("name", "不能写回");
  await writer.flush();
  assert.deepEqual(events, []);
  assert.deepEqual(writer.getSnapshot(), { draft: {}, phase: "idle" });
});

test("paper is scoped to the experimental default; classic, terminal and every other selected pack stay intact", () => {
  type Pack = { id: string; variants: Record<"light" | "dark", { tokens: Record<string, string>; terminal: unknown }> };
  const packs = MOBILE_BUILTIN_THEME_JSON as readonly Pack[];
  const original = packs.find(pack => pack.id === PHONE_PAPER)!;
  const paper = phoneTheme(true, original)!;
  const blossom = packs.find(pack => pack.id === PHONE_BLOSSOM)!;
  assert.equal(PHONE_PRESETS.find(p => p.id === blossom.id)?.name, "樱花粉");
  assert.ok(paper !== original);
  assert.equal(phoneTheme(true, null), null);
  for (const pack of packs) {
    assert.equal(phoneTheme(false, pack), pack);
    if (pack.id !== original.id) assert.equal(phoneTheme(true, pack), pack);
  }
  for (const mode of ["light", "dark"] as const) {
    const colors = paper.variants[mode].tokens;
    assert.equal(paper.variants[mode].terminal, original.variants[mode].terminal);
    assert.ok(colors.page !== original.variants[mode].tokens.page);
    for (const [key, tone] of Object.entries(PAPER_TONES[mode])) {
      assert.equal(colors[key], tone);
      assert.ok(PHONE_PAPER_CSS.includes("--" + key + ":" + tone + ";"));
    }
    for (const [ink, fill] of [["primary", "on-primary"], ["ink", "page"], ["muted", "surface"], ["accent-text", "accent-soft"]] as const) {
      assert.ok(contrast(colors[ink]!, colors[fill]!) >= 4.5, mode + " " + ink);
    }
    const rgb = colors.primary!.slice(1).match(/../g)!.map(channel => parseInt(channel, 16));
    // Charcoal and paper are near-achromatic, not the optional pink swatch.
    assert.ok(Math.max(...rgb) - Math.min(...rgb) <= 8);
    assert.ok(colors.primary !== blossom.variants[mode].tokens.primary);
  }
});

test("model choices preserve fallback identity and effort across same-named providers and partial engine patches", () => {
  const models = [{ provider: "甲", model: "通用" }, { provider: "乙", model: "通用", effort: "medium" }];
  const choices = phoneEngineChoices({ models, providers: [] }, [], [], []);
  const select = choices.find(c => c.key === "model")!;
  assert.ok(select.options[0]!.value !== select.options[1]!.value);
  assert.deepEqual(select.change(select.options[1]!.value), { models: [models[1], models[0]] });
  rejectsChange(() => select.change("过期"), /重新选择/);
  const local = phoneEngineChoices({
    models, providers: [], executionMode: "acp",
    acp: { harness: "local", permissionMode: "ask", deviceId: "工作电脑" },
  }, [{ id: "备用电脑", online: true, name: "备用电脑" }], [], []);
  const host = local.find(c => c.key === "device")!;
  assert.ok(host.options.some(o => o.value === "工作电脑" && o.label.includes("离线")));
  assert.deepEqual(host.change("备用电脑"), { acp: { deviceId: "备用电脑" } });
  assert.deepEqual(local.find(c => c.key === "engine")!.change("secondary"), {
    acp: { harness: "secondary", model: "", effort: "" },
  });
});

test("scroll publishes only the two edges, survives relayout, and hydrates a remounted hero", () => {
  const source = createHeroScroll();
  const events: boolean[] = [];
  const stop = source.subscribe(value => events.push(value));
  const choose = seeded(PORTRAIT);
  for (let i = 0; i < PROPERTY_TRIALS; i++) {
    source.update(choose(PORTRAIT + 1));
    source.update(PORTRAIT + 1);
    // A full header's change in height cannot bounce the list past the other edge.
    const travel = PORTRAIT - CONDENSED;
    source.update(PORTRAIT + 1 - travel);
    source.update(CONDENSED / 2 + choose(PORTRAIT));
    source.update(0);
    source.update(travel);
    assert.deepEqual(events.slice(-3), [false, true, false]);
    assert.equal(events.length, 1 + (i + 1) * 2);
  }
  stop();
  source.update(PORTRAIT * 2);
  assert.equal(events.at(-1), false);
  const next: boolean[] = [];
  const unsubscribe = source.subscribe(value => next.push(value));
  source.update(0);
  unsubscribe();
  assert.deepEqual(next, [true, false]);
});

test("a private voice stays selectable outside the public catalog; switching voices never replaces service settings", () => {
  const voices = [{ id: "warm", label: "温暖" }];
  const voice = phoneVoiceChoice({ provider: "moss-live", voice: "custom" }, voices);
  assert.ok(voice);
  assert.deepEqual(voice.options.map(o => o.value), ["", "custom", "warm"]);
  assert.deepEqual(voice.change("warm"), { voice: { voice: "warm" } });
  assert.deepEqual(voice.change(""), { voice: { voice: null } });
  assert.equal(phoneVoiceChoice({ provider: null }, voices), null);
});
