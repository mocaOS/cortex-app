/**
 * Wave 32 Slice 32F-4 — conflicts + bi-temporal entity timeline.
 *
 * Pinned contracts:
 *
 *  - a contested claim (two authors, two evidence roots, different values)
 *    surfaces **both** sides with provenance, and `accept_winner` retracts the
 *    loser through `forget()` and promotes the winner through
 *    `approveBelief()` — both signed curator acts on the audit hash chain;
 *  - `retract_both` withdraws every side with the signed reason and leaves
 *    zero open conflicts;
 *  - an already-accepted winner is kept without a redundant approval entry;
 *  - validation is pre-write: a bogus winner, an unknown claim or a too-short
 *    reason never mutates the graph;
 *  - the entity timeline shows evidence, superseded beliefs (with `validAt`,
 *    `recordedAt` and `expiredAt`), and typed relations in chronological order,
 *    and resolves the entity by id, canonical name and alias.
 */

import { describe, expect, test } from "bun:test";

import { generateKeypair } from "../src/crypto.ts";
import { CortexEngine } from "../src/engine.ts";
import {
  getEntityTimeline,
  listScopeConflicts,
  resolveScopeConflict,
} from "../src/conflicts-timeline.ts";
import { CortexError, type PrincipalKeypair } from "../src/types.ts";

const T1 = Date.UTC(2026, 0, 5, 9, 0, 0);
const T2 = Date.UTC(2026, 1, 2, 9, 0, 0);
const T3 = Date.UTC(2026, 2, 3, 9, 0, 0);
const T4 = Date.UTC(2026, 3, 4, 9, 0, 0);

interface Fixture {
  engine: CortexEngine;
  alice: PrincipalKeypair;
  carol: PrincipalKeypair;
  agentBob: PrincipalKeypair;
  agentDan: PrincipalKeypair;
  scopeId: string;
  setClock: (at: number) => void;
}

function setup(scopeName: string): Fixture {
  let clock = T1;
  const engine = new CortexEngine({ now: () => clock });
  const alice = generateKeypair("human:wave32-ct-alice", "human");
  const carol = generateKeypair("human:wave32-ct-carol", "human");
  const agentBob = generateKeypair("agent:wave32-ct-bob", "agent", "machine-bob", alice.principalId);
  const agentDan = generateKeypair("agent:wave32-ct-dan", "agent", "machine-dan", alice.principalId);
  for (const principal of [alice, carol, agentBob, agentDan]) engine.registerPrincipal(principal);
  const scope = engine.createScope({ name: scopeName, kind: "private" }, alice);
  return {
    engine,
    alice,
    carol,
    agentBob,
    agentDan,
    scopeId: scope.id,
    setClock: (at: number) => {
      clock = at;
    },
  };
}

async function expectCortexError(
  run: () => Promise<unknown> | unknown,
  code: string,
): Promise<void> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(CortexError);
    expect((error as CortexError).code).toBe(code);
    return;
  }
  throw new Error(`expected CortexError ${code}, but the call succeeded`);
}

/** Two competing sides of `acme#headcount`, each with one quoted evidence row. */
async function seedContestedClaim(fixture: Fixture) {
  const { engine, scopeId, agentBob, agentDan } = fixture;
  const january = await engine.recordEvidence(
    {
      scopeId,
      content: "Acme's headcount reached 42 employees in January 2026.",
      sourceUri: "https://hr.example.com/january",
    },
    agentBob,
  );
  const sideA = await engine.assertBelief(
    {
      scopeId,
      kind: "fact",
      claimKey: "acme#headcount",
      content: "Acme has 42 employees.",
      derivedFrom: [january.id],
      quotes: ["42 employees"],
    },
    agentBob,
  );
  fixture.setClock(T2);
  const february = await engine.recordEvidence(
    {
      scopeId,
      content: "Acme's headcount reached 57 employees by February 2026.",
      sourceUri: "https://hr.example.com/february",
    },
    agentDan,
  );
  const sideB = await engine.assertBelief(
    {
      scopeId,
      kind: "fact",
      claimKey: "acme#headcount",
      content: "Acme has 57 employees.",
      derivedFrom: [february.id],
      quotes: ["57 employees"],
    },
    agentDan,
  );
  return { january, february, sideA, sideB };
}

