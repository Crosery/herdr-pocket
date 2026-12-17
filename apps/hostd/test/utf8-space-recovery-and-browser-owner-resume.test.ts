import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  HerdrApp,
  docSpaceDisplayName,
  hasGarbledDisplayChars,
  recoverCorruptedSpaceName,
  sanitizeDisplayText,
  truncateDisplayCodepoints,
  type SpaceTerminalMeta,
} from "../src/create.ts";
import { AiBrowserEngine } from "../src/aiBrowserEngine.ts";

test("Hostd Scenario A: HerdrApp spacesFromDocs and namesFromDocs recover 原生构建 -> 原生构建者 from live terminals and never emit U+FFFD", () => {
  const dir = mkdtempSync(join(tmpdir(), "herdr-utf8-space-"));
  try {
    const docsPath = join(dir, "docs.json");
    const sharedPath = join(dir, "shared.json");
    writeFileSync(
      docsPath,
      JSON.stringify({
        "herdr-app": {
          version: 9,
          value: {
            activeSpaceId: "spc9b261be9f8d58c12b9cb52606716679",
            spaces: [
              {
                id: "spc9b261be9f8d58c12b9cb52606716679",
                name: "原生构建\uFFFD\uFFFD",
                folder: "/Users/demo",
                tabs: [
                  {
                    id: "tb3118b704",
                    name: "接手项目经理\uFFFD",
                    root: { terminal: "t100" },
                  },
                ],
              },
              {
                id: "sp-lone",
                name: "独立空间\uFFFD",
                folder: "/Users/demo/proj",
                tabs: [],
              },
            ],
          },
        },
      }),
    );
    writeFileSync(sharedPath, JSON.stringify({ spaceColors: {} }));

    const terminals = new Map<string, SpaceTerminalMeta>([
      [
        "t100",
        {
          cwd: "/Users/demo",
          labels: {
            "herdr.space": "spc9b261be9f8d58c12b9cb52606716679",
            "herdr.tab": "tb3118b704",
            where: "原生构建者 / 接手项目经理",
          },
        },
      ],
    ]);

    const app = new HerdrApp("herdr-app-missing", { sharedJsonPath: sharedPath, docsJsonPath: docsPath });
    const spaces = app.spacesFromDocs(terminals);
    assert.equal(spaces.length, 2);
    assert.equal(spaces[0]?.name, "原生构建者");
    assert.equal(spaces[1]?.name, "独立空间");
    for (const sp of spaces) {
      assert.equal(hasGarbledDisplayChars(sp.name), false);
    }

    const names = app.namesFromDocs(terminals);
    assert.ok(names);
    assert.equal(names.spaces.get("spc9b261be9f8d58c12b9cb52606716679"), "原生构建者");
    assert.equal(names.tabs.get("tb3118b704"), "接手项目经理");
    assert.equal(names.terminals?.get("t100")?.spaceName, "原生构建者");
    assert.equal(names.terminals?.get("t100")?.tabName, "接手项目经理");

    // Exhaustive byte-slice + codepoint truncation stress across multi-byte CJK and astral Unicode.
    const corpora = ["原生构建者", "曲谱产线测试环境", "🚀火箭构建者🎉", "中文\uD83D异常代理项测试"];
    for (const sample of corpora) {
      const cleanSample = sanitizeDisplayText(sample);
      assert.equal(hasGarbledDisplayChars(cleanSample), false);
      const rawBytes = Buffer.from(cleanSample, "utf8");
      for (let cut = 1; cut <= rawBytes.length; cut += 1) {
        const sliced = rawBytes.subarray(0, cut).toString("utf8");
        const recovered = docSpaceDisplayName({ id: "sp-x", name: sliced }, undefined, [cleanSample]);
        assert.equal(hasGarbledDisplayChars(recovered), false);
      }
      for (let max = 0; max <= 12; max += 1) {
        const tr = truncateDisplayCodepoints(sample, max);
        assert.equal(hasGarbledDisplayChars(tr), false);
        assert.ok(Array.from(tr).length <= max);
      }
    }
    assert.equal(recoverCorruptedSpaceName("原生构建\uFFFD\uFFFD", ["原生构建者", "原生构建器"]), "原生构建者");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Hostd Scenario B: AI Browser ownerDelegatedResume unblocks non-auth handoff while strictly blocking unprompted agent resume and real password/CAPTCHA gates", async () => {
  const engine = new AiBrowserEngine({
    onEvent() {},
    log() {},
  } as unknown as ConstructorParameters<typeof AiBrowserEngine>[0]);

  let liveAuthGate: string | null = null;
  let clickedCount = 0;
  const fakeSess = {
    url: "https://cloud-game.example.com/",
    title: "用户协议与隐私政策",
    async evalJson(expr: string) {
      if (expr.includes(".detectAuthGate()")) return liveAuthGate;
      if (expr.includes(".locateForAction(")) {
        if (liveAuthGate) return { found: true, handoff: liveAuthGate, url: this.url, title: this.title };
        return { found: true, x: 520, y: 460, width: 140, height: 42, tag: "button", label: "同意", url: this.url, title: this.title };
      }
      return { ok: true };
    },
    async clickPoint() {
      clickedCount += 1;
    },
    async refreshNavState() {},
    async captureFrame() {},
    getDialog() {
      return null;
    },
    async dispatchMouseEvent(type: string) {
      if (type === "mouseReleased") clickedCount += 1;
    },
    async cdp() {
      return {};
    },
    setCursorOverlay() {},
    async ensureFrame() {},
  };

  const fakePool = {
    get(key: string) {
      return key === "k1" ? fakeSess : undefined;
    },
    setAuthBlackout() {},
  };

  const fakeSpace = {
    id: "ai-consent-1",
    name: "云游戏协议页",
    portalId: "ptl-aib-ai-consent-1",
    pool: fakePool,
    pages: [{ label: "p1", portalKey: "k1", url: fakeSess.url, title: fakeSess.title, documentGeneration: 1 }],
    activePage: "p1",
    ownership: "agentHandoff" as const,
    handoffReason: "等待用户确认用户协议弹窗",
    authState: "needs_human" as const,
    authBlackout: true,
    statusText: "等待你的操作",
    ownerAgentId: "__assistant__",
    revision: 1,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    timeline: [],
    network: [],
    consoleErrors: [],
  };
  (engine as unknown as { spaces: Map<string, unknown> }).spaces.set(fakeSpace.id, fakeSpace);

  // 1) Unprompted agent resume WITHOUT ownerDelegatedResume MUST stay strictly blocked (TAKEN_OVER).
  const blockedResume = await engine.act({
    spaceId: fakeSpace.id,
    op: "resume",
    actor: "agent",
    agentKey: "__assistant__",
  });
  assert.equal(blockedResume.ok, false);
  assert.equal(blockedResume.code, "TAKEN_OVER");
  assert.equal(fakeSpace.ownership, "agentHandoff");

  // 2) Unprompted agent click WITHOUT ownerDelegatedResume MUST stay strictly blocked.
  const blockedClick = await engine.act({
    spaceId: fakeSpace.id,
    op: "click",
    target: "text=同意",
    actor: "agent",
    agentKey: "__assistant__",
  });
  assert.equal(blockedClick.ok, false);
  assert.equal(blockedClick.code, "TAKEN_OVER");
  assert.equal(clickedCount, 0);

  // 3) Even WITH ownerDelegatedResume=true, a live password/CAPTCHA auth gate MUST refuse to resume!
  liveAuthGate = "检测到密码输入框，请由用户手动输入登录凭证";
  const authBlocked = await engine.act({
    spaceId: fakeSpace.id,
    op: "resume",
    actor: "agent",
    agentKey: "__assistant__",
    ownerDelegatedResume: true,
  });
  assert.equal(authBlocked.ok, false);
  assert.equal(authBlocked.code, "TAKEN_OVER");
  assert.match(String(authBlocked.note), /密码/);
  assert.equal(fakeSpace.ownership, "agentHandoff");

  // 4) When live page is an ordinary agreement popup (no password/OTP/CAPTCHA) AND owner explicitly delegated in chat,
  //    ownerDelegatedResume=true cleanly resumes agentWorking!
  liveAuthGate = null;
  const resumed = await engine.act({
    spaceId: fakeSpace.id,
    op: "resume",
    actor: "agent",
    agentKey: "__assistant__",
    ownerDelegatedResume: true,
  });
  assert.equal(resumed.ok, true);
  assert.equal(resumed.ownership, "agentWorking");
  assert.equal(fakeSpace.ownership, "agentWorking");
  assert.equal(fakeSpace.authBlackout, false);

  // 5) Direct click with ownerDelegatedResume=true from agentHandoff auto-resumes when page has no auth gate.
  fakeSpace.ownership = "agentHandoff";
  fakeSpace.handoffReason = "等待确认协议";
  const autoResumedClick = await engine.act({
    spaceId: fakeSpace.id,
    op: "click",
    target: "text=同意",
    actor: "agent",
    agentKey: "__assistant__",
    ownerDelegatedResume: true,
    force: true,
  });
  assert.equal(autoResumedClick.ok, true);
  assert.equal(autoResumedClick.ownership, "agentWorking");
  assert.equal(clickedCount, 1);
});
