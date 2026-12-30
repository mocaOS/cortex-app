import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CortexEngine,
  checkActionWithLiveEngine,
  evaluateLivePreActionDecision,
  generateKeypair,
  type HandoffActionEnvelope,
} from "../src/index.ts";

const BASE_NOW = 1_820_000_000_000;
const cleanups: Array<{ engine: CortexEngine; dir: string }> = [];
afterEach(() => {
  for (const { engine, dir } of cleanups.splice(0)) {
    try {
      engine.close();
    } catch {
      // already closed
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

const totalChanges = (engine: CortexEngine): number =>
  Number(
    (engine.db.prepare("SELECT total_changes() AS n").get() as {
      n: number | bigint;
    }).n,
  );

async function setup(options: { now?: () => number; scopeId?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "cortex-w108-l3-"));
  const engine = new CortexEngine({
    dbPath: join(dir, "cortex.db"),
    now: options.now ?? (() => BASE_NOW),
  });
  cleanups.push({ engine, dir });
  const owner = generateKeypair("human:l3-owner", "human");
  const recipient = generateKeypair("agent:l3-worker", "agent");
  engine.registerPrincipal(owner);
  engine.registerPrincipal(recipient);
  const scopeId = engine.createScope(
    {
      id: options.scopeId ?? "scope:l3",
      name: "l3",
      kind: "team",
      minDistinctPrincipals: 1,
      minDistinctEvidenceRoots: 1,
    },
    owner,
  ).id;
  engine.grantContinuity(scopeId, recipient.principalId);
  const seedBelief = async (
    claimKey: string,
    content: string,
    extra: { validAt?: number; invalidAt?: number } = {},
  ) => {
    const evidence = await engine.recordEvidence(
      {
        scopeId,
        content,
        sourceClass: "note",
        sourceUri: `cortex://w108-l3/${claimKey}`,
      },
      owner,
    );
    const belief = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey,
        content,
        derivedFrom: [evidence.id],
        quotes: [content],
        ...extra,
      },
      owner,
    );
    return { evidence, belief };
  };
  return { engine, owner, recipient, scopeId, seedBelief };
}

const envelopeOf = (
  scopeId: string,
  recipientId: string,
  dependencies: HandoffActionEnvelope["dependencies"],
): HandoffActionEnvelope => ({
  handoffId: "handoff:l3",
  taskKey: "task:l3",
  scopeId,
  recipientPrincipalId: recipientId,
  dependencies,
});

describe("Wave 108 lane 3 shared live pre-action revision oracle", () => {
  test("unchanged accepted belief proceeds with binding fingerprint and zero SQLite writes", async () => {
    const { engine, owner, recipient, scopeId, seedBelief } = await setup();
    const { evidence, belief } = await seedBelief(
      "atlas.freeze",
      "Atlas freeze is Monday.",
    );
    const rev = engine.snapshotLivePreActionRevision(scopeId, belief.id, {
      principalId: recipient.principalId,
    });
    expect(typeof rev).toBe("string");
    expect(rev?.startsWith("v1;")).toBe(true);
    expect(rev).toContain(";standing=");
    expect(rev).toContain(";support=");
    expect(rev).toContain(";policy=");
    expect(rev).toContain(";membership=");
    expect(rev).toContain(";validity=");
    expect(rev).toContain(";sources=");
    expect(
      engine.snapshotLivePreActionRevision(scopeId, belief.id, {
        principalId: recipient.principalId,
      }),
    ).toBe(rev);

    const writeBefore = totalChanges(engine);
    const single = evaluateLivePreActionDecision(engine, {
      scopeId,
      decisionId: belief.id,
      seenFingerprint: rev as string,
      evidenceIds: [evidence.id],
      beliefIds: [belief.id],
      principalId: recipient.principalId,
      asOf: BASE_NOW,
    });
    expect(single.status).toBe("valid");
    expect(single.action).toBe("proceed");
    expect(single.changedComponents).toEqual([]);
    expect(single.wroteToStorage).toBe(false);

    // Fingerprint snapshot inferred owner membership; revalidate with the
    // owner as caller to prove unchanged proceed through the engine facade.
    const envelope = envelopeOf(scopeId, owner.principalId, [
      {
        decisionId: belief.id,
        scopeId,
        evidenceIds: [evidence.id],
        beliefIds: [belief.id],
        seenRevision: engine.snapshotLivePreActionRevision(scopeId, belief.id, {
          principalId: owner.principalId,
        }) as string,
      },
    ]);
    const result = engine.revalidateHandoffBeforeAction(
      envelope,
      owner.principalId,
    );
    expect(result.action).toBe("proceed");
    expect(result.canActImmediately).toBe(true);
    expect(result.validDecisionIds).toEqual([belief.id]);
    expect(result.staleDecisionIds).toEqual([]);
    expect(result.wroteToStorage).toBe(false);
    expect(totalChanges(engine)).toBe(writeBefore);
  });

  test("same-text contested flip refreshes only affected decision while sibling proceeds with zero writes", async () => {
    const { engine, owner, recipient, scopeId, seedBelief } = await setup();
    const a = await seedBelief("atlas.freeze", "Atlas freeze is Monday.");
    const b = await seedBelief("sibling.run", "Sibling service runs Friday.");
    const revA = engine.snapshotLivePreActionRevision(scopeId, a.belief.id, {
      principalId: recipient.principalId,
    }) as string;
    const revB = engine.snapshotLivePreActionRevision(scopeId, b.belief.id, {
      principalId: recipient.principalId,
    }) as string;
    const envelope = envelopeOf(scopeId, recipient.principalId, [
      {
        decisionId: a.belief.id,
        scopeId,
        evidenceIds: [a.evidence.id],
        beliefIds: [a.belief.id],
        seenRevision: revA,
      },
      {
        decisionId: b.belief.id,
        scopeId,
        evidenceIds: [b.evidence.id],
        beliefIds: [b.belief.id],
        seenRevision: revB,
      },
    ]);
    expect(checkActionWithLiveEngine(engine, envelope, recipient.principalId).action).toBe(
      "proceed",
    );
    const evContest = await engine.recordEvidence(
      {
        scopeId,
        content: "Atlas freeze moved to Wednesday.",
        sourceClass: "note",
      },
      owner,
    );
    await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "atlas.freeze",
        content: "Atlas freeze moved to Wednesday.",
        derivedFrom: [evContest.id],
        operation: "contest",
      },
      owner,
    );
    const contested = engine.getBelief(a.belief.id);
    expect(contested?.standing).toBe("contested");
    expect(contested?.content).toBe(a.belief.content);
    expect(contested?.contentHash).toBe(a.belief.contentHash);
    expect(contested?.seq).toBe(a.belief.seq);

    const writeBefore = totalChanges(engine);
    const result = engine.revalidateHandoffBeforeAction(
      envelope,
      recipient.principalId,
    );
    expect(result.action).toBe("refresh_affected");
    expect(result.canActImmediately).toBe(false);
    expect(result.staleDecisionIds).toEqual([a.belief.id]);
    expect(result.validDecisionIds).toEqual([b.belief.id]);
    expect(result.wroteToStorage).toBe(false);
    const bindingA = result.bindings?.find((entry) => entry.decisionId === a.belief.id);
    expect(bindingA?.changedComponents).toContain("standing");
    const siblingOnly = checkActionWithLiveEngine(
      engine,
      envelopeOf(scopeId, recipient.principalId, [
        {
          decisionId: b.belief.id,
          scopeId,
          evidenceIds: [b.evidence.id],
          beliefIds: [b.belief.id],
          seenRevision: revB,
        },
      ]),
      recipient.principalId,
    );
    expect(siblingOnly.action).toBe("proceed");
    expect(siblingOnly.validDecisionIds).toEqual([b.belief.id]);
    expect(evaluateLivePreActionDecision(engine, {
      scopeId,
      decisionId: b.belief.id,
      seenFingerprint: revB,
      principalId: recipient.principalId,
    }).action).toBe("proceed");
    expect(totalChanges(engine)).toBe(writeBefore);
  });

  test("expired validity and retracted support refresh affected while sibling proceeds", async () => {
    let now = BASE_NOW;
    const { engine, owner, recipient, scopeId, seedBelief } = await setup({
      now: () => now,
    });
    const expiring = await seedBelief(
      "route.expiring",
      "Temporary route to Blue depot.",
      { validAt: BASE_NOW, invalidAt: BASE_NOW + 60_000 },
    );
    const sibling = await seedBelief(
      "route.sibling",
      "Standing route to Green depot.",
    );
    const revExpiring = engine.snapshotLivePreActionRevision(
      scopeId,
      expiring.belief.id,
      { principalId: recipient.principalId },
    ) as string;
    const revSibling = engine.snapshotLivePreActionRevision(
      scopeId,
      sibling.belief.id,
      { principalId: recipient.principalId },
    ) as string;
    const envelope = envelopeOf(scopeId, recipient.principalId, [
      {
        decisionId: expiring.belief.id,
        scopeId,
        evidenceIds: [expiring.evidence.id],
        beliefIds: [expiring.belief.id],
        seenRevision: revExpiring,
      },
      {
        decisionId: sibling.belief.id,
        scopeId,
        evidenceIds: [sibling.evidence.id],
        beliefIds: [sibling.belief.id],
        seenRevision: revSibling,
      },
    ]);
    expect(engine.revalidateHandoffBeforeAction(envelope, recipient.principalId).action).toBe(
      "proceed",
    );
    now = BASE_NOW + 120_000;
    const writeBefore = totalChanges(engine);
    const expired = engine.revalidateHandoffBeforeAction(
      envelope,
      recipient.principalId,
    );
    expect(expired.action).toBe("refresh_affected");
    expect(expired.staleDecisionIds).toEqual([expiring.belief.id]);
    expect(expired.validDecisionIds).toEqual([sibling.belief.id]);
    expect(totalChanges(engine)).toBe(writeBefore);

    // Retracted supporting evidence on a fresh engine.
    const second = await setup({ scopeId: "scope:l3-retract" });
    const affected = await second.seedBelief(
      "support.affected",
      "Affected route to Blue depot.",
    );
    const bystander = await second.seedBelief(
      "support.sibling",
      "Independent route to Green depot.",
    );
    const secondEnvelope = envelopeOf(second.scopeId, second.recipient.principalId, [
      {
        decisionId: affected.belief.id,
        scopeId: second.scopeId,
        evidenceIds: [affected.evidence.id],
        beliefIds: [affected.belief.id],
        seenRevision: "legacy-seen-before",
      },
      {
        decisionId: bystander.belief.id,
        scopeId: second.scopeId,
        evidenceIds: [bystander.evidence.id],
        beliefIds: [bystander.belief.id],
        seenRevision: "legacy-seen-before",
      },
    ]);
    const legacyProbe = second.engine.revalidateHandoffBeforeAction(
      { ...secondEnvelope, handoffId: "handoff:probe" },
      second.recipient.principalId,
    );
    // Build the real legacy envelope from the probe's currentRevision values.
    const legacyEnvelope = envelopeOf(
      second.scopeId,
      second.recipient.principalId,
      secondEnvelope.dependencies.map((dep) => ({
        ...dep,
        seenRevision:
          legacyProbe.decisions.find((d) => d.decisionId === dep.decisionId)
            ?.currentRevision ?? "missing",
      })),
    );
    expect(
      second.engine.revalidateHandoffBeforeAction(
        legacyEnvelope,
        second.recipient.principalId,
      ).action,
    ).toBe("proceed");
    second.engine.forget(
      {
        scopeId: second.scopeId,
        evidenceId: affected.evidence.id,
        reason: "support retracted before action",
      },
      second.owner,
    );
    const retractBefore = totalChanges(second.engine);
    const retracted = second.engine.revalidateHandoffBeforeAction(
      legacyEnvelope,
      second.recipient.principalId,
    );
    expect(retracted.action).toBe("refresh_affected");
    expect(retracted.staleDecisionIds).toEqual([affected.belief.id]);
    expect(retracted.validDecisionIds).toEqual([bystander.belief.id]);
    expect(
      retracted.decisions.find((d) => d.decisionId === affected.belief.id)
        ?.status,
    ).toBe("support_withdrawn");
    expect(totalChanges(second.engine)).toBe(retractBefore);
  });

  test("changed scope policy refreshes affected scope while untouched sibling scope proceeds", async () => {
    const { engine, owner, recipient, scopeId, seedBelief } = await setup({
      scopeId: "scope:l3-policy",
    });
    const siblingScope = engine.createScope(
      {
        id: "scope:l3-policy-sibling",
        name: "sibling",
        kind: "team",
        minDistinctPrincipals: 1,
        minDistinctEvidenceRoots: 1,
      },
      owner,
    ).id;
    engine.grantContinuity(siblingScope, recipient.principalId);
    const affected = await seedBelief(
      "policy.affected",
      "Policy-bound route to Blue depot.",
    );
    const siblingEvidence = await engine.recordEvidence(
      {
        scopeId: siblingScope,
        content: "Independent route to Green depot.",
        sourceClass: "note",
      },
      owner,
    );
    const siblingBelief = await engine.assertBelief(
      {
        scopeId: siblingScope,
        kind: "fact",
        claimKey: "policy.sibling",
        content: "Independent route to Green depot.",
        derivedFrom: [siblingEvidence.id],
        quotes: ["Independent route to Green depot."],
      },
      owner,
    );
    const legacyRev = `belief:${affected.belief.id}:${affected.belief.seq}:${affected.belief.contentHash}`;
    const siblingRev = `belief:${siblingBelief.id}:${siblingBelief.seq}:${siblingBelief.contentHash}`;
    const affectedEnvelope = envelopeOf(scopeId, recipient.principalId, [
      {
        decisionId: affected.belief.id,
        scopeId,
        evidenceIds: [affected.evidence.id],
        beliefIds: [affected.belief.id],
        seenRevision: legacyRev,
      },
    ]);
    const siblingEnvelope = envelopeOf(siblingScope, recipient.principalId, [
      {
        decisionId: siblingBelief.id,
        scopeId: siblingScope,
        evidenceIds: [siblingEvidence.id],
        beliefIds: [siblingBelief.id],
        seenRevision: siblingRev,
      },
    ]);
    expect(
      engine.revalidateHandoffBeforeAction(affectedEnvelope, recipient.principalId)
        .action,
    ).toBe("proceed");
    expect(
      engine.revalidateHandoffBeforeAction(siblingEnvelope, recipient.principalId)
        .action,
    ).toBe("proceed");
    engine.updateScope(
      scopeId,
      { minDistinctPrincipals: 2, minDistinctEvidenceRoots: 2 },
      owner,
    );
    const writeBefore = totalChanges(engine);
    const changed = engine.revalidateHandoffBeforeAction(
      affectedEnvelope,
      recipient.principalId,
    );
    expect(changed.action).toBe("refresh_affected");
    expect(changed.staleDecisionIds).toEqual([affected.belief.id]);
    expect(changed.validDecisionIds).toEqual([]);
    const siblingResult = engine.revalidateHandoffBeforeAction(
      siblingEnvelope,
      recipient.principalId,
    );
    expect(siblingResult.action).toBe("proceed");
    expect(siblingResult.validDecisionIds).toEqual([siblingBelief.id]);
    expect(totalChanges(engine)).toBe(writeBefore);
  });
});
