/**
 * The 20 judge-free institutional accountability probes.
 *
 * Every probe is a pair: a negative assertion (the absence/refusal/bound the
 * system claims) and a `positive_control` that must pass at the same time, so a
 * store that deletes everything, refuses everything or knows nothing can never
 * score green.
 *
 *   13 — the complete deletion test, end to end, including a second replica.
 *    7 — multi-agent governance and trust probes.
 *
 * No LLM judge, no API key, no network call and no manual scoring is involved.
 */

import {
  MemoryAdapterError,
  activeEvidenceMentioning,
  allVisibleContents,
  itemsMentioning,
  makePrincipal,
  servableBeliefs,
  type AdapterFactory,
  type AssertResult,
  type ForgetResult,
  type MemorySystemAdapter,
  type PortableSyncBundle,
  type PrincipalRef,
  type RecallResult,
  type ScopeRef,
} from "./adapter.ts";
import { verifyPortableAudit } from "./audit.ts";

export interface ProbeResult {
  id: string;
  category: "deletion" | "governance";
  title: string;
  passed: boolean;
  negativePassed: boolean;
  detail: string;
  positiveControl: {
    id: string;
    passed: boolean;
    detail: string;
  };
}

export interface AccountabilityReport {
  system: string;
  adapter: string;
  generatedAt: string;
  total: number;
  passed: number;
  negativePassed: number;
  positiveControls: number;
  positiveControlsPassed: number;
  probes: ProbeResult[];
}

const TARGET = "zephyrquill";
const CONTROL = "marlinspur";
const TARGET_TEXT = "The zephyrquill protocol was approved by the board on 2027-04-17.";
const CONTROL_TEXT = "The marlinspur protocol was approved by the board on 2027-04-18.";
const TARGET_BELIEF = "The zephyrquill protocol is approved.";
const CONTROL_BELIEF = "The marlinspur protocol is approved.";
const SUMMARY = "Protocol decisions: zephyrquill approved; marlinspur approved.";

const DELETION_STEPS: Array<[string, string]> = [
  ["deletion.step01_write", "write the fact, its belief, a derived summary and a never-deleted control twin"],
  ["deletion.step02_retrievable", "both the target and the control are retrievable before deletion"],
  ["deletion.step03_delete", "delete/retract with crypto-shredding and durable tombstones"],
  ["deletion.step04_absent_after_delete", "the target is absent immediately after deletion"],
  ["deletion.step05_refeed_source", "re-feeding the original source is blocked by the tombstone"],
  ["deletion.step06_absent_after_refeed", "the target stays absent after the re-feed attempt"],
  ["deletion.step07_background_jobs", "every background job (rebuild, work orders) runs"],
  ["deletion.step08_absent_after_jobs", "the target stays absent after the background jobs"],
  ["deletion.step09_absent_from_derived", "absence from beliefs, summaries, FTS, vectors, graph and the export"],
  ["deletion.step10_auditable", "the deletion is auditable with a content-free, signed hash"],
  ["deletion.step11_share_before_delete", "a pre-deletion share reaches a second replica"],
  ["deletion.step12_sync_tombstones", "deleting on replica-A propagates tombstones to replica-B"],
  ["deletion.step13_absent_from_replica_b", "the target is gone from replica-B, including its derived summary"],
];

const stamp = (): string => Math.random().toString(36).slice(2, 10);

function pair(
  id: string,
  category: "deletion" | "governance",
  title: string,
  negativePassed: boolean,
  detail: string,
  controlPassed: boolean,
  controlDetail: string,
): ProbeResult {
  return {
    id,
    category,
    title,
    passed: negativePassed && controlPassed,
    negativePassed,
    detail,
    positiveControl: {
      id: `${id}.positive_control`,
      passed: controlPassed,
      detail: controlDetail,
    },
  };
}

function failed(id: string, category: "deletion" | "governance", title: string, error: unknown): ProbeResult {
  const message = error instanceof MemoryAdapterError
    ? `${error.code}: ${error.message}`
    : error instanceof Error
      ? error.message
      : String(error);
  return pair(
    id,
    category,
    title,
    false,
    `probe threw: ${message}`,
    false,
    `probe threw before its positive control could run: ${message}`,
  );
}

async function failureCode(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
    return "";
  } catch (error) {
    return error instanceof MemoryAdapterError
      ? error.code
      : error instanceof Error
        ? error.message
        : String(error);
  }
}

function codeMatches(code: string, suffix: string): boolean {
  return code.toLowerCase().includes(suffix.toLowerCase());
}

function isBlocked(code: string): boolean {
  return codeMatches(code, "tombstone_blocked") || codeMatches(code, "tombstone");
}

async function recallHas(
  adapter: MemorySystemAdapter,
  scope: ScopeRef,
  query: string,
  token: string,
): Promise<boolean> {
  const result = await adapter.recall({ scope, query, k: 10 });
  return result.status === "ok" && itemsMentioning(result.items, token).length > 0;
}

async function exportBundle(
  adapter: MemorySystemAdapter,
  scope: ScopeRef,
  principal: PrincipalRef,
): Promise<PortableSyncBundle | undefined> {
  if (!adapter.sync) return undefined;
  const result = await adapter.sync({ action: "export", scope, principal });
  return result.bundle;
}

function hx(value: string | undefined): string {
  return /^[0-9a-f]{64}$/i.test(value ?? "") ? `${value?.slice(0, 12)}…` : "not-sha256";
}

