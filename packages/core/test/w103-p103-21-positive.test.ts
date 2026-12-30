import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CortexEngine,
  generateKeypair,
  type PrincipalKeypair,
  type SyncBundle,
} from "../src/index.ts";

const NOW = 1_790_000_000_000;
const SCOPE_ID = "scope:w103-p103-21-cascade-positive";
const REASON = "w103-p103-21 cascade withdrawal";
const QUESTION_SLUG = "harbor-dispatch";

const TARGET_A_CONTENT =
  "Withdrawn harbor bulletin: the amber harbor ferry departs at six fifteen from pier nine.";
const TARGET_B_CONTENT =
  "Withdrawn warehouse memo: the copper crane inspection is postponed until Friday noon.";
const INDEPENDENT_C_CONTENT =
  "Independent harbor schedule: the winter ferry runs nightly service from pier nine.";
const INDEPENDENT_D_CONTENT =
  "Independent warehouse policy: the copper crane remains certified for Friday cargo loading.";

const RECALL_QUERIES = [
  "amber harbor ferry six fifteen pier nine",
  "copper crane inspection Friday noon",
  "winter harbor ferry nightly service",
  "warehouse crane certified cargo loading",
] as const;

const ACTIVE_EVIDENCE_AFTER_WITHDRAWAL = 2;

interface FixtureIds {
  targetA: string;
  targetB: string;
  independentC: string;
  independentD: string;
  withdrawnA: string;
  chainFromA: string;
  independentHarbor: string;
  survivingC: string;
  withdrawnB: string;
  independentWarehouse: string;
  survivingD: string;
}

interface PopulatedStore {
  engine: CortexEngine;
  ids: FixtureIds;
}

const dirs: string[] = [];
const engines: CortexEngine[] = [];

