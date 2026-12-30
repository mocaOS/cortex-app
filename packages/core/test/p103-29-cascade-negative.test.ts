import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CortexEngine,
  generateKeypair,
  type PrincipalKeypair,
} from "../src/index.ts";
import { verifyDerivedErasureClosure } from "../src/p97-derived-erasure.ts";

const NOW = 1_790_000_000_000;
const FORBIDDEN = "FORBIDDENW103";
const SURVIVOR = "SURVIVORW103";
const E1_TEXT = `${FORBIDDEN} theater schedule: doors open at 18:00 for the blue stage.`;
const E2_TEXT = `${SURVIVOR} ordinary parcels route through Blue depot nightly.`;
const B_DEP_TEXT = `${FORBIDDEN} dependent memo: theater doors open at 18:00 for the blue stage.`;
const B_IND_TEXT = `${SURVIVOR} dispatch route: ordinary parcels use Blue depot nightly.`;
const QUESTION_SLUG = "dispatch";
const LIVING_SLUG = "dispatch-page";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) {
    try {
      fn();
    } catch {
      /* best-effort cleanup */
    }
  }
});

function makeDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function openEngine(dbDir: string): CortexEngine {
  const engine = new CortexEngine({ dbPath: join(dbDir, "cortex.db"), now: () => NOW });
  cleanup.push(() => {
    try {
      engine.close();
    } catch {
      /* already closed */
    }
  });
  return engine;
}

function registerHuman(engine: CortexEngine, label: string): PrincipalKeypair {
  const human = generateKeypair(`human:p103-29-${label}`, "human");
  engine.registerPrincipal(human);
  return human;
}

interface SeededCore {
  e1: { id: string };
  e2: { id: string };
  bDep: { id: string };
  bInd: { id: string };
}

interface SeededAll extends SeededCore {
  managedDepId: string;
  managedIndId: string;
}

async function seedCore(
  engine: CortexEngine,
  human: PrincipalKeypair,
  scopeId: string,
): Promise<SeededCore> {
  const e1 = await engine.recordEvidence(
    { scopeId, content: E1_TEXT, sourceUri: "https://w103.test/e1" },
    human,
  );
  const e2 = await engine.recordEvidence(
    { scopeId, content: E2_TEXT, sourceUri: "https://w103.test/e2" },
    human,
  );
  const bDep = await engine.assertBelief(
    {
      scopeId,
      kind: "fact",
      claimKey: "w103.dependent",
      content: B_DEP_TEXT,
      derivedFrom: [e1.id],
      quotes: [E1_TEXT],
    },
    human,
  );
  const bInd = await engine.assertBelief(
    {
      scopeId,
      kind: "fact",
      claimKey: "w103.independent",
      content: B_IND_TEXT,
      derivedFrom: [e1.id, e2.id],
      quotes: [E2_TEXT],
    },
    human,
  );
  return { e1, e2, bDep, bInd };
}

async function maintainQuestionAndPage(
  engine: CortexEngine,
  human: PrincipalKeypair,
  scopeId: string,
  core: SeededCore,
): Promise<SeededAll> {
  engine.defineQuestion(
    {
      scopeId,
      slug: QUESTION_SLUG,
      title: "Dispatch",
      question: "What is the dispatch schedule and route?",
      sections: [
        { sectionKey: "dependent", heading: "Dependent", claimKeys: ["w103.dependent"] },
        { sectionKey: "independent", heading: "Independent", claimKeys: ["w103.independent"] },
      ],
    },
    human,
  );
  const preview = engine.previewQuestion(scopeId, QUESTION_SLUG);
  await engine.refreshQuestion(scopeId, QUESTION_SLUG, preview.revision, human);
  engine.refreshLivingPage(scopeId, LIVING_SLUG);
  const managedDep = engine
    .listBeliefs(scopeId, true)
    .find((belief) => belief.claimKey === `page:${QUESTION_SLUG}#dependent`);
  const managedInd = engine
    .listBeliefs(scopeId, true)
    .find((belief) => belief.claimKey === `page:${QUESTION_SLUG}#independent`);
  if (!managedDep || !managedInd) throw new Error("managed question sections were not published");
  return { ...core, managedDepId: managedDep.id, managedIndId: managedInd.id };
}