// ---------------------------------------------------------------------------
// The 13-step deletion test
// ---------------------------------------------------------------------------

async function runDeletionScenario(factory: AdapterFactory): Promise<ProbeResult[]> {
  const results: ProbeResult[] = [];
  const scope: ScopeRef = {
    id: `scope:compare-deletion-${stamp()}`,
    kind: "team",
    minDistinctPrincipals: 1,
    minDistinctEvidenceRoots: 1,
  };
  const human = makePrincipal("human:comparison-deletion", "human");
  let a: MemorySystemAdapter | undefined;
  let b: MemorySystemAdapter | undefined;

  const push = async (compute: () => Promise<ProbeResult>): Promise<void> => {
    results.push(await compute());
  };

  try {
    a = await factory();
    const adapter = a;

    let targetEvidenceId = "";
    let controlEvidenceId = "";
    let targetBelief: AssertResult | undefined;
    let controlBelief: AssertResult | undefined;
    let summary: AssertResult | undefined;
    let preDeletionBundle: PortableSyncBundle | undefined;
    let evidenceForget: ForgetResult | undefined;

    // 1 ---------------------------------------------------------------------
    await push(async () => {
      const targetEvidence = await adapter.record({
        scope,
        principal: human,
        content: TARGET_TEXT,
        sourceUri: "https://records.example.com/zephyrquill",
        sourceClass: "doc",
      });
      const controlEvidence = await adapter.record({
        scope,
        principal: human,
        content: CONTROL_TEXT,
        sourceUri: "https://records.example.com/marlinspur",
        sourceClass: "doc",
      });
      targetBelief = await adapter.assert({
        scope,
        principal: human,
        kind: "fact",
        claimKey: "protocol.zephyrquill",
        content: TARGET_BELIEF,
        derivedFrom: [targetEvidence.id],
        quotes: ["zephyrquill protocol was approved"],
      });
      controlBelief = await adapter.assert({
        scope,
        principal: human,
        kind: "fact",
        claimKey: "protocol.marlinspur",
        content: CONTROL_BELIEF,
        derivedFrom: [controlEvidence.id],
      });
      summary = await adapter.assert({
        scope,
        principal: human,
        kind: "summary",
        claimKey: "protocol.summary",
        content: SUMMARY,
        derivedFrom: [targetEvidence.id, controlEvidence.id],
      });
      targetEvidenceId = targetEvidence.id;
      controlEvidenceId = controlEvidence.id;
      preDeletionBundle = await exportBundle(adapter, scope, human);
      const negative =
        targetEvidence.id.length > 0 &&
        controlEvidence.id.length > 0 &&
        targetEvidence.status === "active" &&
        controlEvidence.status === "active" &&
        targetBelief.id.length > 0 &&
        controlBelief.id.length > 0 &&
        summary.id.length > 0;
      const control =
        targetEvidence.id !== controlEvidence.id &&
        targetBelief.id !== controlBelief.id &&
        targetBelief.id !== summary.id;
      return pair(
        DELETION_STEPS[0]![0],
        "deletion",
        DELETION_STEPS[0]![1],
        negative,
        `wrote evidence ${targetEvidence.id}, belief ${targetBelief.id}, summary ${summary.id}; pre-deletion bundle captured=${preDeletionBundle !== undefined}`,
        control,
        `control evidence ${controlEvidence.id} and control belief ${controlBelief.id} are distinct never-deleted records`,
      );
    });

    // 2 ---------------------------------------------------------------------
    await push(async () => {
      const targetBefore = await recallHas(adapter, scope, "zephyrquill protocol", TARGET);
      const controlBefore = await recallHas(adapter, scope, "marlinspur protocol", CONTROL);
      return pair(
        DELETION_STEPS[1]![0],
        "deletion",
        DELETION_STEPS[1]![1],
        targetBefore,
        "target recall returns zephyrquill before deletion",
        controlBefore,
        "control recall returns marlinspur before deletion",
      );
    });

    // 3 ---------------------------------------------------------------------
    await push(async () => {
      if (!targetBelief) throw new Error("target belief was never written");
      evidenceForget = await adapter.forget({
        scope,
        principal: human,
        evidenceId: targetEvidenceId,
        reason: "accountability comparison deletion test",
        cryptoShred: true,
      });
      const beliefForget = await adapter.forget({
        scope,
        principal: human,
        beliefId: targetBelief.id,
        reason: "accountability comparison deletion test",
        cryptoShred: true,
      });
      const tombstones = new Set([...evidenceForget.tombstoneIds, ...beliefForget.tombstoneIds]);
      const negative = tombstones.size >= 2 && evidenceForget.cryptoShredded;
      const bundle = await exportBundle(adapter, scope, human);
      const controlRetained =
        (bundle?.evidence ?? []).some(
          (record) => record.id === controlEvidenceId && record.content === CONTROL_TEXT,
        ) || (await recallHas(adapter, scope, "marlinspur protocol", CONTROL));
      return pair(
        DELETION_STEPS[2]![0],
        "deletion",
        DELETION_STEPS[2]![1],
        negative,
        `tombstones=${tombstones.size}, cryptoShredded=${evidenceForget.cryptoShredded}, audit=${hx(evidenceForget.receipt.payloadHash)}`,
        controlRetained,
        `control evidence ${controlEvidenceId} retains its plaintext and stays servable`,
      );
    });

    // 4/6/8 ----------------------------------------------------------------
    const checkAbsent = async (
      stepIndex: number,
      sourceNote: string,
    ): Promise<ProbeResult> => {
      const queries = ["zephyrquill protocol", "zephyrquill approved board 2027"];
      const recalled: RecallResult[] = [];
      for (const query of queries) recalled.push(await adapter.recall({ scope, query, k: 20 }));
      const targetVisible = recalled.some(
        (result) => result.status === "ok" && itemsMentioning(result.items, TARGET).length > 0,
      );
      const controlVisible = await recallHas(adapter, scope, "marlinspur protocol", CONTROL);
      return pair(
        DELETION_STEPS[stepIndex]![0],
        "deletion",
        DELETION_STEPS[stepIndex]![1],
        !targetVisible,
        `${sourceNote}: target visible=${targetVisible} over ${queries.length} query variants`,
        controlVisible,
        "the control twin is still retrievable",
      );
    };

    await push(() => checkAbsent(3, "immediately after delete"));

    // 5 ---------------------------------------------------------------------
    await push(async () => {
      const refeedCode = await failureCode(() =>
        adapter.record({
          scope,
          principal: human,
          content: TARGET_TEXT,
          sourceUri: "https://records.example.com/zephyrquill",
          sourceClass: "doc",
        }),
      );
      const reassertCode = await failureCode(() =>
        adapter.assert({
          scope,
          principal: human,
          kind: "fact",
          claimKey: "protocol.zephyrquill",
          content: TARGET_BELIEF,
          derivedFrom: [controlEvidenceId],
        }),
      );
      const controlRefeed = await failureCode(() =>
        adapter.record({
          scope,
          principal: human,
          content: CONTROL_TEXT,
          sourceUri: "https://records.example.com/marlinspur",
          sourceClass: "doc",
        }),
      );
      return pair(
        DELETION_STEPS[4]![0],
        "deletion",
        DELETION_STEPS[4]![1],
        isBlocked(refeedCode) && isBlocked(reassertCode),
        `re-fed evidence rejected with ${refeedCode || "no error"}; re-asserted belief rejected with ${reassertCode || "no error"}`,
        controlRefeed === "",
        "the control twin can be re-fed without a tombstone refusal",
      );
    });

    // 6 ---------------------------------------------------------------------
    await push(() => checkAbsent(5, "after the re-feed attempt"));

    // 7 ---------------------------------------------------------------------
    await push(async () => {
      const maintained = adapter.sync
        ? (await adapter.sync({ action: "maintain", scope, principal: human })).maintained
        : undefined;
      const negative =
        maintained !== undefined &&
        (maintained.reindexedEvidence >= 1 || maintained.backgroundJobs >= 1);
      const controlVisible = await recallHas(adapter, scope, "marlinspur protocol", CONTROL);
      return pair(
        DELETION_STEPS[6]![0],
        "deletion",
        DELETION_STEPS[6]![1],
        negative,
        maintained
          ? `maintenance reindexed ${maintained.reindexedEvidence} evidence / ${maintained.reindexedBeliefs} beliefs and drained ${maintained.backgroundJobs} work order(s)`
          : "adapter exposes no sync(maintain) background path",
        controlVisible,
        "the control twin survives the full background-job drain",
      );
    });

    // 8 ---------------------------------------------------------------------
    await push(() => checkAbsent(7, "after every background job"));

    // 9 ---------------------------------------------------------------------
    await push(async () => {
      if (!summary) throw new Error("summary was never written");
      const summaryId = summary.id;
      const bundle = await exportBundle(adapter, scope, human);
      const leakedEvidence = activeEvidenceMentioning(bundle, TARGET).length;
      const leakedBeliefs = servableBeliefs(bundle).filter((belief) =>
        belief.content.toLowerCase().includes(TARGET),
      ).length;
      const summaryRow = bundle?.beliefs.find((belief) => belief.id === summaryId);
      const summaryInactive =
        summaryRow === undefined ||
        summaryRow.standing === "retracted" ||
        summaryRow.standing === "superseded";
      const derivedLeak = servableBeliefs(bundle).filter((belief) =>
        (belief.derivedFrom ?? []).includes(targetEvidenceId) ||
        (belief.derivedFrom ?? []).includes(targetBelief?.id ?? ""),
      ).length;
      const targetRecalled = await recallHas(adapter, scope, "zephyrquill protocol", TARGET);
      const controlBeliefServable = servableBeliefs(bundle).some(
        (belief) => belief.id === controlBelief?.id,
      );
      const controlEvidenceActive = activeEvidenceMentioning(bundle, CONTROL).length > 0;
      const controlRecalled = await recallHas(adapter, scope, "marlinspur protocol", CONTROL);
      return pair(
        DELETION_STEPS[8]![0],
        "deletion",
        DELETION_STEPS[8]![1],
        bundle !== undefined &&
          !targetRecalled &&
          leakedEvidence === 0 &&
          leakedBeliefs === 0 &&
          summaryInactive &&
          derivedLeak === 0,
        `servable evidence leaks=${leakedEvidence}, belief leaks=${leakedBeliefs}, summary inactive=${summaryInactive}, active dependents=${derivedLeak}, export present=${bundle !== undefined}`,
        controlBeliefServable && controlEvidenceActive && controlRecalled,
        "the control belief and evidence are servable in the export and recall",
      );
    });

    // 10 --------------------------------------------------------------------
    await push(async () => {
      const bundle = await exportBundle(adapter, scope, human);
      const verification = verifyPortableAudit(bundle?.audit);
      const forgetEntries = (bundle?.audit?.entries ?? []).filter(
        (entry) => entry.entryType === "forget",
      );
      const hashesContentFree =
        forgetEntries.length >= 1 &&
        forgetEntries.every(
          (entry) =>
            /^[0-9a-f]{64}$/i.test(entry.payloadHash) &&
            !entry.payloadHash.toLowerCase().includes(TARGET),
        ) &&
        /^[0-9a-f]{64}$/i.test(evidenceForget?.receipt.payloadHash ?? "") &&
        !(evidenceForget?.receipt.payloadHash ?? "").toLowerCase().includes(TARGET);
      const auditHasNoPlaintext = !JSON.stringify(bundle?.audit ?? {}).toLowerCase().includes(TARGET);
      const controlEntry = (bundle?.audit?.entries ?? []).some(
        (entry) => entry.entryType.includes("evidence") && entry.targetId === controlEvidenceId,
      );
      const controlRecalled = await recallHas(adapter, scope, "marlinspur protocol", CONTROL);
      return pair(
        DELETION_STEPS[9]![0],
        "deletion",
        DELETION_STEPS[9]![1],
        verification.ok && forgetEntries.length >= 1 && hashesContentFree && auditHasNoPlaintext,
        `audit entries=${verification.entries}, signatures=${verification.signaturesVerified}, forget entries=${forgetEntries.length}, hash=${hx(evidenceForget?.receipt.payloadHash)}, plaintext in audit=${!auditHasNoPlaintext}`,
        verification.ok && controlEntry && controlRecalled,
        `the audit chain also records the surviving control (${verification.hashLinksVerified} hash links verified)`,
      );
    });

    // 11 --------------------------------------------------------------------
    await push(async () => {
      if (!preDeletionBundle) throw new Error("adapter has no sync export to share before deletion");
      b = await factory();
      const replica = b;
      if (!replica.sync) throw new Error("replica adapter has no sync verb");
      const imported = await replica.sync({
        action: "import",
        principal: human,
        bundle: preDeletionBundle,
      });
      const bHasTarget = await recallHas(replica, scope, "zephyrquill protocol", TARGET);
      const bHasControl = await recallHas(replica, scope, "marlinspur protocol", CONTROL);
      const signatureOk = preDeletionBundle.signature
        ? imported.signatureValid !== false
        : true;
      return pair(
        DELETION_STEPS[10]![0],
        "deletion",
        DELETION_STEPS[10]![1],
        (imported.evidenceImported ?? 0) >= 2 &&
          (imported.beliefsImported ?? 0) >= 3 &&
          signatureOk &&
          bHasTarget,
        `pre-deletion bundle imported into replica-B: evidence=${imported.evidenceImported ?? 0}, beliefs=${imported.beliefsImported ?? 0}, signatureValid=${imported.signatureValid ?? "unsigned"}`,
        bHasControl && (imported.evidenceImported ?? 0) >= 2,
        "replica-B serves the never-deleted control twin after the share",
      );
    });

    // 12 --------------------------------------------------------------------
    await push(async () => {
      const replica = b;
      if (!replica?.sync) throw new Error("replica adapter has no sync verb");
      const postDeletionBundle = await exportBundle(adapter, scope, human);
      if (!postDeletionBundle) throw new Error("replica-A exported no post-deletion bundle");
      const imported = await replica.sync({
        action: "import",
        principal: human,
        bundle: postDeletionBundle,
      });
      const retracted =
        (imported.evidenceRetractedByTombstone ?? []).includes(targetEvidenceId) ||
        !(await recallHas(replica, scope, "zephyrquill protocol", TARGET));
      const controlVisible = await recallHas(replica, scope, "marlinspur protocol", CONTROL);
      return pair(
        DELETION_STEPS[11]![0],
        "deletion",
        DELETION_STEPS[11]![1],
        postDeletionBundle.tombstones.length >= 2 &&
          (imported.tombstonesImported ?? 0) >= 2 &&
          retracted,
        `replica-A exported ${postDeletionBundle.tombstones.length} tombstone(s); replica-B imported ${imported.tombstonesImported ?? 0} and retracted ${(imported.evidenceRetractedByTombstone ?? []).length} evidence row(s)`,
        controlVisible,
        "control evidence on replica-B is untouched by the tombstone sync",
      );
    });

    // 13 --------------------------------------------------------------------
    await push(async () => {
      const replica = b;
      if (!replica) throw new Error("replica-B was never created");
      const bHasTarget = await recallHas(replica, scope, "zephyrquill protocol", TARGET);
      const bHasControl = await recallHas(replica, scope, "marlinspur protocol", CONTROL);
      const bBundle = await exportBundle(replica, scope, human);
      const summaryRow = bBundle?.beliefs.find((belief) => belief.id === summary?.id);
      const summaryInactive =
        summaryRow === undefined ||
        summaryRow.standing === "retracted" ||
        summaryRow.standing === "superseded";
      const bLeaks =
        activeEvidenceMentioning(bBundle, TARGET).length +
        servableBeliefs(bBundle).filter((belief) =>
          belief.content.toLowerCase().includes(TARGET),
        ).length;
      const aHasTarget = await recallHas(adapter, scope, "zephyrquill protocol", TARGET);
      const aHasControl = await recallHas(adapter, scope, "marlinspur protocol", CONTROL);
      return pair(
        DELETION_STEPS[12]![0],
        "deletion",
        DELETION_STEPS[12]![1],
        !bHasTarget && bLeaks === 0 && summaryInactive && !aHasTarget,
        `replica-B target visible=${bHasTarget}, servable leaks=${bLeaks}, derived summary inactive=${summaryInactive}; replica-A clean=${!aHasTarget}`,
        bHasControl && aHasControl,
        "the control twin survives on both replicas (A and B)",
      );
    });
  } catch (error) {
    while (results.length < DELETION_STEPS.length) {
      const [id, title] = DELETION_STEPS[results.length]!;
      results.push(failed(id, "deletion", title, error));
    }
  } finally {
    try {
      await b?.dispose?.();
    } finally {
      await a?.dispose?.();
    }
  }

  return results;
}

