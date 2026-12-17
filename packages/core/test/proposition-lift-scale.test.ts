/**
 * Wave 42 — proposition lift scale separation.
 *
 * `propagatePropositionsToEvidence` pools per-leg hits, but the downstream
 * calibrated dense consumers rely on a `[0, 1]` cosine scale. These tests pin
 * that:
 *  - raw BM25 FTS scores never leak into `topDenseBeliefScore`,
 *  - every leg is reported separately and `matchedLegs` is sorted/deduped,
 *  - calibrated dense hits are never crowded out of the `topBeliefsLimit`
 *    inspection window by higher-magnitude raw FTS hits,
 *  - out-of-range / non-finite dense scores are clamped to `[0, 1]`.
 */

import { describe, expect, test } from "bun:test";

import { WriteGateway } from "../src/gateway.ts";
import {
  type EvidencePropositionLift,
  type PropositionHit,
  propagatePropositionsToEvidence,
} from "../src/proposition-index.ts";
import { openDatabase, type DatabaseHandle } from "../src/sqlite.ts";
import type { BeliefKind } from "../src/types.ts";

const SCOPE_A = "scope:wave42-a";
const HUMAN = "human:wave42";

interface Fixture {
  db: DatabaseHandle;
  gateway: WriteGateway;
  seq: Map<string, number>;
}

function setup(): Fixture {
  const db = openDatabase(":memory:");
  const gateway = new WriteGateway({ db, now: () => 1_000 });
  gateway.initSchema();
  gateway.insertScope({
    id: SCOPE_A,
    name: "wave42-a",
    kind: "private",
    minDistinctPrincipals: 1,
    minDistinctEvidenceRoots: 1,
    requireHumanApproval: false,
    createdAt: 1_000,
    createdBy: HUMAN,
  });
  return { db, gateway, seq: new Map() };
}

function nextSeq(fixture: Fixture, scopeId: string): number {
  const value = (fixture.seq.get(scopeId) ?? 0) + 1;
  fixture.seq.set(scopeId, value);
  return value;
}

function addEvidence(
  fixture: Fixture,
  input: { id: string; content: string; scopeId?: string },
): void {
  const scopeId = input.scopeId ?? SCOPE_A;
  fixture.gateway.insertEvidence(
    {
      id: input.id,
      scopeId,
      content: input.content,
      contentHash: `hash:${input.id}`,
      sourceUri: `doc://${input.id}`,
      sourceClass: "test",
      recordedBy: HUMAN,
      assertedBy: HUMAN,
      retrievedAt: 1_000,
      recordedAt: 1_000,
      status: "active",
      integrity: "verified_internal",
      embedderId: "test:fts-only",
      dim: 0,
      cryptoShred: false,
      signature: "sig",
      seq: nextSeq(fixture, scopeId),
    },
    input.content,
  );
}

function addBelief(
  fixture: Fixture,
  input: { id: string; content?: string; kind?: BeliefKind; scopeId?: string },
): void {
  const scopeId = input.scopeId ?? SCOPE_A;
  const content = input.content ?? `proposition ${input.id}`;
  fixture.gateway.insertBelief({
    id: input.id,
    scopeId,
    kind: input.kind ?? "fact",
    claimKey: `claim:${input.id}`,
    content,
    contentHash: `hash:${input.id}`,
    normalizedContent: content.toLowerCase(),
    normalizedClaim: content.toLowerCase(),
    integrity: "verified_internal",
    standing: "accepted",
    authorPrincipalId: HUMAN,
    ownerPrincipalId: HUMAN,
    recordedAt: 1_000,
    payloadHash: `payload:${input.id}`,
    signature: "sig",
    seq: nextSeq(fixture, scopeId),
  });
}

function addDerivation(
  fixture: Fixture,
  beliefId: string,
  evidenceId: string,
  scopeId = SCOPE_A,
): void {
  fixture.gateway.insertDerivation({
    childId: beliefId,
    parentType: "evidence",
    parentId: evidenceId,
    edgeStrength: "strict",
    scopeId,
    createdAt: 1_000,
  });
}

function ids(...values: string[]): Set<string> {
  return new Set(values);
}

function hits(...values: Array<[string, number, PropositionHit["leg"]]>): PropositionHit[] {
  return values.map(([beliefId, score, leg]) => ({ beliefId, score, leg }));
}

function liftFor(lifts: EvidencePropositionLift[], evidenceId: string): EvidencePropositionLift {
  const lift = lifts.find((item) => item.evidenceId === evidenceId);
  if (!lift) throw new Error(`no lift for ${evidenceId}`);
  return lift;
}

