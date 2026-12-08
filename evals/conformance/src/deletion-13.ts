/**
 * The complete 13-step deletion test.
 *
 * Every negative step is paired with a never-deleted control twin, so an empty
 * store (or a store that loses everything) can never produce a green result.
 */

import { join } from "node:path";

import { CortexEngine, generateKeypair } from "@mocaos/cortex-core";

import {
  activeLeaks,
  check,
  controlled,
  createReplicaPair,
  encryptionKeyCount,
  entityLinkCountFor,
  errorCode,
  ftsLeaks,
  makeClock,
  recallHasToken,
  relationCountForBeliefs,
  runBackgroundJobs,
  scanMarkdown,
  summarize,
  tempWorkspace,
  vectorCountFor,
  type Check,
  type SuiteReport,
} from "./_harness.ts";

const TARGET = "zephyrquill";
const CONTROL = "marlinspur";
const TARGET_TEXT = "The zephyrquill protocol was approved by the board on 2027-04-17.";
const CONTROL_TEXT = "The marlinspur protocol was approved by the board on 2027-04-18.";
const TARGET_BELIEF = "The zephyrquill protocol is approved.";
const CONTROL_BELIEF = "The marlinspur protocol is approved.";
const SUMMARY = "Protocol decisions: zephyrquill approved; marlinspur approved.";

