import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { applyManagedUndo, buildProjectSetupPlan } from "../src/p96-setup-plan.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function tempRoot() { const dir = mkdtempSync(join(tmpdir(), "p96-setup-")); dirs.push(dir); return dir; }
const userConfig = JSON.stringify({
  hooks: { Notification: [{ hooks: [{ type: "command", command: "user-owned-hook" }] }] },
  theme: "solarized",
}, null, 2);

function fixture() {
  const rootDir = tempRoot(), hosts = ["claude-code"] as const;
  const base = buildProjectSetupPlan({ rootDir, hosts, enableLifecycleHooks: true });
  const existingFiles = Object.fromEntries(base.previewDiffs.map((d) => [d.path, userConfig]));
  const planned = buildProjectSetupPlan({ rootDir, hosts, enableLifecycleHooks: true, existingFiles });
  const merged = planned.previewDiffs.find((d) => d.action === "merge" && d.content.includes("user-owned-hook") &&
    d.content.includes("solarized") && planned.undoEntries.some((u) => u.path === d.path && u.removeKeys.length > 0));
  expect(merged).toBeDefined();
  if (!merged) throw new Error("expected a merge preserving user config");
  const undo = planned.undoEntries.find((u) => u.path === merged.path);
  expect(undo).toBeDefined();
  if (!undo) throw new Error("expected an undo entry");
  return { rootDir, hosts, targetPath: merged.path, merged, undo };
}

describe("p96 setup negative — uninstall preserves unrelated hook edits", () => {
  test("uninstall removes only managed entries and keeps user hooks and config", () => {
    const { merged, undo } = fixture();
    expect(merged.content).not.toBe(userConfig);
    const restored = applyManagedUndo(merged.content, undo.removeKeys);
    expect(restored).toContain("user-owned-hook");
    expect(restored).toContain("solarized");
    expect(restored).not.toBe(merged.content);
    expect(JSON.parse(restored)).toEqual(JSON.parse(userConfig));
    expect(applyManagedUndo(restored, undo.removeKeys)).toBe(restored);
  });
  test("reinstall is idempotent and later user edits survive uninstall", () => {
    const { rootDir, hosts, targetPath, merged, undo } = fixture();
    const reinstall = buildProjectSetupPlan({ rootDir, hosts, enableLifecycleHooks: true, existingFiles: { [targetPath]: merged.content } });
    const same = reinstall.previewDiffs.find((d) => d.path === targetPath);
    expect(same?.action).toBe("unchanged"); expect(same?.content).toBe(merged.content);
    const parsed = JSON.parse(merged.content) as Record<string, any>;
    parsed.theme = "edited-after-install";
    const final = JSON.parse(applyManagedUndo(JSON.stringify(parsed, null, 2), undo.removeKeys)) as Record<string, any>;
    expect(final.theme).toBe("edited-after-install");
    expect(final.hooks?.Notification?.[0]?.hooks?.[0]?.command).toBe("user-owned-hook");
  });
  test("tools-only defaults stay off, deterministic, and distinct from opt-in hooks", () => {
    const rootDir = tempRoot(), hosts = ["claude-code", "opencode", "pi", "hermes"] as const;
    const first = buildProjectSetupPlan({ rootDir, hosts });
    expect(first.schema).toBe("cortex/p96-setup-plan@1");
    expect(first.hooksEnabled).toBe(false); expect(first.repoSeedEnabled).toBe(false);
    expect(buildProjectSetupPlan({ rootDir, hosts, enableLifecycleHooks: false, enableRepoSeed: false })).toEqual(first);
    expect(buildProjectSetupPlan({ rootDir, hosts })).toEqual(first);
    const plain = buildProjectSetupPlan({ rootDir, hosts: ["claude-code"] });
    const withHooks = buildProjectSetupPlan({ rootDir, hosts: ["claude-code"], enableLifecycleHooks: true });
    expect(withHooks.hooksEnabled).toBe(true); expect(withHooks.repoSeedEnabled).toBe(false);
    expect(withHooks.previewDiffs).not.toEqual(plain.previewDiffs);
    const seeded = buildProjectSetupPlan({ rootDir, hosts: ["claude-code"], enableRepoSeed: true });
    expect(seeded.repoSeedEnabled).toBe(true); expect(seeded.hooksEnabled).toBe(false);
  });
  test("undo with no managed keys is a byte-for-byte no-op", () => {
    expect(applyManagedUndo(userConfig, [])).toBe(userConfig);
  });
  test("user-owned cortex recall hook survives install merge and managed undo", () => {
    const userHook = {
      hooks: [{ type: "command", command: "cortex recall --json --query 'my incident brief' --scope team" }],
    };
    const user = JSON.stringify({ hooks: { SessionStart: [userHook] }, theme: "solarized" }, null, 2);
    const rootDir = tempRoot();
    const base = buildProjectSetupPlan({ rootDir, hosts: ["claude-code"], enableLifecycleHooks: true });
    const targetPath = base.previewDiffs.find((d) => d.path.endsWith(".claude/settings.json"))?.path;
    expect(targetPath).toBeDefined();
    if (!targetPath) return;
    const planned = buildProjectSetupPlan({
      rootDir,
      hosts: ["claude-code"],
      enableLifecycleHooks: true,
      existingFiles: { [targetPath]: user },
    });
    const merged = planned.previewDiffs.find((d) => d.path === targetPath);
    expect(merged?.action).toBe("merge");
    const mergedParsed = JSON.parse(merged?.content ?? "{}") as {
      hooks?: { SessionStart?: unknown[] };
    };
    expect(mergedParsed.hooks?.SessionStart).toContainEqual(userHook);
    const undo = planned.undoEntries.find((u) => u.path === targetPath);
    expect(undo).toBeDefined();
    if (!undo || !merged) return;
    const restored = applyManagedUndo(merged.content, undo.removeKeys);
    expect(JSON.parse(restored)).toEqual(JSON.parse(user));
    expect((JSON.parse(restored) as { hooks?: { SessionStart?: unknown[] } }).hooks?.SessionStart)
      .toContainEqual(userHook);
  });
});