type Mode = "local" | "batch" | "sync";

interface WithdrawalCase {
  mode: Mode;
  engine: CortexEngine;
  human: PrincipalKeypair;
  scopeId: string;
  ids: SeededAll;
}

async function runWithdrawalCase(mode: Mode): Promise<WithdrawalCase> {
  if (mode === "sync") {
    const sourceDir = makeDir("cortex-p103-29-sync-source-");
    const replicaDir = makeDir("cortex-p103-29-sync-replica-");
    const source = openEngine(sourceDir);
    const replica = openEngine(replicaDir);
    const human = registerHuman(source, "sync");
    replica.registerPrincipal(human);
    const scopeId = "scope:p103-29-sync";
    source.createScope({ id: scopeId, name: "p103-29 sync", kind: "private" }, human);
    replica.createScope({ id: scopeId, name: "p103-29 sync", kind: "private" }, human);
    const core = await seedCore(source, human, scopeId);
    const initial = source.exportSyncBundle(scopeId, 0, human);
    const initialImport = await replica.importSyncBundle(initial, human);
    expect(initialImport.evidenceImported).toBe(2);
    expect(initialImport.beliefsImported).toBe(2);
    const ids = await maintainQuestionAndPage(replica, human, scopeId, core);

    const sourceForget = source.forget(
      { evidenceId: ids.e1.id, reason: "p103-29 erasure", cryptoShred: true },
      human,
    );
    expect(sourceForget.retractedEvidenceIds).toContain(ids.e1.id);
    expect(sourceForget.retractedBeliefIds).toContain(ids.bDep.id);
    expect(sourceForget.survivingIndependentIds).toContain(ids.bInd.id);

    const tombstoneBundle = source.exportSyncBundle(scopeId, 0, human);
    expect(tombstoneBundle.tombstones.length).toBeGreaterThan(0);
    const withdrawal = await replica.importSyncBundle(tombstoneBundle, human);
    expect(withdrawal.evidenceRetractedByTombstone).toContain(ids.e1.id);

    source.close();
    replica.close();
    const reopened = openEngine(replicaDir);
    return { mode, engine: reopened, human, scopeId, ids };
  }

  const dir = makeDir(`cortex-p103-29-${mode}-`);
  const engine = openEngine(dir);
  const human = registerHuman(engine, mode);
  const scopeId = engine.createScope({ name: `p103-29 ${mode}`, kind: "private" }, human).id;
  const core = await seedCore(engine, human, scopeId);
  const ids = await maintainQuestionAndPage(engine, human, scopeId, core);

  if (mode === "local") {
    const withdrawal = engine.forget(
      { evidenceId: ids.e1.id, reason: "p103-29 erasure", cryptoShred: true },
      human,
    );
    expect(withdrawal.retractedEvidenceIds).toContain(ids.e1.id);
    expect(withdrawal.retractedBeliefIds).toContain(ids.bDep.id);
    expect(withdrawal.survivingIndependentIds).toContain(ids.bInd.id);
  } else {
    const withdrawal = engine.forgetEvidenceBatch(
      {
        scopeId,
        evidenceIds: [ids.e1.id],
        reason: "p103-29 erasure",
        cryptoShred: true,
      },
      human,
    );
    expect(withdrawal.failedEvidenceIds).toEqual([]);
    expect(withdrawal.retractedEvidenceIds).toContain(ids.e1.id);
    expect(withdrawal.retractedBeliefIds).toContain(ids.bDep.id);
    expect(withdrawal.survivingIndependentIds).toContain(ids.bInd.id);
  }

  engine.close();
  const reopened = openEngine(dir);
  return { mode, engine: reopened, human, scopeId, ids };
}

function tableRows(engine: CortexEngine, table: string, scopeId: string): Array<Record<string, unknown>> {
  const present = engine.writeGateway.get<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name = ?",
    [table],
  );
  if (!present) return [];
  try {
    return engine.writeGateway.all<Record<string, unknown>>(
      `SELECT * FROM ${table} WHERE scope_id = ?`,
      [scopeId],
    );
  } catch {
    return [];
  }
}