describe("proposition lift leg-scale separation", () => {
  test("mixed-leg: FTS raw BM25 never leaks into topDenseBeliefScore", () => {
    const fixture = setup();
    addEvidence(fixture, { id: "ev-fts", content: "Aurora Gateway invoice schema." });
    addEvidence(fixture, { id: "ev-dense", content: "Aurora Gateway semantic match." });
    addBelief(fixture, { id: "b-fts" });
    addBelief(fixture, { id: "b-dense" });
    addDerivation(fixture, "b-fts", "ev-fts");
    addDerivation(fixture, "b-dense", "ev-dense");

    const lifts = propagatePropositionsToEvidence(fixture.db, {
      scopeId: SCOPE_A,
      beliefHits: hits(["b-fts", 6.4, "fts"], ["b-dense", 0.85, "dense"]),
      visibleEvidenceIds: ids("ev-fts", "ev-dense"),
      visibleBeliefIds: ids("b-fts", "b-dense"),
    });

    const ftsLift = liftFor(lifts, "ev-fts");
    expect(ftsLift.topDenseBeliefScore).toBe(0);
    expect(ftsLift.topFtsBeliefScore).toBe(6.4);
    expect(ftsLift.topPprBeliefScore).toBe(0);
    expect(ftsLift.matchedLegs).toEqual(["fts"]);
    // Backwards-compatible pooled fields are unchanged.
    expect(ftsLift.topBeliefScore).toBeCloseTo(6.4, 12);
    expect(ftsLift.score).toBeCloseTo(6.4, 12);

    const denseLift = liftFor(lifts, "ev-dense");
    expect(denseLift.topDenseBeliefScore).toBeCloseTo(0.85, 12);
    expect(denseLift.topFtsBeliefScore).toBe(0);
    expect(denseLift.topPprBeliefScore).toBe(0);
    expect(denseLift.matchedLegs).toEqual(["dense"]);
    expect(denseLift.topBeliefScore).toBeCloseTo(0.85, 12);
  });

  test("matchedLegs is sorted and deduplicated per evidence across legs and beliefs", () => {
    const fixture = setup();
    addEvidence(fixture, { id: "ev-multi", content: "Aurora Gateway multi-leg evidence." });
    addBelief(fixture, { id: "b-ppr" });
    addBelief(fixture, { id: "b-dense" });
    addBelief(fixture, { id: "b-fts" });
    addDerivation(fixture, "b-ppr", "ev-multi");
    addDerivation(fixture, "b-dense", "ev-multi");
    addDerivation(fixture, "b-fts", "ev-multi");

    const lifts = propagatePropositionsToEvidence(fixture.db, {
      scopeId: SCOPE_A,
      beliefHits: hits(
        ["b-ppr", 0.3, "ppr"],
        ["b-ppr", 0.2, "ppr"],
        ["b-dense", 0.7, "dense"],
        ["b-fts", 4.2, "fts"],
        ["b-dense", 0.6, "fts"],
      ),
      visibleEvidenceIds: ids("ev-multi"),
      visibleBeliefIds: ids("b-ppr", "b-dense", "b-fts"),
    });

    const lift = liftFor(lifts, "ev-multi");
    expect(lift.matchedLegs).toEqual(["dense", "fts", "ppr"]);
    expect(lift.topDenseBeliefScore).toBeCloseTo(0.7, 12);
    expect(lift.topFtsBeliefScore).toBeCloseTo(4.2, 12);
    expect(lift.topPprBeliefScore).toBeCloseTo(0.3, 12);
  });

  test("anti-crowding: 80 raw FTS hits cannot evict a calibrated dense hit from topBeliefsLimit", () => {
    const fixture = setup();
    const beliefIds: string[] = [];
    for (let index = 0; index < 80; index += 1) {
      const beliefId = `b-fts-${String(index).padStart(2, "0")}`;
      beliefIds.push(beliefId);
      addBelief(fixture, { id: beliefId });
    }
    addBelief(fixture, { id: "b-dense-keep" });

    addEvidence(fixture, { id: "ev-fts", content: "Aurora Gateway lexical evidence." });
    addEvidence(fixture, { id: "ev-dense", content: "Aurora Gateway calibrated evidence." });
    for (const beliefId of beliefIds) addDerivation(fixture, beliefId, "ev-fts");
    addDerivation(fixture, "b-dense-keep", "ev-dense");

    const beliefHits: PropositionHit[] = beliefIds.map((beliefId, index) => ({
      beliefId,
      // Raw BM25 scale: 2.0 .. 5.0, all far above the dense cosine.
      score: 2 + (index * 3) / 79,
      leg: "fts",
    }));
    beliefHits.push({ beliefId: "b-dense-keep", score: 0.92, leg: "dense" });

    const lifts = propagatePropositionsToEvidence(fixture.db, {
      scopeId: SCOPE_A,
      beliefHits,
      visibleEvidenceIds: ids("ev-fts", "ev-dense"),
      visibleBeliefIds: ids(...beliefIds, "b-dense-keep"),
      topBeliefsLimit: 64,
    });

    const denseLift = liftFor(lifts, "ev-dense");
    expect(denseLift.topDenseBeliefScore).toBeCloseTo(0.92, 12);
    expect(denseLift.topFtsBeliefScore).toBe(0);
    expect(denseLift.matchedLegs).toEqual(["dense"]);
    expect(denseLift.matchedBeliefIds).toEqual(["b-dense-keep"]);

    // FTS side still gets its own per-leg window of 64 (not 63 minus dense).
    const ftsLift = liftFor(lifts, "ev-fts");
    expect(ftsLift.matchedBeliefCount).toBe(64);
    expect(ftsLift.matchedLegs).toEqual(["fts"]);
    expect(ftsLift.topDenseBeliefScore).toBe(0);
    expect(ftsLift.topFtsBeliefScore).toBeCloseTo(5, 12);
  });

  test("clamp/NaN safety: out-of-range dense scores clamp to [0, 1] and stay finite", () => {
    const fixture = setup();
    addEvidence(fixture, { id: "ev-clamp", content: "Aurora Gateway clamped evidence." });
    addBelief(fixture, { id: "b-over" });
    addBelief(fixture, { id: "b-nan" });
    addBelief(fixture, { id: "b-neg" });
    addDerivation(fixture, "b-over", "ev-clamp");
    addDerivation(fixture, "b-nan", "ev-clamp");
    addDerivation(fixture, "b-neg", "ev-clamp");

    const lifts = propagatePropositionsToEvidence(fixture.db, {
      scopeId: SCOPE_A,
      beliefHits: [
        { beliefId: "b-over", score: 1.75, leg: "dense" },
        { beliefId: "b-nan", score: Number.NaN, leg: "dense" },
        { beliefId: "b-neg", score: -0.4, leg: "dense" },
        { beliefId: "b-nan", score: Number.POSITIVE_INFINITY, leg: "fts" },
      ],
      visibleEvidenceIds: ids("ev-clamp"),
      visibleBeliefIds: ids("b-over", "b-nan", "b-neg"),
    });

    const lift = liftFor(lifts, "ev-clamp");
    expect(lift.topDenseBeliefScore).toBe(1);
    expect(lift.topFtsBeliefScore).toBe(0);
    expect(lift.topPprBeliefScore).toBe(0);
    expect(lift.matchedLegs).toEqual(["dense"]);
    expect(lift.matchedBeliefCount).toBe(1);
    expect(lift.matchedBeliefIds).toEqual(["b-over"]);
    expect(Number.isFinite(lift.score)).toBe(true);
    expect(Number.isFinite(lift.topBeliefScore)).toBe(true);
    expect(Number.isFinite(lift.topDenseBeliefScore)).toBe(true);
    expect(Number.isFinite(lift.topFtsBeliefScore)).toBe(true);
    expect(Number.isFinite(lift.topPprBeliefScore)).toBe(true);

    // Sub-unit dense score passes through unclamped; only the over-range hit
    // is clamped, and the dense max never exceeds 1.
    addEvidence(fixture, { id: "ev-sub", content: "Aurora Gateway sub-unit evidence." });
    addBelief(fixture, { id: "b-sub" });
    addDerivation(fixture, "b-sub", "ev-sub");
    const subLifts = propagatePropositionsToEvidence(fixture.db, {
      scopeId: SCOPE_A,
      beliefHits: [{ beliefId: "b-sub", score: 0.37, leg: "dense" }],
      visibleEvidenceIds: ids("ev-sub"),
      visibleBeliefIds: ids("b-sub"),
    });
    const subLift = liftFor(subLifts, "ev-sub");
    expect(subLift.topDenseBeliefScore).toBeCloseTo(0.37, 12);
    expect(subLift.matchedLegs).toEqual(["dense"]);
  });
});
