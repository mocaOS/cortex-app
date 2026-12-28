/** Wave 95 §95 negative controls. Proposed API: AttentionBudgetTracker(snapshot?), requestNotice(input)->{shown}, dismissNotice(key), snapshot(). */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AttentionBudgetTracker } from "../src/index.ts";

const dir = mkdtempSync(join(tmpdir(), "p95-attention-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const key = (revision: number, claimKey = "claim-a") => ({ scopeId: "scope-1", taskKey: "task-1", claimKey, revision });
const notice = (kind: "discretionary" | "mandatory", revision: number, claimKey = "claim-a") => ({ ...key(revision, claimKey), kind });

describe("p95 attention budget negative controls", () => {
  test("duplicate poll is ignored and one discretionary notice fits per task revision", () => {
    const t = new AttentionBudgetTracker();
    expect(t.requestNotice(notice("discretionary", 1)).shown).toBe(true);
    expect(t.requestNotice(notice("discretionary", 1)).shown).toBe(false);
    expect(t.requestNotice(notice("discretionary", 1, "claim-b")).shown).toBe(false);
    expect(t.requestNotice(notice("discretionary", 2)).shown).toBe(true);
    expect(t.requestNotice(notice("discretionary", 2)).shown).toBe(false);
  });

  test("dismissal mutes that scoped notice and a new revision resets", () => {
    const t = new AttentionBudgetTracker();
    t.dismissNotice(key(1));
    expect(t.requestNotice(notice("discretionary", 1)).shown).toBe(false);
    expect(t.requestNotice({ ...notice("discretionary", 1), scopeId: "scope-2" }).shown).toBe(true);
    expect(t.requestNotice(notice("discretionary", 2)).shown).toBe(true);
  });

  test("mandatory safety blocks are never muted by budget or dismissal", () => {
    const t = new AttentionBudgetTracker();
    t.dismissNotice(key(1));
    expect(t.requestNotice(notice("discretionary", 1)).shown).toBe(false);
    expect(t.requestNotice(notice("mandatory", 1)).shown).toBe(true);
    expect(t.requestNotice(notice("mandatory", 1, "claim-b")).shown).toBe(true);

    const fresh = new AttentionBudgetTracker();
    expect(fresh.requestNotice(notice("mandatory", 1)).shown).toBe(true);
    expect(fresh.requestNotice(notice("discretionary", 1)).shown).toBe(true);
    fresh.dismissNotice(key(1));
    expect(fresh.requestNotice(notice("mandatory", 1)).shown).toBe(true);
  });

  test("snapshot round-trip preserves suppression across restart", () => {
    const t = new AttentionBudgetTracker();
    expect(t.requestNotice(notice("discretionary", 4)).shown).toBe(true);
    t.dismissNotice(key(4));
    const path = join(dir, "attention.json");
    writeFileSync(path, JSON.stringify(t.snapshot()));

    const restored = new AttentionBudgetTracker(JSON.parse(readFileSync(path, "utf8")));
    expect(restored.requestNotice(notice("discretionary", 4, "claim-b")).shown).toBe(false);
    expect(restored.requestNotice(notice("mandatory", 4)).shown).toBe(true);
    expect(restored.requestNotice(notice("discretionary", 5)).shown).toBe(true);
  });
});
