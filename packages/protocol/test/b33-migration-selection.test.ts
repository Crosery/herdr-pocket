import { test } from "node:test";
import { strict as assert } from "node:assert";
import {
  WORKSPACE_MIGRATION_SCHEMA_VERSION, isFullWorkspaceSelection, isWorkspaceMigrationSelection,
  selectWorkspaceMigrationData, type WorkspaceMigrationBundle, type WorkspaceMigrationSelection,
} from "../src/serverMigration.ts";

test("every transfer scope is explicit and reapplying it can never restore excluded providers or credentials", () => {
  const full = {
    providers: true, preferences: true, tasks: true, memories: true, memos: true, collabBots: true,
  } satisfies Omit<WorkspaceMigrationSelection, "includeSecrets">;
  const keys = Object.keys(full) as (keyof typeof full)[];
  const provider = "local-provider", keyMarker = "excluded-unless-selected";
  const bundle: WorkspaceMigrationBundle = {
    schemaVersion: WORKSPACE_MIGRATION_SCHEMA_VERSION, exportedAt: 0, includesSecrets: true,
    memories: [], memos: [], tasks: [],
    assistantPreferences: { name: "原助理" },
    providers: [{ id: provider, protocol: "openai", baseUrl: "https://pocket.example.com", hasKey: true, apiKey: keyMarker }],
    collabBots: [{
      projectId: "project", name: "助手", repoPath: "/workspace/demo", color: "pink", soulSummary: "",
      memorySummary: "", advisorEnabled: false, providerId: provider, model: "local-model", createdAt: 0, updatedAt: 0,
    }],
  };
  const original = structuredClone(bundle);
  for (let mask = 0; mask < 2 ** keys.length; mask++) {
    for (const includeSecrets of [false, true]) {
      const scope: WorkspaceMigrationSelection = { ...full, includeSecrets };
      keys.forEach((k, bit) => { scope[k] = Boolean(mask & (1 << bit)); });
      const allowed = mask !== 0 && (!includeSecrets || scope.providers);
      assert.equal(isWorkspaceMigrationSelection(scope), allowed);
      if (!allowed) continue;
      assert.equal(isFullWorkspaceSelection(scope), keys.every(k => scope[k]));
      const selected = selectWorkspaceMigrationData(bundle, scope);
      assert.equal(JSON.stringify(selected).includes(keyMarker), includeSecrets);
      assert.equal(JSON.stringify(selected).includes(provider), scope.providers);
      assert.equal(Boolean(selected.assistantPreferences.name), scope.preferences);
      assert.equal(Boolean(selected.collabBots.length), scope.collabBots);
      assert.deepEqual(selectWorkspaceMigrationData(selected, scope), selected);
      const reselected = selectWorkspaceMigrationData(selected, { ...full, includeSecrets: true });
      assert.equal(JSON.stringify(reselected).includes(keyMarker), includeSecrets);
      assert.deepEqual(bundle, original);
    }
  }
  assert.equal(isWorkspaceMigrationSelection({ ...full, includeSecrets: "true" }), false);
  assert.equal(isWorkspaceMigrationSelection({ ...full, includeSecrets: false, other: true }), false);
});
