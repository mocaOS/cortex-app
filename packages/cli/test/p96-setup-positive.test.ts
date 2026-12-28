import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyManagedUndo, buildProjectSetupPlan } from "../src/p96-setup-plan.ts";
const HOSTS = ["claude-code", "opencode", "pi", "hermes"] as const;
function withRoot(run: (rootDir: string) => void): void {
  const rootDir = mkdtempSync(join(tmpdir(), "p96-setup-"));
  try { run(rootDir); } finally { rmSync(rootDir, { recursive: true, force: true }); }
}
describe("p96 setup positive", () => {
  test("tools-only default is pure, deterministic, with hooks and seed opt-in", () => {
    withRoot((rootDir) => {
      const input = { rootDir, hosts: ["claude-code"] as const };
      const first = buildProjectSetupPlan(input);
      expect(buildProjectSetupPlan(input)).toEqual(first);
      expect(first.schema).toBe("cortex/p96-setup-plan@1");
      expect([first.hooksEnabled, first.repoSeedEnabled]).toEqual([false, false]);
      expect(first.previewDiffs.length).toBeGreaterThan(0);
      for (const d of first.previewDiffs) {
        expect(["create", "merge", "unchanged"]).toContain(d.action);
        expect(d.path.length).toBeGreaterThan(0);
        expect(d.managedMarker.length).toBeGreaterThan(0);
      }
      expect(readdirSync(rootDir)).toEqual([]);
      const tools = buildProjectSetupPlan({ rootDir, hosts: HOSTS });
      const hooks = buildProjectSetupPlan({ rootDir, hosts: HOSTS, enableLifecycleHooks: true });
      const seed = buildProjectSetupPlan({ rootDir, hosts: HOSTS, enableRepoSeed: true });
      expect([tools.hooksEnabled, tools.repoSeedEnabled]).toEqual([false, false]);
      expect([hooks.hooksEnabled, hooks.repoSeedEnabled]).toEqual([true, false]);
      expect([seed.hooksEnabled, seed.repoSeedEnabled]).toEqual([false, true]);
      expect(seed.previewDiffs.length).toBeGreaterThanOrEqual(tools.previewDiffs.length);
    });
  });
  test("reinstall with unchanged user configuration is idempotent", () => {
    withRoot((rootDir) => {
      const first = buildProjectSetupPlan({ rootDir, hosts: HOSTS });
      const existingFiles: Record<string, string> = {};
      for (const d of first.previewDiffs) existingFiles[d.path] = d.content;
      const second = buildProjectSetupPlan({ rootDir, hosts: HOSTS, existingFiles });
      expect(second.previewDiffs.map((d) => [d.path, d.content]))
        .toEqual(first.previewDiffs.map((d) => [d.path, d.content]));
      expect(second.undoEntries).toEqual(first.undoEntries);
      for (const d of second.previewDiffs) expect(d.action).not.toBe("create");
      expect(buildProjectSetupPlan({ rootDir, hosts: HOSTS, existingFiles })).toEqual(second);
    });
  });
  test("undo removes only managed keys and preserves unrelated user hook edits", () => {
    const content = JSON.stringify(
      { theme: "dark", hooks: { userHook: { command: "echo user" } }, cortexManaged: { v: 1 } }, null, 2,
    );
    const parsed = JSON.parse(applyManagedUndo(content, ["cortexManaged"])) as {
      theme?: string; hooks?: { userHook?: { command?: string } }; cortexManaged?: unknown;
    };
    expect(parsed.theme).toBe("dark");
    expect(parsed.hooks?.userHook?.command).toBe("echo user");
    expect(parsed.cortexManaged).toBeUndefined();
    withRoot((rootDir) => {
      const plan = buildProjectSetupPlan({ rootDir, hosts: HOSTS, enableLifecycleHooks: true });
      expect(plan.hooksEnabled).toBe(true);
      const entry = plan.undoEntries.find((item) => item.removeKeys.length > 0);
      const diff = plan.previewDiffs.find((item) => item.path === entry?.path);
      expect(entry).toBeDefined();
      expect(diff).toBeDefined();
      if (!entry || !diff) return;
      const editable = JSON.parse(diff.content) as Record<string, unknown>;
      editable.unrelatedUserSetting = { keep: true };
      const out = applyManagedUndo(JSON.stringify(editable, null, 2), entry.removeKeys);
      expect((JSON.parse(out) as Record<string, unknown>).unrelatedUserSetting).toEqual({ keep: true });
    });
  });
});