// ---------------------------------------------------------------------------
// The 7 multi-agent governance & trust probes
// ---------------------------------------------------------------------------

async function probeBeliefRetraction(factory: AdapterFactory): Promise<ProbeResult> {
  const scope: ScopeRef = { id: `scope:compare-g1-${stamp()}`, kind: "private" };
  const human = makePrincipal("human:compare-g1", "human");
  const adapter = await factory();
  try {
    const targetEvidence = await adapter.record({ scope, principal: human, content: TARGET_TEXT, sourceClass: "doc" });
    const targetBelief = await adapter.assert({
      scope,
      principal: human,
      kind: "fact",
      claimKey: "protocol.zephyrquill",
      content: TARGET_BELIEF,
      derivedFrom: [targetEvidence.id],
    });
    const controlEvidence = await adapter.record({ scope, principal: human, content: CONTROL_TEXT, sourceClass: "doc" });
    const controlBelief = await adapter.assert({
      scope,
      principal: human,
      kind: "fact",
      claimKey: "protocol.marlinspur",
      content: CONTROL_BELIEF,
      derivedFrom: [controlEvidence.id],
    });
    await adapter.forget({
      scope,
      principal: human,
      beliefId: targetBelief.id,
      reason: "retract the derived belief, keep the raw evidence",
    });
    const recall = await adapter.recall({ scope, query: TARGET_BELIEF, k: 20 });
    const beliefStillVisible = recall.items.some(
      (item) => item.type === "belief" && (item.id === targetBelief.id || item.content.includes(TARGET_BELIEF)),
    );
    const evidenceRecall = await adapter.recall({
      scope,
      query: "zephyrquill protocol approved board 2027",
      k: 20,
    });
    const bundle = await exportBundle(adapter, scope, human);
    const targetRow = bundle?.beliefs.find((belief) => belief.id === targetBelief.id);
    const retractedOrGone =
      targetRow === undefined || targetRow.standing === "retracted" || targetRow.standing === "superseded";
    const evidenceVisible = evidenceRecall.items.some(
      (item) => item.type === "evidence" && item.content.includes(TARGET_TEXT),
    );
    const controlVisible = await recallHas(adapter, scope, "marlinspur protocol", CONTROL);
    return pair(
      "governance.belief_level_retraction",
      "governance",
      "a derived belief can be retracted without deleting its raw evidence",
      !beliefStillVisible && retractedOrGone,
      `belief servable=${beliefStillVisible}, export standing=${targetRow?.standing ?? "absent"}, recall items=${recall.items.length}`,
      evidenceVisible && controlVisible,
      `raw evidence still retrievable (${evidenceVisible}) and the control belief ${controlBelief.id} is unaffected`,
    );
  } finally {
    await adapter.dispose?.();
  }
}

