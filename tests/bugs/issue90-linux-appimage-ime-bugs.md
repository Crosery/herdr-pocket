# Issue #90 — Linux AppImage GTK input-method paths

- **Issue**: [Crosery/herdr-pocket#90](https://github.com/Crosery/herdr-pocket/issues/90)
- **Automated Regression Suite**: `tests/bugs/issue90-linux-appimage-ime-bugs.test.ts`
- **Fix Commit**: `dbc9211a` (`fix(linux): preserve host input methods in AppImage`)

| Bug ID | Affected Files | Root Cause & Attribution | Permanent Fix |
|---|---|---|---|
| `I90-01` | `apps/desktop/src-tauri/src/main.rs` | The AppImage GTK hook can set `GTK_EXE_PREFIX`, `GTK_PATH`, and `GTK_IM_MODULE_FILE` to the bundled `$APPDIR` tree (`linuxdeploy-plugin-gtk.sh`). That cache contains GTK's basic modules but may not contain the host Fcitx5/IBus module, so GTK falls back to `gtk-im-context-simple` even when the host selected an input method. | Before GTK initialization, remove only those variables whose values are equal to or below the current `$APPDIR`. Host paths and similarly named directories remain untouched. |