afterEach(() => {
  for (const engine of engines.splice(0)) {
    try {
      engine.close();
    } catch {
      // already closed by the reopen phase
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function track(engine: CortexEngine): CortexEngine {
  engines.push(engine);
  return engine;
}

function closeTracked(engine: CortexEngine): void {
  const index = engines.indexOf(engine);
  if (index >= 0) engines.splice(index, 1);
  engine.close();
}

function freshDbPath(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `cortex-w103-p103-21-${label}-`));
  dirs.push(dir);
  return join(dir, "cortex.db");
}

async function populate(dbPath: string, human: PrincipalKeypair): Promise<PopulatedStore> {
  const engine = track(new CortexEngine({ dbPath, now: () => NOW }));
  engine.registerPrincipal(human);
  engine.createScope({ id: SCOPE_ID, name: "w103 p103-21 cascade positive", kind: "private" }, human);

  const targetA = await engine.recordEvidence(
    {
      scopeId: SCOPE_ID,
      content: TARGET_A_CONTENT,
      sourceUri: "cortex://w103/p103-21/target-a",
    },
    human,
  );
  const targetB = await engine.recordEvidence(
    {
      scopeId: SCOPE_ID,
      content: TARGET_B_CONTENT,
      sourceUri: "cortex://w103/p103-21/target-b",
    },
    human,
  );
  const independentC = await engine.recordEvidence(
    {
      scopeId: SCOPE_ID,
      content: INDEPENDENT_C_CONTENT,
      sourceUri: "cortex://w103/p103-21/independent-c",
    },
    human,
  );
  const independentD = await engine.recordEvidence(
    {
      scopeId: SCOPE_ID,
      content: INDEPENDENT_D_CONTENT,
      sourceUri: "cortex://w103/p103-21/independent-d",
    },
    human,
  );

  const withdrawnA = await engine.assertBelief(
    {
      scopeId: SCOPE_ID,
      kind: "fact",
      claimKey: "harbor.ferry.bulletin",
      content: "Harbor ferry bulletin announced a six fifteen departure from pier nine.",
      derivedFrom: [targetA.id],
    },
    human,
  );
  const chainFromA = await engine.assertBelief(
    {
      scopeId: SCOPE_ID,
      kind: "fact",
      claimKey: "harbor.ferry.notice",
      content: "Harbor ferry notice repeats the six fifteen departure from pier nine.",
      derivedFrom: [withdrawnA.id],
    },
    human,
  );
  const independentHarbor = await engine.assertBelief(
    {
      scopeId: SCOPE_ID,
      kind: "fact",
      claimKey: "harbor.ferry.schedule",
      content: "The amber harbor ferry runs a winter schedule from pier nine.",
      derivedFrom: [targetA.id, independentC.id],
    },
    human,
  );
  const survivingC = await engine.assertBelief(
    {
      scopeId: SCOPE_ID,
      kind: "fact",
      claimKey: "harbor.ferry.independent",
      content: "Nightly harbor ferry service continues through winter from pier nine.",
      derivedFrom: [independentC.id],
    },
    human,
  );
  const withdrawnB = await engine.assertBelief(
    {
      scopeId: SCOPE_ID,
      kind: "fact",
      claimKey: "warehouse.crane",
      content: "The copper crane inspection is postponed until Friday noon.",
      derivedFrom: [targetB.id],
    },
    human,
  );
  const independentWarehouse = await engine.assertBelief(
    {
      scopeId: SCOPE_ID,
      kind: "fact",
      claimKey: "warehouse.crane.schedule",
      content: "The copper crane inspection is postponed until Friday noon while certified for cargo loading.",
      derivedFrom: [targetB.id, independentD.id],
    },
    human,
  );
  const survivingD = await engine.assertBelief(
    {
      scopeId: SCOPE_ID,
      kind: "fact",
      claimKey: "warehouse.crane.independent",
      content: "The copper crane remains certified for Friday cargo loading.",
      derivedFrom: [independentD.id],
    },
    human,
  );

  engine.defineQuestion(
    {
      scopeId: SCOPE_ID,
      slug: QUESTION_SLUG,
      title: "Harbor dispatch",
      question: "What are the harbor ferry and warehouse crane schedules?",
      sections: [
        { sectionKey: "ferry-bulletin", heading: "Ferry bulletin", claimKeys: ["harbor.ferry.bulletin"] },
        { sectionKey: "ferry-schedule", heading: "Ferry schedule", claimKeys: ["harbor.ferry.schedule"] },
        { sectionKey: "crane-memo", heading: "Crane memo", claimKeys: ["warehouse.crane"] },
        { sectionKey: "crane-schedule", heading: "Crane schedule", claimKeys: ["warehouse.crane.schedule"] },
      ],
    },
    human,
  );
  const preview = engine.previewQuestion(SCOPE_ID, QUESTION_SLUG);
  await engine.refreshQuestion(SCOPE_ID, QUESTION_SLUG, preview.revision, human);
  engine.refreshLivingPage(SCOPE_ID, QUESTION_SLUG);

  return {
    engine,
    ids: {
      targetA: targetA.id,
      targetB: targetB.id,
      independentC: independentC.id,
      independentD: independentD.id,
      withdrawnA: withdrawnA.id,
      chainFromA: chainFromA.id,
      independentHarbor: independentHarbor.id,
      survivingC: survivingC.id,
      withdrawnB: withdrawnB.id,
      independentWarehouse: independentWarehouse.id,
      survivingD: survivingD.id,
    },
  };
}

function stableBeliefSnapshot(engine: CortexEngine): {
  active: ReturnType<CortexEngine["listBeliefs"]>;
  withheld: ReturnType<CortexEngine["listBeliefs"]>;
} {
  const all = engine.listBeliefs(SCOPE_ID, true);
  const active = all.filter(
    (belief) =>
      belief.standing !== "retracted" &&
      belief.standing !== "superseded" &&
      belief.expiredAt === undefined,
  );
  const withheld = all.filter(
    (belief) =>
      belief.standing === "retracted" ||
      belief.standing === "superseded" ||
      belief.expiredAt !== undefined,
  );
  const byId = (left: { id: string }, right: { id: string }) => left.id.localeCompare(right.id);
  return {
    active: [...active].sort(byId),
    withheld: [...withheld].sort(byId),
  };
}

function withheldIndexAbsence(
  engine: CortexEngine,
  ownerIds: readonly string[],
): Array<{ id: string; beliefFts: number; vectors: number }> {
  return [...new Set(ownerIds)].sort().map((id) => {
    const fts = engine.db
      .prepare("SELECT COUNT(*) AS n FROM belief_fts WHERE id = ?")
      .get<{ n: number | bigint }>(id);
    const vectors = engine.db
      .prepare("SELECT COUNT(*) AS n FROM vectors WHERE owner_id = ?")
      .get<{ n: number | bigint }>(id);
    return {
      id,
      beliefFts: Number(fts?.n ?? 0),
      vectors: Number(vectors?.n ?? 0),
    };
  });
}

function stripTiming(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripTiming);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
      if (key === "elapsedMs" || key === "phases" || key === "rerankMs") continue;
      out[key] = stripTiming(inner);
    }
    return out;
  }
  return value;
}

async function recallSnapshot(engine: CortexEngine): Promise<unknown> {
  engine.clearRecallCaches();
  const entries: Array<{ query: string; response: unknown }> = [];
  for (const query of RECALL_QUERIES) {
    const response = await engine.recall({
      scopeId: SCOPE_ID,
      query,
      k: 8,
      minRelevance: 0,
    });
    entries.push({ query, response: stripTiming(response) });
  }
  return entries;
}