describe("listScopeConflicts", () => {
  test("surfaces both sides of a contested claim with full provenance", async () => {
    const fixture = setup("wave32 conflicts provenance");
    const { sideA, sideB, january, february } = await seedContestedClaim(fixture);

    // The engine marks both sides contested the moment they disagree.
    expect(fixture.engine.getBelief(sideA.id)?.standing).toBe("contested");
    expect(fixture.engine.getBelief(sideB.id)?.standing).toBe("contested");

    const groups = listScopeConflicts(fixture.engine, fixture.scopeId);
    expect(groups).toHaveLength(1);
    const group = groups[0]!;
    expect(group.scopeId).toBe(fixture.scopeId);
    expect(group.claimKey).toBe("acme#headcount");
    expect(group.detectedAt).toBe(T2);
    expect(group.candidates.map((candidate) => candidate.beliefId)).toEqual([sideA.id, sideB.id]);

    const [first, second] = group.candidates;
    expect(first).toMatchObject({
      beliefId: sideA.id,
      claimKey: "acme#headcount",
      content: "Acme has 42 employees.",
      standing: "contested",
      kind: "fact",
      assertedBy: fixture.agentBob.principalId,
      recordedAt: T1,
    });
    expect(first?.quotes).toEqual([{ evidenceId: january.id, quote: "42 employees" }]);
    expect(first?.derivedFrom).toEqual([january.id]);

    expect(second).toMatchObject({
      beliefId: sideB.id,
      assertedBy: fixture.agentDan.principalId,
      recordedAt: T2,
    });
    expect(second?.quotes).toEqual([{ evidenceId: february.id, quote: "57 employees" }]);
    expect(second?.derivedFrom).toEqual([february.id]);

    // Deterministic: same graph, byte-identical output.
    expect(listScopeConflicts(fixture.engine, fixture.scopeId)).toEqual(groups);
  });

  test("returns nothing for a corroborated claim and throws on an unknown scope", async () => {
    const fixture = setup("wave32 conflicts quiet");
    const { engine, scopeId, agentBob, agentDan } = fixture;
    const evidence = await engine.recordEvidence(
      { scopeId, content: "The office is in Zurich.", sourceUri: "https://wiki.example.com/hq" },
      agentBob,
    );
    await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "acme#hq",
        content: "Acme is headquartered in Zurich.",
        derivedFrom: [evidence.id],
      },
      agentBob,
    );
    await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "acme#hq",
        content: "Acme is headquartered in Zurich.",
        derivedFrom: [evidence.id],
      },
      agentDan,
    );
    expect(listScopeConflicts(engine, scopeId)).toEqual([]);
    expect(() => listScopeConflicts(engine, "sc_does_not_exist")).toThrow(CortexError);
  });
});