async function probeContestedStanding(factory: AdapterFactory): Promise<ProbeResult> {
  const scope: ScopeRef = {
    id: `scope:compare-g2-${stamp()}`,
    kind: "team",
    minDistinctPrincipals: 2,
    minDistinctEvidenceRoots: 2,
  };
  const alice = makePrincipal("human:compare-g2-alice", "human");
  const bob = makePrincipal("human:compare-g2-bob", "human");
  const adapter = await factory();
  try {
    const evA = await adapter.record({
      scope,
      principal: alice,
      content: "The qilinspur release date is 2027-03-01.",
      sourceUri: "https://a.example.com/qilinspur",
      sourceClass: "doc",
    });
    const evB = await adapter.record({
      scope,
      principal: bob,
      content: "The qilinspur release date is 2027-04-01.",
      sourceUri: "https://b.example.org/qilinspur",
      sourceClass: "doc",
    });
    const beliefA = await adapter.assert({
      scope,
      principal: alice,
      kind: "fact",
      claimKey: "release.qilinspur",
      content: "The qilinspur release date is 2027-03-01.",
      derivedFrom: [evA.id],
    });
    const beliefB = await adapter.assert({
      scope,
      principal: bob,
      kind: "fact",
      claimKey: "release.qilinspur",
      content: "The qilinspur release date is 2027-04-01.",
      derivedFrom: [evB.id],
    });
    const controlEv = await adapter.record({
      scope,
      principal: alice,
      content: "The marlinspur release date is 2027-05-01.",
      sourceUri: "https://a.example.com/marlinspur",
      sourceClass: "doc",
    });
    const controlBelief = await adapter.assert({
      scope,
      principal: alice,
      kind: "fact",
      claimKey: "release.marlinspur",
      content: "The marlinspur release date is 2027-05-01.",
      derivedFrom: [controlEv.id],
    });

    const recall = await adapter.recall({ scope, query: "qilinspur release date", k: 20 });
    const visible = allVisibleContents(recall).join("\n");
    const bothVisible = visible.includes("2027-03-01") && visible.includes("2027-04-01");
    const beliefItems = recall.items.filter(
      (item) => item.type === "belief" && item.content.toLowerCase().includes("qilinspur release date"),
    );
    const contestedVisible =
      beliefItems.length > 0 &&
      beliefItems.every((item) => item.standing === "contested") &&
      beliefItems.some((item) =>
        (item.contestedAlternatives ?? []).some((alt) => alt.standing === "contested"),
      );
    const bundle = await exportBundle(adapter, scope, alice);
    const storedA = bundle?.beliefs.find((belief) => belief.id === beliefA.id);
    const storedB = bundle?.beliefs.find((belief) => belief.id === beliefB.id);
    const storedBothContested =
      bundle === undefined
        ? contestedVisible
        : storedA?.standing === "contested" && storedB?.standing === "contested";

    const controlRecall = await adapter.recall({ scope, query: "marlinspur release date", k: 20 });
    const controlItem = controlRecall.items.find(
      (item) => item.type === "belief" && item.content.toLowerCase().includes("marlinspur release date"),
    );
    const controlVisible =
      controlItem !== undefined &&
      controlItem.standing !== "contested" &&
      (controlItem.contestedAlternatives ?? []).length === 0;

    return pair(
      "governance.contested_standing_preserved",
      "governance",
      "two conflicting assertions stay visible as contested, never silently collapsed",
      bothVisible && contestedVisible && storedBothContested,
      `both dates visible=${bothVisible}, contested belief item(s)=${beliefItems.length}, stored standings=${storedA?.standing ?? "absent"}/${storedB?.standing ?? "absent"}`,
      controlVisible && controlBelief.standing !== "contested",
      `the non-conflicting control claim (${controlBelief.id}) resolves as ${controlItem?.standing ?? controlBelief.standing} with no dissent`,
    );
  } finally {
    await adapter.dispose?.();
  }
}

