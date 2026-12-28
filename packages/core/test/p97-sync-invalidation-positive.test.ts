// Positive control for replica learning invalidation planning.
import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { planReplicaLearningInvalidation } from "../src/p97-sync-invalidation.ts";

const SCOPE_ID = join(tmpdir(), "cortex-p97-22-sync", "scope-a");
const LOCAL_ONLY_TYPES = [
  "session_capture_turns",
  "continuity_grants",
  "work_orders.claimed",
] as const;

function sorted(values: readonly string[]): string[] {
  return [...values].sort();
}

describe("planReplicaLearningInvalidation positive replica import", () => {
  test("imports evidence, beliefs and tombstones trigger local invalidation and support recomputation", () => {
    const plan = planReplicaLearningInvalidation({
      scopeId: SCOPE_ID,
      importedEvidenceIds: ["ev-1", "ev-2"],
      importedBeliefIds: ["bel-1"],
      importedTombstoneKeys: ["belief:bel-9"],
      importedRecordTypes: ["evidence", "belief"],
    });
    expect(plan.idempotent).toBe(true);
    expect(plan.invalidatePageSlugs).toBe(true);
    expect(plan.recomputeSupportCounts).toBe(true);
    expect(plan.rejectedLocalOnlyTypes).toEqual([]);
  });

  test("repeated identical import converges without inflating votes", () => {
    const input = {
      scopeId: SCOPE_ID,
      importedEvidenceIds: ["ev-1", "ev-2", "ev-2"],
      importedBeliefIds: ["bel-1"],
      importedTombstoneKeys: [],
      importedRecordTypes: ["evidence", "belief"],
    };
    const first = planReplicaLearningInvalidation(input);
    const second = planReplicaLearningInvalidation(input);
    const third = planReplicaLearningInvalidation(input);
    for (const plan of [first, second, third]) {
      expect(plan.idempotent).toBe(true);
      expect(plan.invalidatePageSlugs).toBe(true);
      expect(plan.recomputeSupportCounts).toBe(true);
      expect(plan).toEqual(first);
    }
  });

  test("rejects foreign raw staging, consent grants and active leases", () => {
    const input = {
      scopeId: SCOPE_ID,
      importedEvidenceIds: ["ev-1"],
      importedBeliefIds: [],
      importedTombstoneKeys: [],
      importedRecordTypes: ["evidence", ...LOCAL_ONLY_TYPES],
    };
    const plan = planReplicaLearningInvalidation(input);
    expect(plan.idempotent).toBe(true);
    expect(sorted(plan.rejectedLocalOnlyTypes)).toEqual(sorted(LOCAL_ONLY_TYPES));
    expect(plan.rejectedLocalOnlyTypes).not.toContain("evidence");
    expect(plan).toEqual(planReplicaLearningInvalidation(input));
  });
});