async function captureSnapshot(engine: CortexEngine, ids: FixtureIds): Promise<{
  activeBeliefs: ReturnType<CortexEngine["listBeliefs"]>;
  withheldBeliefs: ReturnType<CortexEngine["listBeliefs"]>;
  withheldIndex: Array<{ id: string; beliefFts: number; vectors: number }>;
  tombstones: ReturnType<CortexEngine["writeGateway"]["listTombstones"]>;
  recall: unknown;
}> {
  const beliefs = stableBeliefSnapshot(engine);
  return {
    activeBeliefs: beliefs.active,
    withheldBeliefs: beliefs.withheld,
    withheldIndex: withheldIndexAbsence(engine, [
      ids.targetA,
      ids.targetB,
      ids.withdrawnA,
      ids.withdrawnB,
      ids.chainFromA,
    ]),
    tombstones: engine.writeGateway.listTombstones(SCOPE_ID),
    recall: await recallSnapshot(engine),
  };
}

describe("w103 p103-21 withdrawal cascade positive control", () => {
  test("single forget, batch forget and synced tombstone import converge exactly after reopen and rebuild", async () => {
    const human = generateKeypair("human:w103-p103-21", "human");
    const dbPaths = [freshDbPath("single"), freshDbPath("batch"), freshDbPath("replica")];
    const fixtures: PopulatedStore[] = [];
    for (const dbPath of dbPaths) fixtures.push(await populate(dbPath, human));
    const fixture0 = fixtures[0]!;
    const fixture1 = fixtures[1]!;
    const fixture2 = fixtures[2]!;
    const ids = fixture0.ids;
    expect(fixture1.ids).toEqual(ids);
    expect(fixture2.ids).toEqual(ids);

    const baseline = fixtures.map(({ engine }) => ({
      beliefs: stableBeliefSnapshot(engine).active,
      tombstones: engine.writeGateway.listTombstones(SCOPE_ID),
    }));
    expect(baseline[1]).toEqual(baseline[0]);
    expect(baseline[2]).toEqual(baseline[0]);
    expect(baseline[0]?.tombstones).toEqual([]);

    // (1) Local single forget: two sequential single-target forgets.
    const forgetA = fixture0.engine.forget({ evidenceId: ids.targetA, reason: REASON }, human);
    const forgetB = fixture0.engine.forget({ evidenceId: ids.targetB, reason: REASON }, human);
    expect([forgetA.retractedEvidenceIds, forgetB.retractedEvidenceIds]).toEqual([
      [ids.targetA],
      [ids.targetB],
    ]);
    expect(
      [...forgetA.survivingIndependentIds, ...forgetB.survivingIndependentIds].sort(),
    ).toEqual([ids.independentHarbor, ids.independentWarehouse].sort());

    // (2) Batch forget: one transaction over the same two evidence ids.
    const batch = fixture1.engine.forgetEvidenceBatch(
      { scopeId: SCOPE_ID, evidenceIds: [ids.targetA, ids.targetB], reason: REASON },
      human,
    );
    expect([...batch.retractedEvidenceIds].sort()).toEqual([ids.targetA, ids.targetB].sort());
    expect(batch.failedEvidenceIds).toEqual([]);
    expect([...batch.survivingIndependentIds].sort()).toEqual(
      [ids.independentHarbor, ids.independentWarehouse].sort(),
    );

    // (3) Synced replica tombstone import: export store 1's tombstones and
    // deliver them as a replica bundle to store 3.
    const exported = fixture0.engine.exportSyncBundle(SCOPE_ID, 0, human);
    expect(exported.tombstones.map((tombstone) => tombstone.targetId).sort()).toEqual(
      [ids.targetA, ids.targetB].sort(),
    );
    const tombstoneBundle: SyncBundle = {
      scopeId: SCOPE_ID,
      sinceSeq: 0,
      exportedAt: NOW,
      evidence: [],
      beliefs: [],
      derivations: [],
      entities: [],
      entityLinks: [],
      relations: [],
      tombstones: exported.tombstones,
    };
    const imported = await fixture2.engine.importSyncBundle(tombstoneBundle);
    expect(imported.tombstonesImported).toBe(2);
    expect([...imported.evidenceRetractedByTombstone].sort()).toEqual(
      [ids.targetA, ids.targetB].sort(),
    );

    for (const fixture of fixtures) closeTracked(fixture.engine);
    const reopened = dbPaths.map((dbPath) =>
      track(new CortexEngine({ dbPath, now: () => NOW })),
    );

    const preRebuild = [];
    for (let index = 0; index < reopened.length; index += 1) {
      preRebuild.push(await captureSnapshot(reopened[index]!, ids));
    }
    expect(preRebuild[1]).toEqual(preRebuild[0]);
    expect(preRebuild[2]).toEqual(preRebuild[0]);

    const first = preRebuild[0]!;
    for (const engine of reopened) {
      expect(engine.getEvidence(ids.targetA)?.status).toBe("retracted");
      expect(engine.getEvidence(ids.targetB)?.status).toBe("retracted");
      expect(engine.getEvidence(ids.independentC)?.status).toBe("active");
      expect(engine.getEvidence(ids.independentD)?.status).toBe("active");
      expect(engine.readQuestion(SCOPE_ID, QUESTION_SLUG).slug).toBe(QUESTION_SLUG);
    }

    const activeIds = new Set(first.activeBeliefs.map((belief) => belief.id));
    const withheldIds = new Set(first.withheldBeliefs.map((belief) => belief.id));
    for (const survivingId of [
      ids.independentHarbor,
      ids.independentWarehouse,
      ids.survivingC,
      ids.survivingD,
    ]) {
      expect(activeIds.has(survivingId)).toBe(true);
    }
    for (const withdrawnId of [ids.withdrawnA, ids.chainFromA, ids.withdrawnB]) {
      expect(activeIds.has(withdrawnId)).toBe(false);
      expect(withheldIds.has(withdrawnId)).toBe(true);
    }
    for (const belief of first.withheldBeliefs) {
      expect(belief.standing).toBe("retracted");
      expect(belief.expiredAt).toBe(NOW);
    }
    for (const record of first.withheldIndex) {
      expect(record.beliefFts).toBe(0);
      expect(record.vectors).toBe(0);
    }

    expect(first.tombstones).toHaveLength(2);
    expect(first.tombstones.map((tombstone) => tombstone.targetId).sort()).toEqual(
      [ids.targetA, ids.targetB].sort(),
    );
    expect(first.tombstones.every((tombstone) => tombstone.reason === REASON)).toBe(true);
    expect(first.tombstones.every((tombstone) => tombstone.signedBy === human.principalId)).toBe(
      true,
    );

    const recalledIds = new Set<string>();
    for (const entry of first.recall as Array<{
      response: { items: Array<{ id: string }> };
    }>) {
      for (const item of entry.response.items) recalledIds.add(item.id);
    }
    for (const withdrawnEvidenceId of [ids.targetA, ids.targetB]) {
      expect(recalledIds.has(withdrawnEvidenceId)).toBe(false);
    }
    for (const withdrawnBeliefId of [ids.withdrawnA, ids.chainFromA, ids.withdrawnB]) {
      expect(recalledIds.has(withdrawnBeliefId)).toBe(false);
    }
    expect(
      recalledIds.has(ids.independentHarbor) || recalledIds.has(ids.survivingC),
    ).toBe(true);
    expect(
      recalledIds.has(ids.independentWarehouse) || recalledIds.has(ids.survivingD),
    ).toBe(true);

    const rebuildOutputs = [];
    const postRebuild = [];
    for (let index = 0; index < reopened.length; index += 1) {
      const engine = reopened[index]!;
      const rebuilt = await engine.rebuildFromEvidence(SCOPE_ID, human);
      rebuildOutputs.push({
        evidenceIndexed: rebuilt.evidenceIndexed,
        beliefsIndexed: rebuilt.beliefsIndexed,
        tombstoneBlocked: rebuilt.tombstoneBlocked,
        vectorsIndexed: rebuilt.vectorsIndexed,
      });
      postRebuild.push(await captureSnapshot(engine, ids));
    }
    expect(rebuildOutputs[1]).toEqual(rebuildOutputs[0]);
    expect(rebuildOutputs[2]).toEqual(rebuildOutputs[0]);
    expect(rebuildOutputs[0]?.tombstoneBlocked).toBe(0);
    expect(rebuildOutputs[0]?.evidenceIndexed).toBe(ACTIVE_EVIDENCE_AFTER_WITHDRAWAL);
    expect(rebuildOutputs[0]?.beliefsIndexed).toBe(first.activeBeliefs.length);

    expect(postRebuild[1]).toEqual(postRebuild[0]);
    expect(postRebuild[2]).toEqual(postRebuild[0]);
    expect(postRebuild[0]?.activeBeliefs).toEqual(first.activeBeliefs);
    expect(postRebuild[0]?.withheldBeliefs).toEqual(first.withheldBeliefs);
    expect(postRebuild[0]?.withheldIndex).toEqual(first.withheldIndex);
    expect(postRebuild[0]?.tombstones).toEqual(first.tombstones);
    expect(postRebuild[0]?.recall).toEqual(first.recall);
  });
});