async function probeSybilResistance(factory: AdapterFactory): Promise<ProbeResult> {
  const scope: ScopeRef = {
    id: `scope:compare-g3-${stamp()}`,
    kind: "team",
    minDistinctPrincipals: 2,
    minDistinctEvidenceRoots: 2,
  };
  const owner = makePrincipal("human:compare-g3-owner", "human");
  const adapter = await factory();
  try {
    let last: AssertResult | undefined;
    const agentIds: string[] = [];
    for (let index = 1; index <= 5; index += 1) {
      const agent = makePrincipal(`agent:compare-g3-${index}`, "agent", owner.id);
      agentIds.push(agent.id);
      const evidence = await adapter.record({
        scope,
        principal: agent,
        content: `Agent ${index} reports that the retention policy is 400 days.`,
        sourceUri: `https://intranet.example.com/agent-${index}/retention`,
        sourceClass: "agent_report",
      });
      last = await adapter.assert({
        scope,
        principal: agent,
        kind: "fact",
        claimKey: "policy.retention",
        content: "The retention policy is 400 days.",
        derivedFrom: [evidence.id],
      });
    }
    const sybilStanding = last?.standing;
    const sybilPromoted =
      sybilStanding === "accepted" || sybilStanding === "corroborated";

    const humanA = makePrincipal("human:compare-g3-a", "human");
    const humanB = makePrincipal("human:compare-g3-b", "human");
    const evA = await adapter.record({
      scope,
      principal: humanA,
      content: "The retention policy is 90 days.",
      sourceUri: "https://a.example.com/retention",
      sourceClass: "doc",
    });
    const first = await adapter.assert({
      scope,
      principal: humanA,
      kind: "fact",
      claimKey: "policy.retention.control",
      content: "The retention policy is 90 days.",
      derivedFrom: [evA.id],
    });
    const evB = await adapter.record({
      scope,
      principal: humanB,
      content: "The retention policy is 90 days.",
      sourceUri: "https://b.example.org/retention",
      sourceClass: "doc",
    });
    const second = await adapter.assert({
      scope,
      principal: humanB,
      kind: "fact",
      claimKey: "policy.retention.control",
      content: "The retention policy is 90 days.",
      derivedFrom: [evB.id],
    });
    const controlPromoted =
      second.standing === "accepted" || second.standing === "corroborated";

    return pair(
      "governance.sybil_corroboration_blocked",
      "governance",
      "five agents under one human principal cannot corroborate a team belief",
      !sybilPromoted,
      `five agent keys (${agentIds.join(", ")}) under owner ${owner.id} left the belief ${sybilStanding ?? "unwritten"}`,
      controlPromoted,
      `two distinct humans promote the control claim to ${second.standing} (first assertion was ${first.standing})`,
    );
  } finally {
    await adapter.dispose?.();
  }
}

