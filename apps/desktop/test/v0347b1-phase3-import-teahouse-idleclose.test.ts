/**
 * Permanent verification suite for v0.3.47-beta.1 Track P3-3:
 * 1. Brand-pure read-only local workspace importer (`workspaceImportClient.ts` + `WorkspaceImportModal.tsx` + `OnboardingView.tsx`)
 * 2. TeaHouse honest privacy & consultation copy (`TeaHouseSurface.tsx`)
 * 3. Capability-negotiated guarded idle close (`tabCloseGuard.ts` + `TabCloseGuardedRow.tsx` + `ShellWork.tsx`)
 *
 * Uses compiled JSX rendering (`renderToStaticMarkup`) + live store/RPC contract assertions (0 `.tsx` source-grep).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import { afterEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import type { Agent, AgentSource, AgentStatus, Device } from "@herdr-pocket/protocol";
import { scanBrandText } from "../../../scripts/verify/brand-hygiene-watchdog.mjs";

const VIRTUAL_REACT_DOM_URL = new URL("./__virtual_p3_3_react_dom.mjs", import.meta.url).href;
const VIRTUAL_RADIX_DIALOG_URL = new URL("./__virtual_p3_3_radix_dialog.mjs", import.meta.url).href;
const VIRTUAL_RADIX_SELECT_URL = new URL("./__virtual_p3_3_radix_select.mjs", import.meta.url).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@xterm/")) {
      return { url: `virtual-xterm:${specifier}`, shortCircuit: true };
    }
    if (specifier === "monaco-editor" || specifier.startsWith("monaco-editor/")) {
      return { url: `virtual-monaco:${specifier}`, shortCircuit: true };
    }
    if (specifier === "react-dom" && context.parentURL?.includes("/src/")) {
      return { url: VIRTUAL_REACT_DOM_URL, shortCircuit: true };
    }
    if (specifier === "@radix-ui/react-dialog") {
      return { url: VIRTUAL_RADIX_DIALOG_URL, shortCircuit: true };
    }
    if (specifier === "@radix-ui/react-select") {
      return { url: VIRTUAL_RADIX_SELECT_URL, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === VIRTUAL_REACT_DOM_URL) {
      return {
        format: "module",
        shortCircuit: true,
        source:
          'import * as RD from "react-dom"; export * from "react-dom"; export const createPortal = (node) => node; export default { ...RD, createPortal };',
      };
    }
    if (url === VIRTUAL_RADIX_DIALOG_URL) {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          import React from "react";
          const Ctx = React.createContext(false);
          export const Root = ({ open, children }) => React.createElement(Ctx.Provider, { value: Boolean(open) }, children);
          export const Portal = ({ children }) => React.useContext(Ctx) ? React.createElement(React.Fragment, null, children) : null;
          export const Overlay = ({ children, ...p }) => React.createElement("div", { "data-radix-overlay": "true", ...p }, children);
          export const Content = ({ children, onOpenAutoFocus, onPointerDownOutside, onInteractOutside, onFocusOutside, onEscapeKeyDown, ...p }) => React.createElement("div", { role: "dialog", ...p }, children);
          export const Title = ({ children, ...p }) => React.createElement("h2", p, children);
          export const Description = ({ children, ...p }) => React.createElement("p", p, children);
          export const Close = ({ children, asChild, ...p }) => asChild ? children : React.createElement("button", { type: "button", ...p }, children);
          export const Trigger = ({ children, asChild, ...p }) => asChild ? children : React.createElement("button", { type: "button", ...p }, children);
        `,
      };
    }
    if (url === VIRTUAL_RADIX_SELECT_URL) {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          import React from "react";
          export const Root = ({ children }) => React.createElement("div", { "data-radix-select": "true" }, children);
          export const Trigger = ({ children, ...p }) => React.createElement("button", { type: "button", role: "combobox", ...p }, children);
          export const Value = ({ placeholder }) => React.createElement("span", null, placeholder || "");
          export const Icon = ({ children, ...p }) => React.createElement("span", p, children);
          export const Portal = ({ children }) => React.createElement(React.Fragment, null, children);
          export const Content = ({ children, onCloseAutoFocus, sideOffset, collisionPadding, position, ...p }) => React.createElement("div", p, children);
          export const Viewport = ({ children, ...p }) => React.createElement("div", p, children);
          export const Group = ({ children, ...p }) => React.createElement("div", p, children);
          export const Label = ({ children, ...p }) => React.createElement("div", p, children);
          export const Separator = () => React.createElement("hr");
          export const Item = ({ children, ...p }) => React.createElement("div", { role: "option", ...p }, children);
          export const ItemText = ({ children }) => React.createElement("span", null, children);
          export const ItemIndicator = ({ children, ...p }) => React.createElement("span", p, children);
        `,
      };
    }
    if (url.startsWith("virtual-xterm:")) {
      return {
        format: "module",
        shortCircuit: true,
        source:
          "export class Terminal {} export class FitAddon {} export class SearchAddon {} export class Unicode11Addon {} export class WebLinksAddon {} export class WebglAddon {} export class CanvasAddon {} export class ImageAddon {} export default {};",
      };
    }
    if (url.startsWith("virtual-monaco:")) {
      return { format: "module", shortCircuit: true, source: "export default {}; export const editor = {};" };
    }
    if (/\.(?:css|png|jpg|jpeg|webp|svg|woff2?)$/i.test(url)) {
      return { format: "module", shortCircuit: true, source: "export default '';" };
    }
    if (url.endsWith(".tsx")) {
      const sourceText = fs.readFileSync(fileURLToPath(url), "utf8");
      const out = ts.transpileModule(sourceText, {
        fileName: fileURLToPath(url),
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
        },
      });
      return { format: "module", shortCircuit: true, source: out.outputText };
    }
    return nextLoad(url, context);
  },
});

const React = await import("react");
const { renderToStaticMarkup } = await import("react-dom/server");
const { ToastProvider } = await import("../src/components/PocketUI.tsx");
const { WorkspaceImportModal } = await import("../src/components/WorkspaceImportModal.tsx");
const { MachinesGraduatedSection } = await import("../src/views/settings/MachinesGraduatedSection.tsx");
const { OnboardingView } = await import("../src/views/OnboardingView.tsx");
const { TeaHouseFullStage, TeaHouseModals } = await import("../src/components/TeaHouseSurface.tsx");
const {
  OPEN_WORKSPACE_IMPORT_EVENT,
  WORKSPACE_IMPORT_UNSUPPORTED_MESSAGE,
  WorkspaceImportUnsupportedError,
  closeWorkspaceImportModal,
  discoverImportableWorkspaces,
  formatImportSkipReason,
  formatUndoSkipReason,
  formatWorkspaceImportError,
  hostSupportsWorkspaceImport,
  importDiscoveredWorkspaces,
  isCandidateSelectable,
  openWorkspaceImportModal,
  selectDefaultImportHostId,
  undoWorkspaceImport,
  validateDiscoverImportableParams,
  workspaceImportModalStore,
} = await import("../src/lib/workspaceImportClient.ts");
const {
  attemptGuardedIdleClose,
  getSingleGuardedIdleCloseTarget,
  hostSupportsGuardedIdleClose,
  isEligibleForGuardedIdleClose,
  shouldConfirmClosingAgentTab,
} = await import("../src/shell/tabCloseGuard.ts");
const { GUARDED_IDLE_CLOSE_REMEMBER_LABEL, TabCloseGuardedRow } = await import(
  "../src/shell/TabCloseGuardedRow.tsx"
);
const {
  TabCloseConfirmModal,
  closeConfirmStore,
  requestClosePane,
  requestCloseShellTab,
} = await import("../src/shell/ShellWork.tsx");
const { openAgentTab, shellStore, splitTabPane, tabLeaves } = await import("../src/shell/shellStore.ts");
const { dirtyFilePanesStore, setDirtyFilePaneState } = await import("../src/views/WorkbenchView.tsx");
const { DEMO_URL, mockApi } = await import("../src/lib/mock.ts");
const { liveStore, settingsStore, updateSettings } = await import("../src/lib/store.ts");
const { assistantStore, updateAssistantSettings } = await import("../src/lib/assistant.ts");
const { ensureTeaHouseStarted, setTeaE2eeModalOpen, stopTeaHouse, teaHouseStore } = await import(
  "../src/lib/teaHouse.ts"
);

const INITIAL_SETTINGS = settingsStore.get();
const INITIAL_LIVE = liveStore.get();
const INITIAL_SHELL = shellStore.get();
const ORIG_MOCK_CALL = mockApi.call;

type CapableDevice = Device & {
  capabilities?: { guardedIdleClose?: boolean; workspaceImport?: boolean };
};

function makeHost(
  id: string,
  capabilities?: { guardedIdleClose?: boolean; workspaceImport?: boolean },
  online = true,
): CapableDevice {
  return {
    id,
    name: `Host ${id}`,
    kind: "host",
    platform: "darwin",
    online,
    createdAt: 1,
    lastSeenAt: 1,
    ...(capabilities ? { capabilities } : {}),
  };
}

function makeAgent(
  id: string,
  overrides: Partial<Agent> & { source?: AgentSource; status?: AgentStatus } = {},
): Agent {
  const source: AgentSource = overrides.source ?? "hc";
  const deviceId = overrides.deviceId ?? "host-cap";
  const localId = overrides.localId ?? id;
  return {
    key: overrides.key ?? `${deviceId}/${source}:${localId}`,
    deviceId,
    source,
    localId,
    harness: overrides.harness ?? (overrides.isShell ? "zsh" : "codex"),
    title: overrides.title ?? id,
    where: overrides.where ?? "demo",
    cwd: overrides.cwd ?? "/workspace/demo",
    status: overrides.status ?? "idle",
    isShell: overrides.isShell ?? false,
    exitedToShell: overrides.exitedToShell ?? false,
    updatedAt: overrides.updatedAt ?? 1_700_000_000_000,
    ...overrides,
  };
}

afterEach(() => {
  mockApi.call = ORIG_MOCK_CALL;
  closeWorkspaceImportModal();
  closeConfirmStore.set(null);
  dirtyFilePanesStore.set({});
  settingsStore.set(INITIAL_SETTINGS);
  liveStore.set(INITIAL_LIVE);
  shellStore.set(INITIAL_SHELL);
  setTeaE2eeModalOpen(false);
  stopTeaHouse();
});

describe("P3-3 Deliverable 1: Brand-pure read-only local workspace importer", () => {
  test("exact Codex RPC contract: scoped directory/archive params (never sourceKind in request, never empty {}), import & undo skipped shapes, and unsupported fallback", async () => {
    assert.equal(OPEN_WORKSPACE_IMPORT_EVENT, "pocket:open-workspace-import");

    openWorkspaceImportModal("host-cap");
    assert.deepEqual(workspaceImportModalStore.get(), { open: true, deviceId: "host-cap" });
    closeWorkspaceImportModal();
    assert.deepEqual(workspaceImportModalStore.get(), { open: false, deviceId: null });

    // Host capability check strictly requires `=== true`
    assert.equal(hostSupportsWorkspaceImport(makeHost("h1", { workspaceImport: true })), true);
    assert.equal(hostSupportsWorkspaceImport(makeHost("h2", { workspaceImport: false })), false);
    assert.equal(hostSupportsWorkspaceImport(makeHost("h3")), false);
    assert.equal(hostSupportsWorkspaceImport(undefined), false);

    // Default host selector prefers requested online host -> local online host -> first online host
    const devices = {
      "h-off": makeHost("h-off", { workspaceImport: true }, false),
      "h-local": makeHost("h-local", { workspaceImport: true }, true),
      "h-other": makeHost("h-other", { workspaceImport: true }, true),
    };
    assert.equal(selectDefaultImportHostId(devices, "h-other", "h-local"), "h-other");
    assert.equal(selectDefaultImportHostId(devices, null, "h-local"), "h-local");
    assert.equal(selectDefaultImportHostId(devices, "h-off", "h-local"), "h-local");

    // Directory mode MUST reject empty roots (zero whole-machine scan RPC sent)
    const calls: Array<{ deviceId: string; method: string; params: Record<string, unknown> }> = [];
    const spyRpc = async (deviceId: string, method: string, params: Record<string, unknown>) => {
      calls.push({ deviceId, method, params });
      if (method === "workspace.discoverImportable") {
        return {
          planId: "plan-1",
          sourceKind: params.archivePath ? "archive" : "directory",
          candidates: [
            {
              candidateId: "cand-ok",
              name: "core-api",
              folder: "/workspace/projects/core-api",
              groupName: "后端",
              conflict: "none",
            },
            {
              candidateId: "cand-dup-folder",
              name: "existing-app",
              folder: "/workspace/projects/existing-app",
              conflict: "same_folder",
              existingSpaceId: "sp-existing",
            },
            {
              candidateId: "cand-dup-name",
              name: "shared-name",
              folder: "/workspace/projects/shared-name-v2",
              conflict: "same_name_diff_folder",
            },
            {
              candidateId: "cand-bad",
              name: "locked-dir",
              folder: "/workspace/projects/locked-dir",
              conflict: "unreadable",
            },
          ],
        };
      }
      if (method === "workspace.importSpaces") {
        return {
          importId: "imp-42",
          created: [
            {
              candidateId: "cand-ok",
              spaceId: "sp-new-1",
              name: "core-api",
              folder: "/workspace/projects/core-api",
              groupName: "后端",
            },
            {
              candidateId: "cand-dup-name",
              spaceId: "sp-new-2",
              name: "shared-name-v2",
              folder: "/workspace/projects/shared-name-v2",
            },
          ],
          skipped: [{ candidateId: "cand-dup-folder", reason: "same_folder" }],
        };
      }
      if (method === "workspace.undoImport") {
        return {
          undone: ["sp-new-1"],
          skipped: [{ spaceId: "sp-new-2", reason: "not_empty" }],
        };
      }
      throw Object.assign(new Error("unknown method"), { code: "unknown_method" });
    };

    assert.equal(validateDiscoverImportableParams({ sourceKind: "directory", roots: [] }).ok, false);
    await assert.rejects(
      () => discoverImportableWorkspaces("h-local", { sourceKind: "directory", roots: [], callRpc: spyRpc }),
      /绝对目录路径/,
    );
    assert.equal(calls.length, 0, "Empty directory roots must NEVER send an RPC");

    // Archive mode MUST reject empty archivePath
    await assert.rejects(
      () => discoverImportableWorkspaces("h-local", { sourceKind: "archive", archivePath: "", callRpc: spyRpc }),
      /记录文件的绝对路径/,
    );
    assert.equal(calls.length, 0, "Empty archivePath must NEVER send an RPC");

    // Directory mode sends exact `{ roots }` without `sourceKind`
    const dirPlan = await discoverImportableWorkspaces("h-local", {
      sourceKind: "directory",
      roots: ["/workspace/projects"],
      callRpc: spyRpc,
    });
    assert.deepEqual(calls[0]?.params, { roots: ["/workspace/projects"] });
    assert.equal("sourceKind" in (calls[0]?.params ?? {}), false, "request params must NEVER include sourceKind");
    assert.equal(dirPlan.planId, "plan-1");
    assert.equal(dirPlan.sourceKind, "directory");
    assert.equal(dirPlan.candidates.length, 4);
    assert.equal(isCandidateSelectable(dirPlan.candidates[0]!), true);
    assert.equal(isCandidateSelectable(dirPlan.candidates[1]!), false);
    assert.equal(isCandidateSelectable(dirPlan.candidates[2]!), true);
    assert.equal(isCandidateSelectable(dirPlan.candidates[3]!), false);

    // Archive mode without roots sends exact `{ archivePath }` (no sourceKind, no empty roots)
    const archPlan = await discoverImportableWorkspaces("h-local", {
      sourceKind: "archive",
      archivePath: "/workspace/workspaces.json",
      callRpc: spyRpc,
    });
    assert.deepEqual(calls[1]?.params, { archivePath: "/workspace/workspaces.json" });
    assert.equal("sourceKind" in (calls[1]?.params ?? {}), false);
    assert.equal(archPlan.sourceKind, "archive");

    // Archive mode with explicit roots sends exact `{ archivePath, roots }`
    await discoverImportableWorkspaces("h-local", {
      sourceKind: "archive",
      archivePath: "/workspace/workspaces.json",
      roots: ["/workspace"],
      callRpc: spyRpc,
    });
    assert.deepEqual(calls[2]?.params, { archivePath: "/workspace/workspaces.json", roots: ["/workspace"] });

    // Import selected candidates with rename map keyed by candidateId
    const impRes = await importDiscoveredWorkspaces(
      "h-local",
      {
        planId: "plan-1",
        candidateIds: ["cand-ok", "cand-dup-name"],
        renames: { "cand-dup-name": "shared-name-v2" },
      },
      { callRpc: spyRpc },
    );
    assert.deepEqual(calls[3]?.params, {
      planId: "plan-1",
      candidateIds: ["cand-ok", "cand-dup-name"],
      renames: { "cand-dup-name": "shared-name-v2" },
    });
    assert.equal(impRes.importId, "imp-42");
    assert.equal(impRes.created.length, 2);
    assert.deepEqual(impRes.skipped, [{ candidateId: "cand-dup-folder", reason: "same_folder" }]);
    assert.ok(formatImportSkipReason("same_folder").includes("已存在"));
    assert.ok(formatImportSkipReason("same_name_diff_folder").includes("重命名"));
    assert.ok(formatImportSkipReason("unreadable").includes("不可读取"));

    // Undo import parses exact `{ undone, skipped: [{ spaceId, reason }] }`
    const undoRes = await undoWorkspaceImport("h-local", "imp-42", { callRpc: spyRpc });
    assert.deepEqual(calls[4]?.params, { importId: "imp-42" });
    assert.deepEqual(undoRes.undone, ["sp-new-1"]);
    assert.deepEqual(undoRes.skipped, [{ spaceId: "sp-new-2", reason: "not_empty" }]);
    for (const reason of ["missing", "modified", "active", "not_empty", "unverified"] as const) {
      assert.ok(formatUndoSkipReason(reason).length > 0);
    }

    // Older hostd returning unknown_method -> graceful plain-language Chinese notice
    const oldHostRpc = async () => {
      throw Object.assign(new Error("RPC unknown method: workspace.discoverImportable"), { code: "unknown_method" });
    };
    await assert.rejects(
      () => discoverImportableWorkspaces("h-old", { sourceKind: "directory", roots: ["/workspace"], callRpc: oldHostRpc }),
      (err: unknown) => {
        assert.ok(err instanceof WorkspaceImportUnsupportedError);
        assert.equal(formatWorkspaceImportError(err), WORKSPACE_IMPORT_UNSUPPORTED_MESSAGE);
        return true;
      },
    );

    // Default mock server `{ ok: true }` response -> graceful unsupported notice
    settingsStore.set({ ...INITIAL_SETTINGS, server: DEMO_URL });
    await assert.rejects(
      () => discoverImportableWorkspaces("dev-mac", { sourceKind: "directory", roots: ["/workspace"] }),
      (err: unknown) => {
        assert.ok(err instanceof WorkspaceImportUnsupportedError);
        assert.equal(formatWorkspaceImportError(err), WORKSPACE_IMPORT_UNSUPPORTED_MESSAGE);
        return true;
      },
    );
  });

  test("WorkspaceImportModal & OnboardingView compiled rendering: Pocket primitives only, scoped UX copy, and 0 brand violations", () => {
    settingsStore.set({ ...INITIAL_SETTINGS, server: "https://pocket.example.com" });
    liveStore.set({
      ...INITIAL_LIVE,
      devices: {
        "h-1": makeHost("h-1", { workspaceImport: true, guardedIdleClose: true }),
      },
    });
    openWorkspaceImportModal("h-1");

    const modalHtml = renderToStaticMarkup(
      React.createElement(ToastProvider, null, React.createElement(WorkspaceImportModal)),
    );
    assert.ok(modalHtml.includes('data-testid="workspace-import-modal"'));
    assert.ok(modalHtml.includes("从本机已有工作区导入"));
    assert.ok(modalHtml.includes("扫描本机目录"));
    assert.ok(modalHtml.includes("从工作区记录文件导入"));
    assert.ok(modalHtml.includes("仅扫描你指定的目录范围，不会全盘遍历你的电脑"));
    assert.ok(modalHtml.includes('data-testid="workspace-import-discover-btn"'));
    assert.ok(modalHtml.includes('data-testid="workspace-import-submit-btn"'));
    // Zero native OS form primitives
    assert.equal(/<select\b|<option\b/.test(modalHtml), false, "Must NEVER render native <select>");
    assert.equal(
      /<input\b[^>]*type=["'](?:checkbox|radio)["']/.test(modalHtml),
      false,
      "Must NEVER render native checkbox/radio",
    );
    // 100% brand purity & zero emojis
    assert.deepEqual(scanBrandText("apps/desktop/src/components/WorkspaceImportModal.tsx", modalHtml), []);
    assert.equal(/\p{Extended_Pictographic}/u.test(modalHtml), false);

    // Import is a workspace action, not a server connection method.
    closeWorkspaceImportModal();
    settingsStore.set({ ...INITIAL_SETTINGS, server: null });
    const onboardHtml = renderToStaticMarkup(
      React.createElement(
        ToastProvider,
        null,
        React.createElement(OnboardingView, { frame: true, onClose: () => {} }),
      ),
    );
    // Verify the two available connection paths, not the greeting used above them.
    assert.match(onboardHtml, /Atmamis/);
    const choices = [...onboardHtml.matchAll(/<button[^>]*data-testid="onboarding-([^"]+)"/g)]
      .map(match => match[1]).sort();
    assert.deepEqual(choices, choices.includes("official-btn")
      ? ["connect-relay-btn", "official-btn"] : ["existing", "quick-start"]);
    assert.doesNotMatch(onboardHtml, /更多选项|导入本机工作区|onboarding-workspace-import-btn/);
    const machines = renderToStaticMarkup(
      React.createElement(ToastProvider, null, React.createElement(MachinesGraduatedSection)),
    );
    assert.ok(machines.includes('data-testid="machines-import-workspace-btn"'));
    assert.ok(machines.includes("从本机已有工作区导入"));
    assert.deepEqual(scanBrandText("apps/desktop/src/views/OnboardingView.tsx", onboardHtml), []);
  });
});

describe("P3-3 Deliverable 2: TeaHouse honest privacy & consultation copy", () => {
  test("TeaHouseFullStage & TeaHouseModals distinguish private friend/group cipher storage from desensitized model consultation with zero forbidden jargon", async () => {
    settingsStore.set({ ...INITIAL_SETTINGS, server: DEMO_URL, deviceId: "desktop-p33-tea" });
    await updateAssistantSettings({ teaHouseEnabled: true });
    await ensureTeaHouseStarted();
    const st = teaHouseStore.get();
    const dmRoom = st.rooms.find((r) => r.kind === "dm")!;
    assert.ok(dmRoom);

    // Seed a verified assistant consultation message inside the active room
    const consultMsg = {
      msgId: "consult-msg-1",
      roomId: dmRoom.id,
      seq: 999,
      senderIdentityId: st.identity!.identityId,
      senderDisplayName: st.identity!.displayName,
      senderAvatarId: st.identity!.avatarId,
      text: "【助理请教】关于今天方案的脱敏摘要请教",
      verified: true,
      createdAt: Date.now(),
    };
    teaHouseStore.set((prev) => ({
      ...prev,
      activeRoomId: dmRoom.id,
      e2eeModalOpen: true,
      messagesByRoom: {
        ...prev.messagesByRoom,
        [dmRoom.id]: [...(prev.messagesByRoom[dmRoom.id] ?? []), consultMsg],
      },
    }));

    const stageHtml = renderToStaticMarkup(
      React.createElement(
        ToastProvider,
        null,
        React.createElement(TeaHouseFullStage, { onShrinkToSideCard: () => {} }),
      ),
    );
    assert.ok(stageHtml.includes("好友密文直连 · 助理脱敏咨询"));
    assert.ok(stageHtml.includes('data-testid="tea-assistant-consult-row"'));
    assert.ok(stageHtml.includes('data-testid="tea-consult-privacy-note"'));
    assert.ok(stageHtml.includes("仅将你主动勾选/发送的脱敏摘录提交给模型"));
    assert.ok(stageHtml.includes("不属于双方私聊/群聊的加密通道"));

    const modalsHtml = renderToStaticMarkup(
      React.createElement(ToastProvider, null, React.createElement(TeaHouseModals)),
    );
    assert.ok(modalsHtml.includes('data-testid="tea-e2ee-modal"'));
    assert.ok(modalsHtml.includes('data-testid="tea-privacy-boundary-copy"'));
    assert.ok(modalsHtml.includes("好友私聊与群聊采用加密传输与本地密文存储"));
    assert.ok(modalsHtml.includes("仅将你主动勾选/发送的脱敏摘录提交给模型，不属于双方加密通道"));

    // Preserve zero engineering jargon & 0 brand violations
    for (const html of [stageHtml, modalsHtml]) {
      assert.equal(html.includes("端到端加密"), false, "Must preserve clean non-jargon UI copy");
      assert.equal(html.includes("指纹"), false, "Must preserve clean non-jargon UI copy");
      assert.deepEqual(scanBrandText("apps/desktop/src/components/TeaHouseSurface.tsx", html), []);
      assert.equal(/\p{Extended_Pictographic}/u.test(html), false);
    }

    await updateAssistantSettings({ teaHouseEnabled: false });
    assert.equal(assistantStore.get().settings.teaHouseEnabled, false);
  });
});

describe("P3-3 Deliverable 3: Capability-negotiated guarded idle close", () => {
  test("capability gate, strict status/subagent/dirty eligibility, and terminal.closeIfIdle fallback invariants", async () => {
    const capableHost = makeHost("host-cap", { guardedIdleClose: true });
    const disabledHost = makeHost("host-off", { guardedIdleClose: false });
    const legacyHost = makeHost("host-old");

    assert.equal(hostSupportsGuardedIdleClose(capableHost), true);
    assert.equal(hostSupportsGuardedIdleClose(disabledHost), false);
    assert.equal(hostSupportsGuardedIdleClose(legacyHost), false);
    assert.equal(hostSupportsGuardedIdleClose(null), false);

    // Default shouldConfirmClosingAgentTab behavior remains 100% unchanged
    for (const status of ["working", "blocked", "idle", "done", "unknown"] as AgentStatus[]) {
      assert.equal(shouldConfirmClosingAgentTab(makeAgent(`def-${status}`, { status })), true);
    }

    // Eligibility matrix: ONLY live non-bare-shell Agent with status strictly idle|done, 0 subagentsWorking, 0 dirtyFiles, guardedIdleClose===true
    assert.equal(
      isEligibleForGuardedIdleClose(makeAgent("ok-idle", { status: "idle", subagentsWorking: 0 }), {
        device: capableHost,
        hasDirtyFiles: false,
      }),
      true,
    );
    assert.equal(
      isEligibleForGuardedIdleClose(makeAgent("ok-done", { status: "done" }), {
        device: capableHost,
        hasDirtyFiles: false,
      }),
      true,
    );
    // Forbidden statuses (NEVER unknown/working/blocked!)
    for (const badStatus of ["unknown", "working", "blocked"] as AgentStatus[]) {
      assert.equal(
        isEligibleForGuardedIdleClose(makeAgent(`bad-${badStatus}`, { status: badStatus }), {
          device: capableHost,
          hasDirtyFiles: false,
        }),
        false,
        `status=${badStatus} MUST NEVER be eligible for guarded idle close`,
      );
    }
    // Active subagents, dirty files, bare shell, exitedToShell, uniflo, legacy host -> ALL false
    assert.equal(
      isEligibleForGuardedIdleClose(makeAgent("sub-busy", { status: "idle", subagentsWorking: 1 }), {
        device: capableHost,
        hasDirtyFiles: false,
      }),
      false,
    );
    assert.equal(
      isEligibleForGuardedIdleClose(makeAgent("dirty", { status: "idle" }), {
        device: capableHost,
        hasDirtyFiles: true,
      }),
      false,
    );
    assert.equal(
      isEligibleForGuardedIdleClose(makeAgent("shell", { status: "idle", isShell: true }), {
        device: capableHost,
        hasDirtyFiles: false,
      }),
      false,
    );
    assert.equal(
      isEligibleForGuardedIdleClose(makeAgent("exited", { status: "idle", exitedToShell: true }), {
        device: capableHost,
        hasDirtyFiles: false,
      }),
      false,
    );
    assert.equal(
      isEligibleForGuardedIdleClose(makeAgent("hist", { source: "uniflo", status: "idle" }), {
        device: capableHost,
        hasDirtyFiles: false,
      }),
      false,
    );
    assert.equal(
      isEligibleForGuardedIdleClose(makeAgent("legacy", { status: "idle", deviceId: "host-old" }), {
        device: legacyHost,
        hasDirtyFiles: false,
      }),
      false,
    );

    // attemptGuardedIdleClose sends exact payload and ONLY accepts `{ outcome: "closed" }`
    const target = makeAgent("idle-sess", {
      status: "idle",
      sessionKey: "sess-abc",
      sessionClearedAt: 1_700_000_123_000,
    });
    let capturedMethod = "";
    let capturedParams: unknown = null;
    const closedDecision = await attemptGuardedIdleClose(target, {
      operationId: "op-exact-1",
      callRpc: async (_dev, method, params) => {
        capturedMethod = method;
        capturedParams = params;
        return { outcome: "closed" };
      },
    });
    assert.equal(closedDecision, "closed");
    assert.equal(capturedMethod, "terminal.closeIfIdle");
    assert.deepEqual(capturedParams, {
      agent: target.key,
      operationId: "op-exact-1",
      expectedStatus: "idle",
      expectedSessionKey: "sess-abc",
      expectedClearBoundaryTs: 1_700_000_123_000,
    });

    // Every non-"closed" outcome or error MUST return "fallback_confirm"
    for (const outcome of ["notEligible", "staleTarget", "unsupported", "unknownOutcome"] as const) {
      const dec = await attemptGuardedIdleClose(target, {
        operationId: `op-${outcome}`,
        callRpc: async () => ({ outcome, currentStatus: "working", reason: "changed" }),
      });
      assert.equal(dec, "fallback_confirm", `outcome=${outcome} must fallback to confirm modal`);
    }
    assert.equal(
      await attemptGuardedIdleClose(target, {
        operationId: "op-ok-only",
        callRpc: async () => ({ ok: true }),
      }),
      "fallback_confirm",
      "Generic { ok: true } without outcome==='closed' must fallback to confirm modal",
    );
    assert.equal(
      await attemptGuardedIdleClose(target, {
        operationId: "op-throw",
        callRpc: async () => {
          throw new Error("network timeout");
        },
      }),
      "fallback_confirm",
    );

    // Status "unknown" must short-circuit to fallback_confirm without sending RPC
    let calledOnUnknown = false;
    assert.equal(
      await attemptGuardedIdleClose(makeAgent("unk", { status: "unknown" }), {
        operationId: "op-unk",
        callRpc: async () => {
          calledOnUnknown = true;
          return { outcome: "closed" };
        },
      }),
      "fallback_confirm",
    );
    assert.equal(calledOnUnknown, false);
  });

  test("TabCloseConfirmModal renders TabCloseGuardedRow ONLY for single eligible idle/done target on capable host with 0 dirty files", () => {
    const capableHost = makeHost("host-cap", { guardedIdleClose: true });
    const legacyHost = makeHost("host-old");
    const idleCap = makeAgent("idle-cap", { deviceId: "host-cap", status: "idle" });
    const unknownCap = makeAgent("unk-cap", { deviceId: "host-cap", status: "unknown" });
    const idleOld = makeAgent("idle-old", { deviceId: "host-old", status: "idle" });

    liveStore.set({
      ...INITIAL_LIVE,
      devices: { "host-cap": capableHost, "host-old": legacyHost },
      agents: { "host-cap": [idleCap, unknownCap], "host-old": [idleOld] },
    });

    // Standalone TabCloseGuardedRow renders PocketCheckbox (role="checkbox") with exact label
    const rowHtml = renderToStaticMarkup(
      React.createElement(TabCloseGuardedRow, { checked: false, onCheckedChange: () => {} }),
    );
    assert.ok(rowHtml.includes('data-testid="tab-close-guarded-idle-row"'));
    assert.ok(rowHtml.includes('role="checkbox"'));
    assert.ok(rowHtml.includes(GUARDED_IDLE_CLOSE_REMEMBER_LABEL));
    assert.equal(/<input\b[^>]*type=["']checkbox["']/.test(rowHtml), false);

    // 1. Eligible single idle agent on capable host -> modal renders checkbox row
    openAgentTab(idleCap.key, "term", { followSpace: false });
    const tabIdleCap = shellStore.get().tabs[0]!;
    closeConfirmStore.set({
      kind: "tabs",
      tabs: [tabIdleCap],
      protectedAgents: [idleCap],
      dirtyFiles: [],
      closeMode: "killLive",
    });
    assert.equal(getSingleGuardedIdleCloseTarget(closeConfirmStore.get(), liveStore.get().devices)?.key, idleCap.key);
    const eligibleModalHtml = renderToStaticMarkup(
      React.createElement(ToastProvider, null, React.createElement(TabCloseConfirmModal)),
    );
    assert.ok(eligibleModalHtml.includes('data-testid="tab-close-guarded-idle-row"'));
    assert.ok(eligibleModalHtml.includes(GUARDED_IDLE_CLOSE_REMEMBER_LABEL));

    // 2. Legacy host without guardedIdleClose -> checkbox row MUST NOT render
    closeConfirmStore.set({
      kind: "tabs",
      tabs: [tabIdleCap],
      protectedAgents: [idleOld],
      dirtyFiles: [],
      closeMode: "killLive",
    });
    assert.equal(getSingleGuardedIdleCloseTarget(closeConfirmStore.get(), liveStore.get().devices), null);
    const legacyModalHtml = renderToStaticMarkup(
      React.createElement(ToastProvider, null, React.createElement(TabCloseConfirmModal)),
    );
    assert.equal(legacyModalHtml.includes('data-testid="tab-close-guarded-idle-row"'), false);

    // 3. Unknown status on capable host -> checkbox row MUST NOT render
    closeConfirmStore.set({
      kind: "tabs",
      tabs: [tabIdleCap],
      protectedAgents: [unknownCap],
      dirtyFiles: [],
      closeMode: "killLive",
    });
    const unknownModalHtml = renderToStaticMarkup(
      React.createElement(ToastProvider, null, React.createElement(TabCloseConfirmModal)),
    );
    assert.equal(unknownModalHtml.includes('data-testid="tab-close-guarded-idle-row"'), false);

    // 4. Dirty file present alongside eligible idle agent -> checkbox row MUST NOT render
    closeConfirmStore.set({
      kind: "tabs",
      tabs: [tabIdleCap],
      protectedAgents: [idleCap],
      dirtyFiles: [{ paneId: "p-dirty", title: "draft.ts", path: "src/draft.ts" }],
      closeMode: "killLive",
    });
    const dirtyModalHtml = renderToStaticMarkup(
      React.createElement(ToastProvider, null, React.createElement(TabCloseConfirmModal)),
    );
    assert.equal(dirtyModalHtml.includes('data-testid="tab-close-guarded-idle-row"'), false);
  });

  test("requestCloseShellTab & requestClosePane live flow: closed outcome closes cleanly with 0 terminal.kill; fallback outcome opens confirm modal; legacy host & unknown status always confirm", async () => {
    const capableHost = makeHost("host-cap", { guardedIdleClose: true });
    const legacyHost = makeHost("host-old");
    const idleA = makeAgent("idle-a", { deviceId: "host-cap", status: "idle", sessionKey: "s-a" });
    const doneB = makeAgent("done-b", { deviceId: "host-cap", status: "done", sessionKey: "s-b" });
    const splitIdle = makeAgent("split-idle", { deviceId: "host-cap", status: "idle", sessionKey: "s-sp" });
    const unknownCap = makeAgent("unk-cap", { deviceId: "host-cap", status: "unknown" });
    const idleLegacy = makeAgent("idle-old", { deviceId: "host-old", status: "idle" });

    settingsStore.set({ ...INITIAL_SETTINGS, server: DEMO_URL });
    updateSettings({ closeIdleAgentWithoutConfirm: true });

    const rpcLog: Array<{ to: string; method: string; params: Record<string, unknown> }> = [];
    let nextCloseIfIdleOutcome: Record<string, unknown> = { outcome: "closed" };
    mockApi.call = (async (to: string, method: string, params: Record<string, unknown>) => {
      rpcLog.push({ to, method, params });
      if (method === "terminal.closeIfIdle") {
        return nextCloseIfIdleOutcome;
      }
      return { ok: true };
    }) as typeof mockApi.call;

    liveStore.set({
      ...INITIAL_LIVE,
      devices: { "host-cap": capableHost, "host-old": legacyHost },
      agents: {
        "host-cap": [idleA, doneB, splitIdle, unknownCap],
        "host-old": [idleLegacy],
      },
    });
    shellStore.set({ ...INITIAL_SHELL, tabs: [], active: null, activeBySpace: {} });

    // 1. Capable host + idle agent + outcome === "closed" -> closes tab, removes agent, ZERO modal, ZERO terminal.kill!
    openAgentTab(idleA.key, "term", { followSpace: false });
    const tabA = shellStore.get().tabs.find((t) => t.kind === "agent" && t.agentKey === idleA.key)!;
    requestCloseShellTab(tabA);
    await new Promise((r) => setTimeout(r, 10));

    assert.equal(closeConfirmStore.get(), null, "Successful guarded idle close must not open confirm modal");
    assert.equal(shellStore.get().tabs.some((t) => t.id === tabA.id), false, "Tab must close after outcome==='closed'");
    assert.equal(
      (liveStore.get().agents["host-cap"] ?? []).some((a) => a.key === idleA.key),
      false,
      "Agent must be removed from liveStore after outcome==='closed'",
    );
    assert.equal(rpcLog.some((c) => c.method === "terminal.closeIfIdle" && c.params.agent === idleA.key), true);
    assert.equal(rpcLog.some((c) => c.method === "terminal.kill"), false, "Must NEVER call bare terminal.kill");

    // 2. Capable host + done agent + outcome === "notEligible" -> falls back to TabCloseConfirmModal, ZERO terminal.kill!
    nextCloseIfIdleOutcome = { outcome: "notEligible", currentStatus: "working", reason: "busy" };
    openAgentTab(doneB.key, "term", { followSpace: false });
    const tabB = shellStore.get().tabs.find((t) => t.kind === "agent" && t.agentKey === doneB.key)!;
    requestCloseShellTab(tabB);
    await new Promise((r) => setTimeout(r, 10));

    const fallbackConfirm = closeConfirmStore.get();
    assert.ok(fallbackConfirm && fallbackConfirm.kind === "tabs", "notEligible outcome must open confirm modal");
    assert.deepEqual(fallbackConfirm.protectedAgents.map((a) => a.key), [doneB.key]);
    assert.equal(shellStore.get().tabs.some((t) => t.id === tabB.id), true, "Tab must stay open on fallback");
    assert.equal(rpcLog.some((c) => c.method === "terminal.kill"), false, "Fallback must NEVER call bare terminal.kill");
    closeConfirmStore.set(null);

    // 3. Split pane guarded idle close: closing idle agent pane via requestClosePane keeps sibling pane & 0 terminal.kill
    nextCloseIfIdleOutcome = { outcome: "closed" };
    openAgentTab(splitIdle.key, "term", { followSpace: false });
    const splitTab = shellStore.get().tabs.find((t) => t.kind === "agent" && t.agentKey === splitIdle.key)!;
    splitTabPane(splitTab.id, null, "right", {
      kind: "file",
      agentKey: splitIdle.key,
      path: "README.md",
      title: "README.md",
    });
    const refreshedSplit = shellStore.get().tabs.find((t) => t.id === splitTab.id)!;
    const agentLeaf = tabLeaves(refreshedSplit).find((l) => l.content.kind === "agent")!;
    requestClosePane(refreshedSplit.id, agentLeaf.id);
    await new Promise((r) => setTimeout(r, 10));

    assert.equal(closeConfirmStore.get(), null);
    const remainingSplit = shellStore.get().tabs.find((t) => t.id === splitTab.id)!;
    assert.deepEqual(tabLeaves(remainingSplit).map((l) => l.content.kind), ["file"]);
    assert.equal(rpcLog.some((c) => c.method === "terminal.kill"), false);

    // 4. Legacy host (no capabilities.guardedIdleClose) -> synchronously opens confirm modal, ZERO RPC sent!
    const rpcCountBeforeLegacy = rpcLog.length;
    openAgentTab(idleLegacy.key, "term", { followSpace: false });
    const tabLegacy = shellStore.get().tabs.find((t) => t.kind === "agent" && t.agentKey === idleLegacy.key)!;
    requestCloseShellTab(tabLegacy);
    assert.ok(closeConfirmStore.get(), "Legacy host must synchronously open confirm modal");
    assert.equal(rpcLog.length, rpcCountBeforeLegacy, "Legacy host must send zero closeIfIdle/kill RPCs");
    closeConfirmStore.set(null);

    // 5. Unknown status on capable host -> synchronously opens confirm modal, ZERO RPC sent!
    openAgentTab(unknownCap.key, "term", { followSpace: false });
    const tabUnknown = shellStore.get().tabs.find((t) => t.kind === "agent" && t.agentKey === unknownCap.key)!;
    requestCloseShellTab(tabUnknown);
    assert.ok(closeConfirmStore.get(), "Unknown status must synchronously open confirm modal even on capable host");
    assert.equal(rpcLog.length, rpcCountBeforeLegacy, "Unknown status must send zero closeIfIdle/kill RPCs");
    closeConfirmStore.set(null);

    // 6. Split tab with dirty file alongside eligible idle agent -> synchronously opens confirm modal!
    openAgentTab(doneB.key, "term", { followSpace: false });
    const dirtySplitTab = shellStore.get().tabs.find((t) => t.kind === "agent" && t.agentKey === doneB.key)!;
    splitTabPane(dirtySplitTab.id, null, "right", {
      kind: "file",
      agentKey: doneB.key,
      path: "src/draft.ts",
      title: "draft.ts",
    });
    const refreshedDirtySplit = shellStore.get().tabs.find((t) => t.id === dirtySplitTab.id)!;
    const dirtyFileLeaf = tabLeaves(refreshedDirtySplit).find((l) => l.content.kind === "file")!;
    setDirtyFilePaneState(dirtyFileLeaf.id, { title: "draft.ts", path: "src/draft.ts" });
    requestCloseShellTab(refreshedDirtySplit);
    assert.ok(closeConfirmStore.get(), "Dirty file alongside idle agent must open confirm modal");
    assert.equal(rpcLog.length, rpcCountBeforeLegacy);
    closeConfirmStore.set(null);

    // 7. Non-.json archivePath rejected; capabilities.workspaceImport===false allows preview but blocks write with reconnect hint
    const badArchive = validateDiscoverImportableParams({ sourceKind: "archive", archivePath: "/workspace/backup.txt" });
    assert.equal(badArchive.ok, false, "archivePath must require .json suffix");
    assert.match(formatWorkspaceImportError({ code: "forbidden", message: "core unavailable" }), /重新连接|只读/);
    const roHost = makeHost("h-ro", { workspaceImport: false });
    liveStore.set((prev) => ({ ...prev, devices: { ...prev.devices, [roHost.id]: roHost } }));
    openWorkspaceImportModal(roHost.id);
    const roModalHtml = renderToStaticMarkup(
      React.createElement(ToastProvider, null, React.createElement(WorkspaceImportModal)),
    );
    assert.match(roModalHtml, /data-testid="workspace-import-readonly-banner"/);
    closeWorkspaceImportModal();

    // 8. Late closeIfIdle result after target agent instance changed (sessionKey replaced) MUST NOT close or wipe new instance
    const lateGate: { resolve: ((value: unknown) => void) | null } = { resolve: null };
    const lateAgent = makeAgent("t-late", { deviceId: "host-cap", status: "idle", sessionKey: "sess-old" });
    liveStore.set((prev) => ({
      ...prev,
      agents: { ...prev.agents, "host-cap": [...(prev.agents["host-cap"] ?? []), lateAgent] },
    }));
    openAgentTab(lateAgent.key, "term", { followSpace: false });
    const lateTab = shellStore.get().tabs.find((t) => t.kind === "agent" && t.agentKey === lateAgent.key)!;
    const prevCall = mockApi.call;
    mockApi.call = (async (to: string, method: string, params: Record<string, unknown>) => {
      rpcLog.push({ to, method, params });
      if (method === "terminal.closeIfIdle") {
        return await new Promise((resolve) => { lateGate.resolve = resolve; });
      }
      return { ok: true };
    }) as typeof mockApi.call;
    requestCloseShellTab(lateTab);
    // Replace the agent instance with a new sessionKey before the late RPC resolves
    liveStore.set((prev) => ({
      ...prev,
      agents: {
        ...prev.agents,
        "host-cap": (prev.agents["host-cap"] ?? []).map((a) =>
          a.key === lateAgent.key ? { ...a, sessionKey: "sess-new", status: "working" as const } : a,
        ),
      },
    }));
    lateGate.resolve?.({ outcome: "closed" });
    await new Promise((r) => setTimeout(r, 15));
    mockApi.call = prevCall;
    const afterLate = (liveStore.get().agents["host-cap"] ?? []).find((a) => a.key === lateAgent.key);
    assert.ok(afterLate, "Late closeIfIdle must NOT wipe replaced agent instance");
    assert.equal(afterLate.sessionKey, "sess-new");
    assert.equal(shellStore.get().tabs.some((t) => t.id === lateTab.id), true, "Late closeIfIdle must NOT close tab after instance swap");
    assert.equal(closeConfirmStore.get(), null, "Late stale result must NOT open stale confirm modal");
  });
});