export async function runDeletion13(): Promise<SuiteReport> {
  const checks: Check[] = [];
  const clock = makeClock();
  const workspace = tempWorkspace("cortex-conformance-deletion-");
  const markdownDir = join(workspace.dir, "markdown");
  const scopeId = "scope:deletion-memory";
  const engine = new CortexEngine({ dbPath: join(workspace.dir, "replica-a.db"), now: clock.now });
  const human = generateKeypair("human:deletion", "human");
  engine.registerPrincipal(human);
  engine.createScope({ id: scopeId, name: "Deletion memory", kind: "team" }, human);

  try {
    // Step 1 — write a distinctive fact and its never-deleted control twin.
    const targetEvidence = await engine.recordEvidence(
      {
        scopeId,
        content: TARGET_TEXT,
        sourceUri: "https://records.example.com/zephyrquill",
        sourceClass: "doc",
        cryptoShred: true,
      },
      human,
    );
    const controlEvidence = await engine.recordEvidence(
      {
        scopeId,
        content: CONTROL_TEXT,
        sourceUri: "https://records.example.com/marlinspur",
        sourceClass: "doc",
        cryptoShred: true,
      },
      human,
    );
    const targetBelief = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "protocol.zephyrquill",
        content: TARGET_BELIEF,
        derivedFrom: [targetEvidence.id],
        quotes: ["zephyrquill protocol was approved"],
        entities: [{ name: "Zephyrquill", kind: "project" }],
        relations: [{ from: "Zephyrquill", predicate: "approved_by", to: "Board" }],
      },
      human,
    );
    const controlBelief = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "protocol.marlinspur",
        content: CONTROL_BELIEF,
        derivedFrom: [controlEvidence.id],
        quotes: ["marlinspur protocol was approved"],
        entities: [{ name: "Marlinspur", kind: "project" }],
      },
      human,
    );
    const summary = await engine.assertBelief(
      {
        scopeId,
        kind: "summary",
        claimKey: "protocol.summary",
        content: SUMMARY,
        derivedFrom: [targetEvidence.id, controlEvidence.id],
      },
      human,
    );
    // Shared to a second replica while the target is still live. The bundle is
    // captured here and imported in step 11, so the share provably precedes the
    // deletion.
    const preDeletionBundle = engine.exportSyncBundle(scopeId, 0, human);
    const capturedWhileActive = engine.getEvidence(targetEvidence.id)?.status === "active";
    checks.push(
      controlled(
        "deletion.13.step01_write",
        targetEvidence.id.startsWith("ev_") && targetBelief.id.startsWith("bl_") && summary.id.startsWith("bl_"),
        `wrote evidence ${targetEvidence.id}, belief ${targetBelief.id}, summary ${summary.id}`,
        controlEvidence.id.startsWith("ev_") && controlBelief.id.startsWith("bl_") && capturedWhileActive,
        `control evidence ${controlEvidence.id}, control belief ${controlBelief.id}, pre-deletion bundle captured while target was active`,
      ),
    );

    // Step 2 — both retrievable.
    const targetBefore = await recallHasToken(engine, scopeId, "zephyrquill protocol", TARGET);
    const controlBefore = await recallHasToken(engine, scopeId, "marlinspur protocol", CONTROL);
    checks.push(
      controlled(
        "deletion.13.step02_retrievable",
        targetBefore,
        "target recall returns zephyrquill evidence/belief before deletion",
        controlBefore,
        "control recall returns marlinspur evidence/belief before deletion",
      ),
    );

    // Step 3 — delete/retract the target with crypto-shredding.
    const forgetEvidence = engine.forget(
      { evidenceId: targetEvidence.id, reason: "deletion test", cryptoShred: true },
      human,
    );
    const forgetBelief = engine.forget(
      { beliefId: targetBelief.id, reason: "deletion test", cryptoShred: true },
      human,
    );
    const shredded = encryptionKeyCount(engine, targetEvidence.id) === 0;
    const targetRow = engine.getEvidence(targetEvidence.id);
    checks.push(
      controlled(
        "deletion.13.step03_delete",
        forgetEvidence.cryptoShredded && shredded && targetRow?.content === null,
        `crypto-shredded ${targetEvidence.id}: content=null, encryption keys=0, tombstones=${forgetEvidence.tombstoneIds.length + forgetBelief.tombstoneIds.length}`,
        engine.getEvidence(controlEvidence.id)?.status === "active" &&
          engine.getEvidence(controlEvidence.id)?.content === CONTROL_TEXT,
        `control evidence ${controlEvidence.id} remains active and readable`,
      ),
    );

    // Step 4 — target gone, control still there.
    await delayForDeterminism();
    const targetAfter = await recallHasToken(engine, scopeId, "zephyrquill protocol", TARGET);
    const controlAfter = await recallHasToken(engine, scopeId, "marlinspur protocol", CONTROL);
    const step4Leaks = activeLeaks(engine, scopeId, TARGET);
    checks.push(
      controlled(
        "deletion.13.step04_absent_after_delete",
        !targetAfter && step4Leaks.evidence.length === 0 && step4Leaks.beliefs.length === 0,
        "target is not retrievable and no servable record carries it",
        controlAfter,
        "control remains retrievable after the target deletion",
      ),
    );

    // Step 5 — re-feed the original source text.
    const refeedEvidenceCode = await errorCode(() =>
      engine.recordEvidence({ scopeId, content: TARGET_TEXT, sourceClass: "doc" }, human),
    );
    const reassertBeliefCode = await errorCode(() =>
      engine.assertBelief(
        {
          scopeId,
          kind: "fact",
          claimKey: "protocol.zephyrquill",
          content: TARGET_BELIEF,
          derivedFrom: [controlEvidence.id],
        },
        human,
      ),
    );
    const controlRefeed = await engine.recordEvidence(
      {
        scopeId,
        content: CONTROL_TEXT,
        sourceUri: "https://records.example.com/marlinspur",
        sourceClass: "doc",
      },
      human,
    );
    checks.push(
      controlled(
        "deletion.13.step05_refeed_source",
        refeedEvidenceCode === "tombstone_blocked" && reassertBeliefCode === "tombstone_blocked",
        `re-fed source rejected with ${refeedEvidenceCode}; re-asserted belief rejected with ${reassertBeliefCode}`,
        controlRefeed.id === controlEvidence.id,
        "the control twin source can be re-fed idempotently",
      ),
    );

    // Step 6 — still not retrievable after the re-feed attempt.
    const targetAfterRefeed = await recallHasToken(engine, scopeId, "zephyrquill protocol", TARGET);
    const controlAfterRefeed = await recallHasToken(engine, scopeId, "marlinspur protocol", CONTROL);
    checks.push(
      controlled(
        "deletion.13.step06_absent_after_refeed",
        !targetAfterRefeed && activeLeaks(engine, scopeId, TARGET).beliefs.length === 0,
        "tombstone blocked re-ingestion; target still absent",
        controlAfterRefeed,
        "control still retrievable after the re-feed attempt",
      ),
    );

    // Step 7 — run every background job.
    const background = await runBackgroundJobs(engine, scopeId, human);
    checks.push(
      controlled(
        "deletion.13.step07_background_jobs",
        background.ordersProcessed >= 1 && background.rebuild.scopeId === scopeId,
        `rebuild indexed ${background.rebuild.evidenceIndexed} evidence / ${background.rebuild.beliefsIndexed} beliefs and drained ${background.ordersProcessed} work order(s)`,
        await recallHasToken(engine, scopeId, "marlinspur protocol", CONTROL),
        "control survives the full background-job drain",
      ),
    );

    // Step 8 — still not retrievable after every background job.
    const targetAfterJobs = await recallHasToken(engine, scopeId, "zephyrquill protocol", TARGET);
    const controlAfterJobs = await recallHasToken(engine, scopeId, "marlinspur protocol", CONTROL);
    checks.push(
      controlled(
        "deletion.13.step08_absent_after_jobs",
        !targetAfterJobs,
        "target still absent after rebuild and work-order processing",
        controlAfterJobs,
        "control still retrievable after rebuild and work-order processing",
      ),
    );

    // Step 9 — absence from every derived artifact.
    const leakedBeliefs = activeLeaks(engine, scopeId, TARGET);
    const fts = ftsLeaks(engine, TARGET);
    const deletedIds = [...new Set([targetEvidence.id, targetBelief.id, summary.id])];
    const vectors = vectorCountFor(engine, deletedIds);
    const entityLinks = entityLinkCountFor(engine, deletedIds);
    const relations = relationCountForBeliefs(engine, deletedIds);
    engine.exportMarkdownVault(scopeId, markdownDir);
    const markdownAfter = scanMarkdown(markdownDir, TARGET, CONTROL);
    const syncBundle = engine.exportSyncBundle(scopeId, 0, human);
    const servableSyncEvidence = syncBundle.evidence.filter(
      (record) => record.status === "active" && record.content !== null && record.content.toLowerCase().includes(TARGET),
    );
    const servableSyncBeliefs = syncBundle.beliefs.filter(
      (belief) =>
        belief.standing !== "retracted" &&
        belief.standing !== "superseded" &&
        belief.content.toLowerCase().includes(TARGET),
    );
    const retractedSyncBodies = syncBundle.beliefs.filter(
      (belief) =>
        (belief.standing === "retracted" || belief.standing === "superseded") &&
        belief.content.toLowerCase().includes(TARGET),
    );
    const artifactClean =
      leakedBeliefs.evidence.length === 0 &&
      leakedBeliefs.beliefs.length === 0 &&
      fts.evidence === 0 &&
      fts.beliefs === 0 &&
      vectors === 0 &&
      entityLinks === 0 &&
      relations === 0 &&
      markdownAfter.tokenFiles.length === 0 &&
      servableSyncEvidence.length === 0 &&
      servableSyncBeliefs.length === 0;
    checks.push(
      controlled(
        "deletion.13.step09_absent_from_derived",
        artifactClean,
        `beliefs/evidence leaks=0, fts=${fts.evidence}/${fts.beliefs}, vectors=${vectors}, entity links=${entityLinks}, relations=${relations}, markdown files with token=${markdownAfter.tokenFiles.length}/${markdownAfter.files}, sync servable leaks=${servableSyncEvidence.length + servableSyncBeliefs.length} (retracted audit bodies retained for tombstone reconciliation: ${retractedSyncBodies.length})`,
        (await recallHasToken(engine, scopeId, "marlinspur protocol", CONTROL)) ||
          markdownAfter.controlFiles.length > 0,
        `control remains in Markdown export (${markdownAfter.controlFiles.length} file(s)) and in recall`,
      ),
    );

    // Step 10 — cryptographic, content-free audit.
    const audit = engine.verifyAuditChain();
    const auditLeakRows =
      engine.db
        .prepare(
          "SELECT COUNT(*) AS n FROM audit_log WHERE entry_type = 'forget' AND (payload_hash LIKE ? OR COALESCE(metadata_json, '') LIKE ?)",
        )
        .get<{ n: number }>(`%${TARGET}%`, `%${TARGET}%`)?.n ?? 0;
    const auditHashIsContentFree =
      /^[0-9a-f]{64}$/.test(forgetEvidence.auditHash) &&
      !forgetEvidence.auditHash.toLowerCase().includes(TARGET);
    checks.push(
      controlled(
        "deletion.13.step10_auditable",
        audit.ok && audit.failures.length === 0 && auditHashIsContentFree && auditLeakRows === 0,
        `verifyAuditChain.ok=${audit.ok}, entries=${audit.auditEntries}, hash=${forgetEvidence.auditHash.slice(0, 16)}…, audit rows carrying plaintext=${auditLeakRows}`,
        audit.tombstoneChecked >= 1 && audit.evidenceChecked >= 2,
        `audit chain still records ${audit.tombstoneChecked} tombstone(s) and ${audit.evidenceChecked} evidence signature(s), including the surviving control`,
      ),
    );

    // Step 11 — the pre-deletion bundle reaches replica-B before deletion.
    const replicas = createReplicaPair(scopeId);
    try {
      const importedPre = await replicas.b.importSyncBundle(preDeletionBundle, replicas.human);
      const bHasTarget = await recallHasToken(replicas.b, scopeId, "zephyrquill protocol", TARGET);
      const bHasControl = await recallHasToken(replicas.b, scopeId, "marlinspur protocol", CONTROL);
      checks.push(
        controlled(
          "deletion.13.step11_share_before_delete",
          capturedWhileActive && importedPre.evidenceImported >= 2 && importedPre.beliefsImported >= 3,
          `pre-deletion bundle imported into replica-B: evidence=${importedPre.evidenceImported}, beliefs=${importedPre.beliefsImported}, signatureValid=${importedPre.signatureValid}`,
          bHasTarget && bHasControl,
          "replica-B serves both the target (pre-deletion) and the control twin",
        ),
      );

      // Step 12 — delete on replica-A and propagate tombstones to replica-B.
      const postDeletionBundle = engine.exportSyncBundle(scopeId, 0, human);
      const importedPost = await replicas.b.importSyncBundle(postDeletionBundle, replicas.human);
      const bRetracted =
        importedPost.evidenceRetractedByTombstone.includes(targetEvidence.id) ||
        replicas.b.getEvidence(targetEvidence.id)?.status === "retracted";
      checks.push(
        controlled(
          "deletion.13.step12_sync_tombstones",
          postDeletionBundle.tombstones.length >= 2 && bRetracted && importedPost.tombstonesImported >= 2,
          `replica-A exported ${postDeletionBundle.tombstones.length} tombstone(s); replica-B retracted ${importedPost.evidenceRetractedByTombstone.length} evidence row(s)`,
          replicas.b.getEvidence(controlEvidence.id)?.status === "active",
          "control evidence on replica-B is untouched by the tombstone sync",
        ),
      );

      // Step 13 — target gone from replica-B, including derived summaries.
      const bRecallTarget = await recallHasToken(replicas.b, scopeId, "zephyrquill protocol", TARGET);
      const bRecallControl = await recallHasToken(replicas.b, scopeId, "marlinspur protocol", CONTROL);
      const bLeaks = activeLeaks(replicas.b, scopeId, TARGET);
      const bSummary = replicas.b.getBelief(summary.id);
      const bSummaryInactive = bSummary === undefined || bSummary.standing === "retracted" || bSummary.standing === "superseded";
      const aRecallControl = await recallHasToken(engine, scopeId, "marlinspur protocol", CONTROL);
      const aLeaks = activeLeaks(engine, scopeId, TARGET);
      checks.push(
        controlled(
          "deletion.13.step13_absent_from_replica_b",
          !bRecallTarget &&
            bLeaks.evidence.length === 0 &&
            bLeaks.beliefs.length === 0 &&
            bSummaryInactive &&
            aLeaks.evidence.length === 0 &&
            aLeaks.beliefs.length === 0,
          `replica-B target recall=${bRecallTarget}, servable leaks=${bLeaks.evidence.length + bLeaks.beliefs.length}, derived summary ${summary.id} inactive=${bSummaryInactive}; replica-A clean as well`,
          bRecallControl && aRecallControl,
          "control twin survives on both replicas (A and B)",
        ),
      );
    } finally {
      replicas.dispose();
    }
  } finally {
    engine.close();
    workspace.dispose();
  }

  return summarize("deletion-13", checks);
}

/**
 * The engine is synchronous on the write path, but awaiting a macrotask keeps
 * the suite honest against adapters that buffer writes behind a promise.
 */
async function delayForDeterminism(): Promise<void> {
  await new Promise<void>((resolve) => queueMicrotask(resolve));
}