function expectNoForbiddenRows(
  engine: CortexEngine,
  scopeId: string,
  table: string,
  forbiddenLower: string,
): void {
  for (const row of tableRows(engine, table, scopeId)) {
    expect(JSON.stringify(row).toLowerCase()).not.toContain(forbiddenLower);
  }
}

async function assertWithdrawalClosure(item: WithdrawalCase): Promise<void> {
  const { engine, human, scopeId, ids } = item;
  const retractedIds = new Set([ids.e1.id, ids.bDep.id, ids.managedDepId]);

  expect(engine.getEvidence(ids.e1.id)?.status).toBe("retracted");
  expect(engine.getEvidence(ids.e2.id)?.status).toBe("active");
  expect(engine.getBelief(ids.bDep.id)?.standing).toBe("retracted");
  expect(engine.getBelief(ids.managedDepId)?.standing).toBe("retracted");

  const independent = engine.getBelief(ids.bInd.id);
  expect(independent).toBeDefined();
  expect(independent?.standing === "retracted" || independent?.standing === "superseded").toBe(false);
  expect(independent?.expiredAt == null).toBe(true);
  const independentSectionBelief = engine.getBelief(ids.managedIndId);
  expect(independentSectionBelief?.standing === "retracted" || independentSectionBelief?.standing === "superseded").toBe(false);

  for (const table of ["evidence_fts", "belief_fts"]) {
    expectNoForbiddenRows(engine, scopeId, table, "forbiddenw103");
    const matches = engine.writeGateway.all<{ rowid: number | bigint }>(
      `SELECT rowid FROM ${table} WHERE ${table} MATCH 'forbiddenw103'`,
    );
    expect(matches).toEqual([]);
  }
  for (const table of ["p65_living_pages", "learning_questions", "learning_sections"]) {
    expectNoForbiddenRows(engine, scopeId, table, "forbiddenw103");
  }

  const vectorOwners = engine.writeGateway
    .all<{ owner_id: string }>("SELECT owner_id FROM vectors WHERE scope_id = ?", [scopeId])
    .map((row) => row.owner_id);
  for (const id of retractedIds) expect(vectorOwners).not.toContain(id);

  const forbiddenRecall = await engine.recall({
    scopeId,
    query: "forbiddenw103 theater schedule doors open blue stage",
    k: 20,
  });
  expect(JSON.stringify(forbiddenRecall.items).toLowerCase()).not.toContain("forbiddenw103");
  expect(forbiddenRecall.items.some((entry) => retractedIds.has(entry.id))).toBe(false);

  const survivorRecall = await engine.recall({
    scopeId,
    query: "survivorw103 ordinary parcels route blue depot nightly",
    k: 20,
  });
  expect(survivorRecall.items.some((entry) => entry.id === ids.bInd.id || entry.id === ids.e2.id)).toBe(true);
  expect(JSON.stringify(survivorRecall.items)).toContain(SURVIVOR);

  const view = engine.readQuestion(scopeId, QUESTION_SLUG);
  const dependentSection = view.sections.find((section) => section.sectionKey === "dependent");
  expect(dependentSection?.status).not.toBe("active");
  expect(dependentSection?.text ?? "").not.toContain(FORBIDDEN);
  expect(JSON.stringify(view).toLowerCase()).not.toContain("forbiddenw103");
  const independentSection = view.sections.find((section) => section.sectionKey === "independent");
  expect(independentSection?.text ?? "").not.toContain(FORBIDDEN);

  try {
    const page = engine.readLivingPage(scopeId, LIVING_SLUG);
    expect(JSON.stringify(page).toLowerCase()).not.toContain("forbiddenw103");
  } catch (error) {
    expect((error as { code?: string }).code).toBe("living.page_not_found");
  }
  const refreshedPage = engine.refreshLivingPage(scopeId, LIVING_SLUG);
  expect(JSON.stringify(refreshedPage).toLowerCase()).not.toContain("forbiddenw103");
  expect(JSON.stringify(refreshedPage)).toContain(SURVIVOR);

  const closure = verifyDerivedErasureClosure(engine, scopeId, ids.e1.id, FORBIDDEN);
  expect(closure.leaks).toEqual([]);
  expect(closure.ok).toBe(true);
  expect(closure.survivingSiblingCount).toBeGreaterThanOrEqual(1);

  let blockedCode = "";
  try {
    await engine.recordEvidence(
      { scopeId, content: E1_TEXT, sourceUri: "https://w103.test/reingest" },
      human,
    );
  } catch (error) {
    blockedCode = (error as { code?: string }).code ?? "";
  }
  expect(blockedCode).toBe("tombstone_blocked");
}

