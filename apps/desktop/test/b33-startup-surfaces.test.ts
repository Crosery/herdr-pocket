import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToReadableStream } from "react-dom/server";
import { installDesktopTsxHooks } from "./_t077InteractiveTsxHelper.mjs";

// Observe ESM resolution while the real application and workspace evaluate.
// No bundle-name assumptions or source inspection. A headless Node process
// cannot create xterm canvases; the terminal consumer itself remains real.
const resolutions = new Set<string>();
installDesktopTsxHooks({
  namespace: "startup-surfaces",
  stubs: {
    terminal: `export class Terminal {} export class FitAddon {} export class ImageAddon {}
      export class Unicode11Addon {} export class WebglAddon {}`,
  },
  resolveOverride(id: string, { parentURL }: { parentURL?: string }) {
    if (id.startsWith("@xterm/")) return { url: "virtual-startup-surfaces:terminal", shortCircuit: true };
    if (id.startsWith(".") && parentURL?.startsWith("file:")) {
      resolutions.add(new URL(id, parentURL).href.replace(/\.tsx?$/, ""));
    }
  },
});

const loaded = (path: string) => resolutions.has(new URL("../src/" + path, import.meta.url).href);

test("登录入口不执行工作台；进入桌面不预挂设置、远程面板和文件工具，文件首次打开按原路径加载", async () => {
  await import("../src/App.tsx");
  for (const name of ["shell/DesktopShell", "components/TerminalSurface", "views/WorkbenchView"]) {
    assert.equal(loaded(name), false, name);
  }
  const { DesktopShell } = await import("../src/shell/DesktopShell.tsx");
  assert.ok(DesktopShell);
  // Commands and the two frequent destinations must still be ready with the shell.
  for (const name of ["components/TerminalSurface", "views/AgentsView", "views/AssistantView"]) {
    assert.equal(loaded(name), true, name);
  }
  for (const name of ["views/settings/SettingsFrame", "views/WorkbenchView", "components/PortalViewerModal",
    "components/AiBrowserTabPane", "components/PortalTabPane", "components/LiveAvatarDiyModal"]) {
    assert.equal(loaded(name), false, name);
  }
  const { FileViewer } = await import("../src/views/WorkbenchSurfaces.tsx");
  const { FirstOpenBoundary } = await import("../src/components/FirstOpenBoundary.tsx");
  const path = "src/entry.ts";
  const viewer = createElement(FileViewer, { tab: { path, title: "entry.ts", agentKey: "demo/editor" } });
  const render = async (open: boolean) => {
    const errors: unknown[] = [];
    const result = await renderToReadableStream(createElement(FirstOpenBoundary, { open, children: viewer }), {
      onError: error => { errors.push(error); },
    });
    await result.allReady;
    const output = await new Response(result).text();
    assert.deepEqual(errors, []);
    return output;
  };
  assert.equal((await render(false)).includes(path), false);
  assert.equal(loaded("views/WorkbenchView"), false);
  assert.ok((await render(true)).includes(path));
  assert.equal(loaded("views/WorkbenchView"), true);
  // Both sides of the split must share unsaved state with close/delete guards.
  const { dirtyFilePanesStore, setDirtyFilePaneState } = await import("../src/shell/dirtyFilePanes.ts");
  const workbench = await import("../src/views/WorkbenchView.tsx");
  const id = "editor";
  try {
    setDirtyFilePaneState(id, { path, title: "entry.ts" });
    assert.equal(workbench.dirtyFilePanesStore.get()[id]?.path, path);
    assert.ok(workbench.matchesDeletedFilePath(path, "src", true));
    workbench.setDirtyFilePaneState(id, null);
    assert.equal(dirtyFilePanesStore.get()[id], undefined);
  } finally { setDirtyFilePaneState(id, null); }
});
