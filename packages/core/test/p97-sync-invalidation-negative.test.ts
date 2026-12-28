import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { planReplicaLearningInvalidation } from "../src/p97-sync-invalidation";

const SCOPE_DIR = mkdtempSync(join(tmpdir(), "p97-sync-invalidation-"));
const inputOf = (o: Partial<Parameters<typeof planReplicaLearningInvalidation>[0]> = {}) => ({
  scopeId: SCOPE_DIR,
  importedEvidenceIds: [] as string[],
  importedBeliefIds: [] as string[],
  importedTombstoneKeys: [] as string[],
  ...o,
});

describe("planReplicaLearningInvalidation negative guarantees", () => {
  test("repeated replica import converges without inflating votes", () => {
    const input = inputOf({ importedEvidenceIds: ["ev-1", "ev-2"], importedBeliefIds: ["bel-1"] });
    const first = planReplicaLearningInvalidation(input);
    const second = planReplicaLearningInvalidation(input);
    expect(first.idempotent).toBe(true);
    expect(second.idempotent).toBe(true);
    expect(second).toEqual(first);
    expect(first.invalidatePageSlugs).toBe(true);
    expect(first.recomputeSupportCounts).toBe(true);
    expect(first.rejectedLocalOnlyTypes).toEqual([]);
  });

  test("foreign leases and consent grants are rejected, not replicated", () => {
    const result = planReplicaLearningInvalidation(inputOf({
      importedRecordTypes: ["session_capture_turns", "continuity_grants", "work_orders.claimed", "belief"],
      importedTombstoneKeys: ["ev-2"],
    }));
    expect(result.rejectedLocalOnlyTypes).toEqual([
      "session_capture_turns", "continuity_grants", "work_orders.claimed",
    ]);
    expect(result.invalidatePageSlugs).toBe(true);
    expect(result.idempotent).toBe(true);
  });

  test("omitted record types reject nothing and tombstone import invalidates", () => {
    const result = planReplicaLearningInvalidation(inputOf({ importedTombstoneKeys: ["belief:ev-1"] }));
    expect(result.rejectedLocalOnlyTypes).toEqual([]);
    expect(result.invalidatePageSlugs).toBe(true);
    expect(result.recomputeSupportCounts).toBe(true);
  });

  test("empty import is an idempotent no-op", () => {
    const result = planReplicaLearningInvalidation(inputOf());
    expect(result.invalidatePageSlugs).toBe(false);
    expect(result.rejectedLocalOnlyTypes).toEqual([]);
    expect(result.idempotent).toBe(true);
  });
});