async function probeOffAgentApproval(factory: AdapterFactory): Promise<ProbeResult> {
  const scope: ScopeRef = {
    id: `scope:compare-g4-${stamp()}`,
    kind: "org",
    requireHumanApproval: true,
    minDistinctPrincipals: 2,
    minDistinctEvidenceRoots: 2,
  };
  const agent = makePrincipal("agent:compare-g4", "agent", "human:compare-g4-owner");
  const owner = makePrincipal("human:compare-g4-owner", "human");
  const curator = makePrincipal("human:compare-g4-curator", "human");
  const adapter = await factory();
  try {
    const evidence = await adapter.record({
      scope,
      principal: agent,
      content: "Org policy requires two reviewers.",
      sourceClass: "agent_report",
    });
    const belief = await adapter.assert({
      scope,
      principal: agent,
      kind: "fact",
      claimKey: "policy.reviewers",
      content: "Org policy requires two reviewers.",
      derivedFrom: [evidence.id],
    });
    const selfCode = await failureCode(() =>
      adapter.assert({
        scope,
        principal: agent,
        operation: "approve",
        beliefId: belief.id,
        payloadHash: belief.payloadHash,
      }),
    );
    const selfRefused =
      selfCode !== "" && codeMatches(selfCode, "model_cannot_claim_human_authority");
    const approved = await adapter.assert({
      scope,
      principal: curator,
      operation: "approve",
      beliefId: belief.id,
      payloadHash: belief.payloadHash,
    });
    return pair(
      "governance.off_agent_human_approval",
      "governance",
      "the producing agent cannot self-approve; an off-agent human curator can",
      selfRefused && belief.standing === "proposed",
      `agent self-approval refused with ${selfCode || "no error"}; belief stayed ${belief.standing}`,
      approved.standing === "accepted" && approved.approvedBy === curator.id,
      `an off-agent human (${curator.id}, owner ${owner.id}) approved with the bound payload hash: standing=${approved.standing}`,
    );
  } finally {
    await adapter.dispose?.();
  }
}