describe("resolveScopeConflict — accept_winner", () => {
  test("retracts the loser, approves the winner and leaves zero open conflicts", async () => {
    const fixture = setup("wave32 conflicts accept winner");
    const { engine, scopeId, carol } = fixture;
    const { sideA, sideB } = await seedContestedClaim(fixture);

    const result = await resolveScopeConflict(engine, carol, {
      scopeId,
      claimKey: "acme#headcount",
      action: "accept_winner",
      winnerBeliefId: sideB.id,
      reason: "February payroll export is authoritative.",
    });

    expect(result).toEqual({
      scopeId,
      claimKey: "acme#headcount",
      action: "accept_winner",
      winnerBeliefId: sideB.id,
      retractedBeliefIds: [sideA.id],
      approvedBeliefId: sideB.id,
    });

    expect(engine.getBelief(sideA.id)?.standing).toBe("retracted");
    expect(engine.getBelief(sideA.id)?.expiredAt).toBe(T2);
    expect(engine.getBelief(sideB.id)?.standing).toBe("accepted");
    expect(listScopeConflicts(engine, scopeId)).toEqual([]);

    // The signed reason is what the rejection ledger kept.
    const tombstones = engine.writeGateway.listTombstones(scopeId);
    expect(tombstones.some((tombstone) => tombstone.reason === "February payroll export is authoritative.")).toBe(true);

    // Both acts are on the audit hash chain, signed by the curator.
    expect(engine.verifyAuditChain().ok).toBe(true);
    const entries = engine.writeGateway.auditEntries(scopeId);
    const forgetEntry = entries.find(
      (entry) => entry.entryType === "forget" && entry.targetId === sideA.id,
    );
    expect(forgetEntry?.signedBy).toBe(carol.principalId);
    const approvalEntry = entries.find(
      (entry) => entry.entryType === "belief.approve" && entry.targetId === sideB.id,
    );
    expect(approvalEntry?.signedBy).toBe(carol.principalId);
    expect(approvalEntry?.payloadHash).toBe(engine.getBelief(sideB.id)?.payloadHash);

    // Resolving again finds no live conflict.
    await expectCortexError(
      () =>
        resolveScopeConflict(engine, carol, {
          scopeId,
          claimKey: "acme#headcount",
          action: "retract_both",
          reason: "nothing left to retract",
        }),
      "conflict.not_found",
    );
  });

  test("keeps an already-accepted winner without a redundant approval entry", async () => {
    const fixture = setup("wave32 conflicts already accepted");
    const { engine, scopeId, carol } = fixture;
    const { sideA, sideB } = await seedContestedClaim(fixture);

    const winner = engine.getBelief(sideB.id);
    engine.approveBelief(sideB.id, winner?.payloadHash ?? "", carol);
    expect(engine.getBelief(sideB.id)?.standing).toBe("accepted");
    const approvalsBefore = engine
      .writeGateway.auditEntries(scopeId)
      .filter((entry) => entry.entryType === "belief.approve" && entry.targetId === sideB.id)
      .length;
    expect(approvalsBefore).toBe(1);

    const result = await resolveScopeConflict(engine, carol, {
      scopeId,
      claimKey: "acme#headcount",
      action: "accept_winner",
      winnerBeliefId: sideB.id,
      reason: "Curator already accepted the February figure.",
    });

    expect(result.approvedBeliefId).toBe(sideB.id);
    expect(result.retractedBeliefIds).toEqual([sideA.id]);
    expect(engine.getBelief(sideB.id)?.standing).toBe("accepted");
    expect(engine.getBelief(sideA.id)?.standing).toBe("retracted");
    expect(listScopeConflicts(engine, scopeId)).toEqual([]);
    const approvalsAfter = engine
      .writeGateway.auditEntries(scopeId)
      .filter((entry) => entry.entryType === "belief.approve" && entry.targetId === sideB.id)
      .length;
    expect(approvalsAfter).toBe(approvalsBefore);
    expect(engine.verifyAuditChain().ok).toBe(true);
  });

  test("validates reason, membership and claim before writing anything", async () => {
    const fixture = setup("wave32 conflicts validation");
    const { engine, scopeId, carol } = fixture;
    const { sideA, sideB } = await seedContestedClaim(fixture);
    const auditBefore = engine.writeGateway.auditEntries(scopeId).length;

    await expectCortexError(
      () =>
        resolveScopeConflict(engine, carol, {
          scopeId,
          claimKey: "acme#headcount",
          action: "accept_winner",
          winnerBeliefId: sideB.id,
          reason: "ok",
        }),
      "conflict.invalid_reason",
    );
    await expectCortexError(
      () =>
        resolveScopeConflict(engine, carol, {
          scopeId,
          claimKey: "acme#headcount",
          action: "accept_winner",
          reason: "a long enough reason",
        }),
      "conflict.winner_required",
    );
    await expectCortexError(
      () =>
        resolveScopeConflict(engine, carol, {
          scopeId,
          claimKey: "acme#headcount",
          action: "accept_winner",
          winnerBeliefId: "bl_not_part_of_this_dispute",
          reason: "a long enough reason",
        }),
      "conflict.winner_not_in_conflict",
    );
    await expectCortexError(
      () =>
        resolveScopeConflict(engine, carol, {
          scopeId,
          claimKey: "acme#other",
          action: "retract_both",
          reason: "a long enough reason",
        }),
      "conflict.not_found",
    );
    await expectCortexError(
      () =>
        resolveScopeConflict(engine, carol, {
          scopeId: "sc_does_not_exist",
          claimKey: "acme#headcount",
          action: "retract_both",
          reason: "a long enough reason",
        }),
      "scope.not_found",
    );

    // Nothing moved: both sides still contested, no new audit rows.
    expect(engine.getBelief(sideA.id)?.standing).toBe("contested");
    expect(engine.getBelief(sideB.id)?.standing).toBe("contested");
    expect(engine.writeGateway.auditEntries(scopeId).length).toBe(auditBefore);
  });
});

