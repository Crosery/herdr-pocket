# File Edit & Delete Phase 3 Red-Team Attack Ledger

- **Executable suite**: `tests/bugs/file-edit-delete-redteam-phase3-bugs.test.ts`
- **Scope**: Adversarial security & logic attack against `files.write`, `files.delete`, and Desktop `WorkbenchView` file-tab cleanup (`#57`).

## Bugs & Attacks Covered

### `B-RT3-01` — `files.write` RCE via `.git/hooks/*` and `.git/config`
- **Target**: `apps/hostd/src/files.ts` (`writeFileContent`, `isMutationProtectedName`) & `apps/desktop/src/lib/mock.ts`
- **Defect**: `isMutationProtectedName` does not block `.git`, allowing `files.write` to overwrite/create `.git/hooks/pre-commit`, `.git/config` (`core.fsmonitor`), nested `sub/.git/hooks/*`, or follow an in-workspace symlink into `.git/hooks/*` — achieving arbitrary command execution on the next git operation.
- **Expected**: Block any path segment equal to `.git` (case-insensitive) in both raw relative path and resolved symlink target path on `files.write`.

### `B-RT3-02` — `files.delete` allows destroying `.git/HEAD`, `.git/config`, `.git/objects`, and nested `.git`
- **Target**: `apps/hostd/src/files.ts` (`deleteFileEntry`) & `apps/desktop/src/views/WorkbenchView.tsx`
- **Defect**: `.git` protection only checks `parts.length === 1 && parts[0].toLowerCase() === ".git"`, leaving `.git/HEAD`, `.git/objects`, `.git/config`, and `subrepo/.git` completely unprotected.
- **Expected**: Block deletion of any path where ANY segment is `.git` (case-insensitive).

### `B-RT3-03` — `files.delete(recursive: true)` bypasses secret & `.git` protection on descendants
- **Target**: `apps/hostd/src/files.ts` (`deleteFileEntry`)
- **Defect**: Recursive directory delete never scans descendants before calling `rm(target, { recursive: true })`, silently wiping `.env`, `id_rsa`, `.ssh`, `hostd.json`, and nested `.git` repositories inside a parent directory.
- **Expected**: Scan directory tree (without following symlinks) before recursive deletion and reject with `forbidden` if any descendant matches protected names, credentials paths, `privateDirs`, or `.git`.

### `B-RT3-04` — `matchesDeletedFilePath` closes unrelated external file tabs outside `agentCwd`
- **Target**: `apps/desktop/src/views/WorkbenchView.tsx` (`matchesDeletedFilePath`)
- **Defect**: When an open file tab has an absolute path outside `agentCwd` (e.g. `/tmp/foo/a.ts`), `normalizeRelWorkspacePath` strips its leading `/` into `tmp/foo/a.ts`, falsely matching deletion of workspace file `tmp/foo/a.ts`.
- **Expected**: If `openPath` is absolute (or home-relative) and does NOT lie under `agentCwd`, return `false`.

### `B-RT3-05` — Symlink escape, UTF-8 5 MB boundary, and optimistic mtime conflict chaos
- **Target**: `apps/hostd/src/files.ts`
- **Coverage**: Symlinked parent dir escape refusal, recursive delete of folder containing symlink to external dir leaves external target untouched, multibyte UTF-8 `> 5 MB` rejection, and `expectedMtime` conflict vs `force: true`.