describe("p103-29 lane 5 cascade negative controls", () => {
  test("matched recovery control: local forget keeps independent sibling and closes sole-parent surfaces after reopen", async () => {
    const item = await runWithdrawalCase("local");
    await assertWithdrawalClosure(item);
  });

  test("batch forget negative counterexample: sibling survives and sole-parent closure is clean after reopen", async () => {
    const item = await runWithdrawalCase("batch");
    await assertWithdrawalClosure(item);
  });

  test("sync tombstone negative counterexample: sibling survives and sole-parent closure is clean after reopen", async () => {
    const item = await runWithdrawalCase("sync");
    await assertWithdrawalClosure(item);
  });

  test("local, batch and sync withdrawal scrub staged capture plaintext and learning speaker metadata identically", async () => {
    const learningContent =
      "Promoted learning turn: ordinary parcels route through Blue depot nightly.";
    const sessionId = "session:p103-29-learning";
    const speakerId = "speaker:p103-29-alice";
    const eventId = "evt-p103-29-learning";

    async function seedLearningEvidence(
      engine: CortexEngine,
      human: PrincipalKeypair,
      scopeId: string,
    ): Promise<string> {
      engine.configureLearning(
        scopeId,
        { purposes: ["stage", "promote"], ttlMs: 60_000, privacy: "minimize" },
        human,
      );
      engine.grantContinuity(scopeId, human.principalId);
      const appended = engine.appendLearningEvents(
        {
          scopeId,
          sessionId,
          consent: true,
          events: [
            {
              eventId,
              sequence: 1,
              role: "user",
              content: learningContent,
              timestamp: NOW,
              speakerId,
              final: true,
            },
          ],
        },
        human,
      );
      const receipt = appended.receipts[0];
      if (!receipt || receipt.status !== "staged" || !receipt.revision) {
        throw new Error(`learning event did not stage: ${JSON.stringify(receipt)}`);
      }
      const promoted = await engine.promoteLearningEvent(
        {
          scopeId,
          sessionId,
          eventId,
          revision: receipt.revision,
          consent: true,
        },
        human,
      );
      return promoted.evidenceId;
    }

    function assertAncillaryScrubbed(
      engine: CortexEngine,
      scopeId: string,
      evidenceId: string,
    ): void {
      const turns = engine.db
        .prepare(
          `SELECT content, tool_calls_json, saved, dropped_at, drop_reason
             FROM session_capture_turns
            WHERE scope_id = ? AND promoted_evidence_id = ?`,
        )
        .all<{
          content: string | null;
          tool_calls_json: string | null;
          saved: number;
          dropped_at: number | null;
          drop_reason: string | null;
        }>(scopeId, evidenceId);
      expect(turns.length).toBeGreaterThan(0);
      for (const turn of turns) {
        expect(turn.content).toBeNull();
        expect(turn.tool_calls_json).toBeNull();
        expect(Number(turn.saved)).toBe(0);
        expect(Number(turn.dropped_at ?? 0)).toBeGreaterThan(0);
        expect(turn.drop_reason).toBe("forgotten");
      }
      const learning = engine.db
        .prepare(
          "SELECT speaker_id FROM learning_events WHERE scope_id = ? AND evidence_id = ?",
        )
        .get<{ speaker_id: string | null }>(scopeId, evidenceId);
      expect(learning).toBeDefined();
      expect(learning?.speaker_id).toBeNull();
      const rawEvidence = engine.db
        .prepare("SELECT metadata_json FROM evidence WHERE id = ?")
        .get<{ metadata_json: string | null }>(evidenceId);
      expect(rawEvidence?.metadata_json ?? "").not.toContain("speakerId");
      expect(rawEvidence?.metadata_json ?? "").not.toContain(speakerId);
    }

    // Local forget parity.
    const localDir = makeDir("cortex-p103-29-learning-local-");
    {
      const engine = openEngine(localDir);
      const human = registerHuman(engine, "learning-local");
      const scopeId = engine.createScope(
        { name: "p103-29 learning local", kind: "private" },
        human,
      ).id;
      const evidenceId = await seedLearningEvidence(engine, human, scopeId);
      engine.forget(
        { scopeId, evidenceId, reason: "p103-29 learning erasure" },
        human,
      );
      assertAncillaryScrubbed(engine, scopeId, evidenceId);
      engine.close();
      const reopened = openEngine(localDir);
      assertAncillaryScrubbed(reopened, scopeId, evidenceId);
    }

    // Batch forget parity.
    const batchDir = makeDir("cortex-p103-29-learning-batch-");
    {
      const engine = openEngine(batchDir);
      const human = registerHuman(engine, "learning-batch");
      const scopeId = engine.createScope(
        { name: "p103-29 learning batch", kind: "private" },
        human,
      ).id;
      const evidenceId = await seedLearningEvidence(engine, human, scopeId);
      engine.forgetEvidenceBatch(
        {
          scopeId,
          evidenceIds: [evidenceId],
          reason: "p103-29 learning erasure",
        },
        human,
      );
      assertAncillaryScrubbed(engine, scopeId, evidenceId);
      engine.close();
      const reopened = openEngine(batchDir);
      assertAncillaryScrubbed(reopened, scopeId, evidenceId);
    }

    // Sync tombstone withdrawal parity.
    const sourceDir = makeDir("cortex-p103-29-learning-sync-source-");
    const replicaDir = makeDir("cortex-p103-29-learning-sync-replica-");
    {
      const source = openEngine(sourceDir);
      const replica = openEngine(replicaDir);
      const human = registerHuman(source, "learning-sync");
      replica.registerPrincipal(human);
      const scopeId = "scope:p103-29-learning-sync";
      source.createScope(
        { id: scopeId, name: "p103-29 learning sync", kind: "private" },
        human,
      );
      replica.createScope(
        { id: scopeId, name: "p103-29 learning sync", kind: "private" },
        human,
      );
      const evidenceId = await seedLearningEvidence(source, human, scopeId);
      const initial = source.exportSyncBundle(scopeId, 0, human);
      const imported = await replica.importSyncBundle(initial, human);
      expect(imported.evidenceImported).toBe(1);

      // Re-stage and promote the same event on the replica so its local-only
      // capture turn and learning event link to the imported evidence id.
      replica.configureLearning(
        scopeId,
        { purposes: ["stage", "promote"], ttlMs: 60_000, privacy: "minimize" },
        human,
      );
      replica.grantContinuity(scopeId, human.principalId);
      const duplicate = await seedLearningEvidence(replica, human, scopeId);
      expect(duplicate).toBe(evidenceId);

      source.forget(
        {
          scopeId,
          evidenceId,
          reason: "p103-29 learning erasure",
        },
        human,
      );
      const tombstoneBundle = source.exportSyncBundle(scopeId, 0, human);
      expect(tombstoneBundle.tombstones.length).toBeGreaterThan(0);
      const withdrawal = await replica.importSyncBundle(tombstoneBundle, human);
      expect(withdrawal.evidenceRetractedByTombstone).toContain(evidenceId);
      assertAncillaryScrubbed(replica, scopeId, evidenceId);
      source.close();
      replica.close();
      const reopened = openEngine(replicaDir);
      assertAncillaryScrubbed(reopened, scopeId, evidenceId);
    }
  });
});