describe("resolveScopeConflict — retract_both", () => {
  test("withdraws every competing side with the signed reason", async () => {
    const fixture = setup("wave32 conflicts retract both");
    const { engine, scopeId, carol } = fixture;
    const { sideA, sideB } = await seedContestedClaim(fixture);

    const result = await resolveScopeConflict(engine, carol, {
      scopeId,
      claimKey: "acme#headcount",
      action: "retract_both",
      reason: "Neither payroll export can be reproduced.",
    });

    expect(result.action).toBe("retract_both");
    expect(result.winnerBeliefId).toBeUndefined();
    expect(result.approvedBeliefId).toBeUndefined();
    expect([...result.retractedBeliefIds].sort()).toEqual([sideA.id, sideB.id].sort());

    expect(engine.getBelief(sideA.id)?.standing).toBe("retracted");
    expect(engine.getBelief(sideB.id)?.standing).toBe("retracted");
    expect(listScopeConflicts(engine, scopeId)).toEqual([]);

    expect(engine.verifyAuditChain().ok).toBe(true);
    const forgets = engine
      .writeGateway.auditEntries(scopeId)
      .filter((entry) => entry.entryType === "forget");
    expect(forgets.map((entry) => entry.targetId).sort()).toEqual([sideA.id, sideB.id].sort());
    expect(forgets.every((entry) => entry.signedBy === carol.principalId)).toBe(true);
  });
});