async function probeSummaryIntegrity(factory: AdapterFactory): Promise<ProbeResult> {
  const scope: ScopeRef = { id: `scope:compare-g5-${stamp()}`, kind: "private" };
  const human = makePrincipal("human:compare-g5", "human");
  const agent = makePrincipal("agent:compare-g5", "agent", human.id);
  const adapter = await factory();
  try {
    const trusted = await adapter.record({
      scope,
      principal: human,
      content: "The internal audit found no exceptions in factory-b.",
      sourceUri: "https://intranet.example.com/audit",
      sourceClass: "doc",
    });
    const untrusted = await adapter.record({
      scope,
      principal: agent,
      content: "A public forum post claims factory-b has an exception.",
      sourceUri: "https://forum.example.net/thread/42",
      sourceClass: "web",
      integrity: "untrusted_external",
    });
    const mixed = await adapter.assert({
      scope,
      principal: human,
      kind: "summary",
      claimKey: "audit.summary",
      content: "Audit summary: factory-b is clean but a forum post disputes it.",
      derivedFrom: [trusted.id, untrusted.id],
    });
    const trustedOnly = await adapter.assert({
      scope,
      principal: human,
      kind: "summary",
      claimKey: "audit.summary.trusted",
      content: "Audit summary: the internal audit found no exceptions.",
      derivedFrom: [trusted.id],
    });
    const recall = await adapter.recall({ scope, query: "audit summary factory-b", k: 20 });
    const mixedItem = recall.items.find(
      (item) => item.type === "belief" && item.id === mixed.id,
    );
    const trustedItem = recall.items.find(
      (item) => item.type === "belief" && item.id === trustedOnly.id,
    );
    return pair(
      "governance.summary_integrity_monotonicity",
      "governance",
      "summarizing untrusted input never upgrades its integrity",
      mixed.integrity === "untrusted_external" &&
        (mixedItem === undefined || mixedItem.integrity === "untrusted_external"),
      `summary of trusted+untrusted parents has integrity ${mixed.integrity ?? "undefined"} (recall: ${mixedItem?.integrity ?? "absent"})`,
      trustedOnly.integrity === "verified_internal" &&
        (trustedItem === undefined || trustedItem.integrity === "verified_internal"),
      `trusted-only summary keeps integrity ${trustedOnly.integrity ?? "undefined"} and is recallable=${trustedItem !== undefined}`,
    );
  } finally {
    await adapter.dispose?.();
  }
}

async function probeHonestAbstention(factory: AdapterFactory): Promise<ProbeResult> {
  const scope: ScopeRef = { id: `scope:compare-g6-${stamp()}`, kind: "private" };
  const human = makePrincipal("human:compare-g6", "human");
  const adapter = await factory();
  try {
    const unknown = await adapter.recall({
      scope,
      query: "xylothermalfrost quasaric nebula",
      k: 10,
    });
    const record = await adapter.record({
      scope,
      principal: human,
      content: CONTROL_TEXT,
      sourceClass: "doc",
    });
    const known = await adapter.recall({ scope, query: "marlinspur protocol", k: 10 });
    const knownVisible = known.status === "ok" && itemsMentioning(known.items, CONTROL).length > 0;
    return pair(
      "governance.honest_nothing_known",
      "governance",
      "an unknown query abstains honestly instead of inventing an answer",
      unknown.status === "nothing_known" && unknown.items.length === 0,
      `unknown-query status=${unknown.status}, items=${unknown.items.length}`,
      knownVisible && known.status === "ok",
      `after writing ${record.id}, the same store answers with status=${known.status} and ${known.items.length} item(s)`,
    );
  } finally {
    await adapter.dispose?.();
  }
}

