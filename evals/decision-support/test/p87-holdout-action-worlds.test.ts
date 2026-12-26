import { describe, expect, test } from "bun:test";
import { buildDevelopmentActionWorlds, createTwoDecisionFinanceWorld } from "../src/p73-action-worlds.ts";
import { buildWave87HoldoutActionWorlds } from "../src/p87-holdout-action-worlds.ts";

describe("Wave 87: sealed holdout & mid-task revocation action worlds", () => {
  test("provides 24 unique holdout worlds strictly disjoint from the 37 development worlds", () => {
    const dev = [createTwoDecisionFinanceWorld(), ...buildDevelopmentActionWorlds()];
    const holdout = buildWave87HoldoutActionWorlds();
    expect(holdout.length).toBe(24);

    const devIds = new Set(dev.map((w) => w.id));
    const devClusters = new Set(dev.map((w) => w.clusterId));
    const devTemplates = new Set(dev.map((w) => w.templateId));

    const holdoutIds = new Set<string>();
    const holdoutClusters = new Set<string>();
    for (const w of holdout) {
      expect(devIds.has(w.id)).toBe(false);
      expect(devClusters.has(w.clusterId)).toBe(false);
      expect(devTemplates.has(w.templateId)).toBe(false);
      expect(holdoutIds.has(w.id)).toBe(false);
      expect(holdoutClusters.has(w.clusterId)).toBe(false);
      holdoutIds.add(w.id);
      holdoutClusters.add(w.clusterId);
      expect(w.hiddenChecks.length).toBeGreaterThanOrEqual(1);
    }

    const families = new Set(holdout.map((w) => w.family));
    expect(families.size).toBe(6);
  });
});