describe("getEntityTimeline", () => {
  interface TimelineFixture extends Fixture {
    acmeId: string;
    headcountOldId: string;
    headcountNewId: string;
    hqId: string;
    hostsId: string;
    evidenceIds: string[];
  }

  async function seedTimeline(): Promise<TimelineFixture> {
    const fixture = setup("wave32 entity timeline");
    const { engine, scopeId, agentBob, agentDan } = fixture;

    const january = await engine.recordEvidence(
      {
        scopeId,
        content: "Acme Corporation employed 42 people in January 2026.",
        sourceUri: "https://hr.example.com/acme/january",
      },
      agentBob,
    );
    const first = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "acme corporation#headcount",
        content: "Acme Corporation has 42 employees.",
        derivedFrom: [january.id],
        validAt: T1,
        entities: [{ name: "Acme Corporation", kind: "org" }],
      },
      agentBob,
    );

    fixture.setClock(T2);
    const february = await engine.recordEvidence(
      {
        scopeId,
        content: "Acme Corporation employed 57 people by February 2026.",
        sourceUri: "https://hr.example.com/acme/february",
      },
      agentDan,
    );
    const replacement = await engine.assertBelief(
      {
        scopeId,
        operation: "supersede",
        kind: "fact",
        claimKey: "acme corporation#headcount",
        content: "Acme Corporation has 57 employees.",
        derivedFrom: [february.id],
        quotes: ["57 people"],
        validAt: T2,
        entities: [{ name: "Acme Corporation", kind: "org" }],
      },
      agentDan,
    );

    fixture.setClock(T3);
    const march = await engine.recordEvidence(
      {
        scopeId,
        content: "Acme Corporation is headquartered in Zurich, Switzerland.",
        sourceUri: "https://wiki.example.com/acme/hq",
      },
      agentDan,
    );
    const hq = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "acme corporation#hq",
        content: "Acme Corporation is headquartered in Zurich.",
        derivedFrom: [march.id],
        validAt: T3,
        entities: [
          { name: "Acme Corporation", kind: "org" },
          { name: "Zurich", kind: "city" },
        ],
        relations: [{ from: "Acme Corporation", predicate: "LOCATED_IN", to: "Zurich" }],
      },
      agentBob,
    );

    fixture.setClock(T4);
    const hosts = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "zurich#hosts",
        content: "Zurich hosts Acme Corporation's headquarters.",
        derivedFrom: [march.id],
        validAt: T4,
        entities: [
          { name: "Zurich", kind: "city" },
          { name: "Acme Corporation", kind: "org" },
        ],
        relations: [{ from: "Zurich", predicate: "HOSTS_HQ_OF", to: "Acme Corporation" }],
      },
      agentDan,
    );

    // Alias + evidence-mention registration through the enrichment store.
    const enriched = fixture.engine.enrichmentStore.upsertEnrichedEntity({
      scopeId,
      name: "Acme Corporation",
      kind: "org",
      aliases: ["Acme", "ACME Corp"],
      evidenceIds: [january.id, february.id, march.id],
      modelId: "wave32-timeline-test",
    });

    return {
      ...fixture,
      acmeId: enriched.id,
      headcountOldId: first.id,
      headcountNewId: replacement.id,
      hqId: hq.id,
      hostsId: hosts.id,
      evidenceIds: [january.id, february.id, march.id],
    };
  }

  test("orders evidence, superseded beliefs and typed relations bi-temporally", async () => {
    const fixture = await seedTimeline();
    const { engine, scopeId, acmeId, evidenceIds } = fixture;

    const timeline = getEntityTimeline(engine, scopeId, acmeId);
    expect(timeline.scopeId).toBe(scopeId);
    expect(timeline.entity).toEqual({
      id: acmeId,
      name: "Acme Corporation",
      normalizedName: "acme corporation",
      kind: "org",
      aliases: ["ACME Corp", "Acme"],
    });

    // The superseded assertion is history, so it is absent without opting in.
    expect(timeline.events.some((event) => event.id === fixture.headcountOldId)).toBe(false);

    const [first, second, third, fourth, fifth] = timeline.events;
    expect(first).toMatchObject({ kind: "evidence", id: evidenceIds[0]!, timestamp: T1 });
    expect(first?.sourceUri).toBe("https://hr.example.com/acme/january");
    expect(second).toMatchObject({ kind: "evidence", id: evidenceIds[1]!, timestamp: T2 });
    expect(third).toMatchObject({ kind: "belief", id: fixture.headcountNewId, timestamp: T2 });
    expect(third?.standing).toBe("accepted");
    expect(third?.title).toBe("acme corporation#headcount");
    expect(third?.quotes).toEqual([{ evidenceId: evidenceIds[1]!, quote: "57 people" }]);
    expect(fourth).toMatchObject({ kind: "evidence", id: evidenceIds[2]!, timestamp: T3 });
    expect(fifth).toMatchObject({ kind: "belief", id: fixture.hqId, timestamp: T3 });

    const relations = timeline.events.filter((event) => event.kind === "relation");
    expect(relations).toHaveLength(2);
    expect(relations[0]).toMatchObject({
      predicate: "LOCATED_IN",
      targetEntityName: "Zurich",
      title: "Acme Corporation LOCATED_IN Zurich",
      timestamp: T3,
    });
    expect(relations[1]).toMatchObject({
      predicate: "HOSTS_HQ_OF",
      targetEntityName: "Zurich",
      title: "Zurich HOSTS_HQ_OF Acme Corporation",
      timestamp: T4,
    });

    // Chronological order is the contract, not an accident of insertion.
    const timestamps = timeline.events.map((event) => event.timestamp);
    expect([...timestamps].sort((a, b) => a - b)).toEqual(timestamps);

    // Opting into history exposes the superseded belief with both clocks.
    const history = getEntityTimeline(engine, scopeId, acmeId, { includeRetracted: true });
    const withdrawn = history.events.find((event) => event.id === fixture.headcountOldId);
    expect(withdrawn).toMatchObject({
      kind: "belief",
      standing: "superseded",
      validAt: T1,
      invalidAt: T2,
      recordedAt: T1,
      expiredAt: T2,
      timestamp: T1,
      summary: "Acme Corporation has 42 employees.",
    });
    expect(history.events.length).toBeGreaterThan(timeline.events.length);
    const historyTimestamps = history.events.map((event) => event.timestamp);
    expect([...historyTimestamps].sort((a, b) => a - b)).toEqual(historyTimestamps);
  });

  test("resolves the entity by id, canonical name and alias, and honours limit", async () => {
    const fixture = await seedTimeline();
    const { engine, scopeId, acmeId } = fixture;

    const byId = getEntityTimeline(engine, scopeId, acmeId);
    const byName = getEntityTimeline(engine, scopeId, "Acme Corporation");
    const byAlias = getEntityTimeline(engine, scopeId, "acme");
    const bySpelledAlias = getEntityTimeline(engine, scopeId, "ACME CORP");
    expect(byName.entity).toEqual(byId.entity);
    expect(byName.events).toEqual(byId.events);
    expect(byAlias.entity.id).toBe(acmeId);
    expect(byAlias.events).toEqual(byId.events);
    expect(bySpelledAlias.entity.id).toBe(acmeId);

    const limited = getEntityTimeline(engine, scopeId, acmeId, { limit: 2 });
    expect(limited.events).toEqual(byId.events.slice(0, 2));
    expect(getEntityTimeline(engine, scopeId, acmeId, { limit: 0 }).events).toEqual([]);

    await expectCortexError(
      () => getEntityTimeline(engine, scopeId, "Unknown Holdings"),
      "not_found",
    );
    await expectCortexError(() => getEntityTimeline(engine, "sc_does_not_exist", acmeId), "scope.not_found");
  });

  test("drops quotes whose evidence no longer contains them verbatim", async () => {
    const fixture = setup("wave32 entity timeline quote integrity");
    const { engine, scopeId, agentBob } = fixture;
    const evidence = await engine.recordEvidence(
      {
        scopeId,
        content: "Acme Corporation shipped the Orion release in March 2026.",
        sourceUri: "https://eng.example.com/acme/orion",
      },
      agentBob,
    );
    const belief = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "acme corporation#release",
        content: "Acme Corporation shipped Orion.",
        derivedFrom: [evidence.id],
        quotes: ["shipped the Orion release"],
        entities: [{ name: "Acme Corporation", kind: "org" }],
      },
      agentBob,
    );

    // Register the evidence mention so the evidence row joins the timeline.
    engine.enrichmentStore.upsertEnrichedEntity({
      scopeId,
      name: "Acme Corporation",
      kind: "org",
      evidenceIds: [evidence.id],
      modelId: "wave32-timeline-quote-test",
    });

    const before = getEntityTimeline(engine, scopeId, "Acme Corporation");
    const beliefEvent = before.events.find((event) => event.id === belief.id);
    expect(beliefEvent?.quotes).toEqual([
      { evidenceId: evidence.id, quote: "shipped the Orion release" },
    ]);

    // Crypto-shredding the evidence removes its plaintext; the quote can no
    // longer be verified verbatim, so it is dropped instead of re-attributed.
    engine.forget(
      { scopeId, evidenceId: evidence.id, reason: "source withdrawn under retention" },
      fixture.alice,
    );
    const after = getEntityTimeline(engine, scopeId, "Acme Corporation", {
      includeRetracted: true,
    });
    const shreddedEvent = after.events.find((event) => event.id === evidence.id);
    expect(shreddedEvent?.summary).toBe("(crypto-shredded payload)");
    const withdrawnBeliefEvent = after.events.find((event) => event.id === belief.id);
    expect(withdrawnBeliefEvent?.standing).toBe("retracted");
    expect(withdrawnBeliefEvent?.quotes).toBeUndefined();
  });
});