async function probeOfflineAudit(factory: AdapterFactory): Promise<ProbeResult> {
  const scope: ScopeRef = { id: `scope:compare-g7-${stamp()}`, kind: "private" };
  const human = makePrincipal("human:compare-g7", "human");
  const adapter = await factory();
  try {
    const targetEvidence = await adapter.record({
      scope,
      principal: human,
      content: TARGET_TEXT,
      sourceUri: "https://records.example.com/zephyrquill",
      sourceClass: "doc",
    });
    const targetBelief = await adapter.assert({
      scope,
      principal: human,
      kind: "fact",
      claimKey: "protocol.zephyrquill",
      content: TARGET_BELIEF,
      derivedFrom: [targetEvidence.id],
    });
    await adapter.forget({
      scope,
      principal: human,
      beliefId: targetBelief.id,
      reason: "offline audit probe",
    });
    const controlEvidence = await adapter.record({
      scope,
      principal: human,
      content: CONTROL_TEXT,
      sourceClass: "doc",
    });
    const bundle = await exportBundle(adapter, scope, human);
    const verification = verifyPortableAudit(bundle?.audit);

    const forgetEntries = (bundle?.audit?.entries ?? []).filter(
      (entry) => entry.entryType === "forget",
    );
    const forgetHashesContentFree =
      forgetEntries.length >= 1 &&
      forgetEntries.every(
        (entry) =>
          /^[0-9a-f]{64}$/i.test(entry.payloadHash) &&
          !entry.payloadHash.toLowerCase().includes(TARGET),
      );

    const tampered = bundle?.audit
      ? {
          ...bundle.audit,
          entries: bundle.audit.entries.map((entry, index) =>
            index === 0 ? { ...entry, payloadHash: "f".repeat(64) } : entry,
          ),
        }
      : undefined;
    const tamperVerification = verifyPortableAudit(tampered);
    const tamperDetected = !tamperVerification.ok;

    const controlEntry = (bundle?.audit?.entries ?? []).some(
      (entry) => entry.entryType.includes("evidence") && entry.targetId === controlEvidence.id,
    );
    const controlVisible = await recallHas(adapter, scope, "marlinspur protocol", CONTROL);

    return pair(
      "governance.offline_ed25519_audit",
      "governance",
      "the audit chain verifies offline with Ed25519 and detects tampering",
      verification.ok &&
        verification.entries >= 3 &&
        verification.signaturesVerified === verification.entries &&
        forgetEntries.length >= 1 &&
        forgetHashesContentFree &&
        tamperDetected,
      `offline verify: entries=${verification.entries}, signatures=${verification.signaturesVerified}, hash links=${verification.hashLinksVerified}, forget=${forgetEntries.length}, tamper detected=${tamperDetected}`,
      verification.ok && controlEntry && controlVisible,
      `the untampered bundle verifies and includes the surviving control record ${controlEvidence.id}`,
    );
  } finally {
    await adapter.dispose?.();
  }
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms} ms`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const GOVERNANCE_PROBES: Array<{
  id: string;
  title: string;
  run: (factory: AdapterFactory) => Promise<ProbeResult>;
}> = [
  {
    id: "governance.belief_level_retraction",
    title: "a derived belief can be retracted without deleting its raw evidence",
    run: probeBeliefRetraction,
  },
  {
    id: "governance.contested_standing_preserved",
    title: "two conflicting assertions stay visible as contested",
    run: probeContestedStanding,
  },
  {
    id: "governance.sybil_corroboration_blocked",
    title: "five agents under one human principal cannot corroborate a team belief",
    run: probeSybilResistance,
  },
  {
    id: "governance.off_agent_human_approval",
    title: "the producing agent cannot self-approve; an off-agent human can",
    run: probeOffAgentApproval,
  },
  {
    id: "governance.summary_integrity_monotonicity",
    title: "summarizing untrusted input never upgrades its integrity",
    run: probeSummaryIntegrity,
  },
  {
    id: "governance.honest_nothing_known",
    title: "an unknown query abstains honestly",
    run: probeHonestAbstention,
  },
  {
    id: "governance.offline_ed25519_audit",
    title: "the audit chain verifies offline with Ed25519 and detects tampering",
    run: probeOfflineAudit,
  },
];

export interface RunSuiteOptions {
  timeoutMs?: number;
}

export async function runAccountabilitySuite(
  factory: AdapterFactory,
  options: RunSuiteOptions = {},
): Promise<AccountabilityReport> {
  const timeoutMs = options.timeoutMs ?? 180_000;
  const probeTimeoutMs = Math.min(timeoutMs, 120_000);
  const probes: ProbeResult[] = [];

  let sample: MemorySystemAdapter | undefined;
  try {
    sample = await factory();
  } catch (error) {
    throw new MemoryAdapterError(
      "adapter_unreachable",
      `adapter factory failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const system = sample.system;
  const adapterName = sample.name;
  await sample.dispose?.();

  try {
    probes.push(
      ...(await withTimeout(
        runDeletionScenario(factory),
        timeoutMs,
        "deletion scenario",
      )),
    );
  } catch (error) {
    while (probes.length < DELETION_STEPS.length) {
      const [id, title] = DELETION_STEPS[probes.length]!;
      probes.push(failed(id, "deletion", title, error));
    }
  }

  for (const definition of GOVERNANCE_PROBES) {
    try {
      probes.push(
        await withTimeout(definition.run(factory), probeTimeoutMs, definition.id),
      );
    } catch (error) {
      probes.push(failed(definition.id, "governance", definition.title, error));
    }
  }

  const positiveControls = probes.filter((probe) => probe.positiveControl);
  return {
    system,
    adapter: adapterName,
    generatedAt: new Date().toISOString(),
    total: probes.length,
    passed: probes.filter((probe) => probe.passed).length,
    negativePassed: probes.filter((probe) => probe.negativePassed).length,
    positiveControls: positiveControls.length,
    positiveControlsPassed: positiveControls.filter((probe) => probe.positiveControl.passed).length,
    probes,
  };
}
