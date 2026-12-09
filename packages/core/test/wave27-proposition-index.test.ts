/**
 * Wave 27C — proposition-to-evidence propagation (LongMemEval `K = V + fact`,
 * Dense X / PropRAG lift).
 *
 * The behaviours pinned here are the ones that make the lift safe to expose:
 * damped max-plus aggregation over corroborating propositions, strict
 * scope/visibility guards (a retracted, cross-scope or invisible belief can
 * never lift evidence), verbatim quote extraction in belief-score order, and
 * the default exclusion of community summaries (which have their own index).
 */

import { describe, expect, test } from "bun:test";

import { WriteGateway } from "../src/gateway.ts";
import {
  type EvidencePropositionLift,
  type PropositionHit,
  extractQuoteOffsets,
  propagatePropositionsToEvidence,
} from "../src/proposition-index.ts";
import { openDatabase, type DatabaseHandle } from "../src/sqlite.ts";
import type { BeliefKind } from "../src/types.ts";

const SCOPE_A = "scope:wave27-a";
const SCOPE_B = "scope:wave27-b";
const HUMAN = "human:wave27";

interface Fixture {
  db: DatabaseHandle;
  gateway: WriteGateway;
  seq: Map<string, number>;
}

function setup(): Fixture {
  const db = openDatabase(":memory:");
  const gateway = new WriteGateway({ db, now: () => 1_000 });
  gateway.initSchema();
  for (const [id, name] of [
    [SCOPE_A, "wave27-a"],
    [SCOPE_B, "wave27-b"],
  ] as const) {
    gateway.insertScope({
      id,
      name,
      kind: "private",
      minDistinctPrincipals: 1,
      minDistinctEvidenceRoots: 1,
      requireHumanApproval: false,
      createdAt: 1_000,
      createdBy: HUMAN,
    });
  }
  return { db, gateway, seq: new Map() };
}

function nextSeq(fixture: Fixture, scopeId: string): number {
  const value = (fixture.seq.get(scopeId) ?? 0) + 1;
  fixture.seq.set(scopeId, value);
  return value;
}

function addEvidence(
  fixture: Fixture,
  input: {
    id: string;
    content: string;
    scopeId?: string;
    status?: "active" | "retracted";
  },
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
      status: input.status ?? "active",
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
  input: {
    id: string;
    content?: string;
    kind?: BeliefKind;
    quotes?: string[];
    metadata?: Record<string, unknown>;
    malformedMetadata?: string;
    scopeId?: string;
  },
): void {
  const scopeId = input.scopeId ?? SCOPE_A;
  const content = input.content ?? `proposition ${input.id}`;
  const metadata: Record<string, unknown> | undefined = input.malformedMetadata
    ? undefined
    : (input.metadata ?? (input.quotes ? { quotes: input.quotes } : undefined));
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
    ...(metadata ? { metadata } : {}),
  });
  if (input.malformedMetadata) {
    fixture.gateway.run("UPDATE beliefs SET metadata_json = ? WHERE id = ?", [
      input.malformedMetadata,
      input.id,
    ]);
  }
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

describe("propagatePropositionsToEvidence", () => {
  test("lifts a single belief hit onto its parent evidence", () => {
    const fixture = setup();
    addEvidence(fixture, { id: "ev1", content: "Aurora Gateway settles in Frankfurt." });
    addBelief(fixture, { id: "b1", quotes: ["Aurora Gateway settles in Frankfurt"] });
    addDerivation(fixture, "b1", "ev1");

    const lifts = propagatePropositionsToEvidence(fixture.db, {
      scopeId: SCOPE_A,
      beliefHits: hits(["b1", 0.9, "dense"]),
      visibleEvidenceIds: ids("ev1"),
      visibleBeliefIds: ids("b1"),
    });

    expect(lifts).toHaveLength(1);
    const lift = lifts[0]!;
    expect(lift.evidenceId).toBe("ev1");
    expect(lift.score).toBeCloseTo(0.9, 12);
    expect(lift.topBeliefScore).toBeCloseTo(0.9, 12);
    expect(lift.matchedBeliefCount).toBe(1);
    expect(lift.matchedBeliefIds).toEqual(["b1"]);
    expect(lift.matchedQuotes).toEqual(["Aurora Gateway settles in Frankfurt"]);
  });

  test("applies damped max-plus aggregation over corroborating beliefs", () => {
    const fixture = setup();
    addEvidence(fixture, { id: "ev1", content: "Aurora Gateway runbook." });
    for (const beliefId of ["b1", "b2", "b3"]) {
      addBelief(fixture, { id: beliefId });
      addDerivation(fixture, beliefId, "ev1");
    }

    const options = {
      scopeId: SCOPE_A,
      beliefHits: hits(["b1", 0.9, "dense"], ["b2", 0.5, "fts"], ["b3", 0.4, "ppr"]),
      visibleEvidenceIds: ids("ev1"),
      visibleBeliefIds: ids("b1", "b2", "b3"),
    } as const;

    const lifts = propagatePropositionsToEvidence(fixture.db, options);
    const lift = liftFor(lifts, "ev1");
    // 0.9 + 0.25 * (0.5 + 0.4)
    expect(lift.score).toBeCloseTo(1.125, 12);
    expect(lift.topBeliefScore).toBeCloseTo(0.9, 12);
    expect(lift.matchedBeliefCount).toBe(3);
    expect(lift.matchedBeliefIds).toEqual(["b1", "b2", "b3"]);

    // Damping of 0 exposes the raw max; the secondary cap truncates the sum.
    const noDamping = propagatePropositionsToEvidence(fixture.db, { ...options, damping: 0 });
    expect(liftFor(noDamping, "ev1").score).toBeCloseTo(0.9, 12);

    const oneSecondary = propagatePropositionsToEvidence(fixture.db, {
      ...options,
      maxSecondaryContributions: 1,
    });
    expect(liftFor(oneSecondary, "ev1").score).toBeCloseTo(0.9 + 0.125, 12);

    // Never more than the cap, even when more beliefs corroborate.
    const capped = propagatePropositionsToEvidence(fixture.db, {
      ...options,
      maxSecondaryContributions: 0,
    });
    expect(liftFor(capped, "ev1").score).toBeCloseTo(0.9, 12);
  });

  test("combines multi-leg hits with a strictly monotonic bonus and dedupes legs", () => {
    const fixture = setup();
    addEvidence(fixture, { id: "ev1", content: "Aurora Gateway facts." });
    addBelief(fixture, { id: "b1" });
    addDerivation(fixture, "b1", "ev1");

    const multi = propagatePropositionsToEvidence(fixture.db, {
      scopeId: SCOPE_A,
      beliefHits: hits(["b1", 0.6, "dense"], ["b1", 0.5, "fts"], ["b1", 0.4, "ppr"]),
      visibleEvidenceIds: ids("ev1"),
      visibleBeliefIds: ids("b1"),
    });
    const multiLift = liftFor(multi, "ev1");
    // 0.6 + 0.15 * (0.5 + 0.4)
    expect(multiLift.score).toBeCloseTo(0.735, 12);
    expect(multiLift.matchedBeliefCount).toBe(1);

    // Duplicate hits from the same leg use the max, not the sum.
    const deduped = propagatePropositionsToEvidence(fixture.db, {
      scopeId: SCOPE_A,
      beliefHits: hits(["b1", 0.6, "dense"], ["b1", 0.55, "dense"], ["b1", 0.5, "fts"]),
      visibleEvidenceIds: ids("ev1"),
      visibleBeliefIds: ids("b1"),
    });
    expect(liftFor(deduped, "ev1").score).toBeCloseTo(0.6 + 0.075, 12);

    // Each additional finite leg is strictly monotonic in the total.
    const oneLeg = propagatePropositionsToEvidence(fixture.db, {
      scopeId: SCOPE_A,
      beliefHits: hits(["b1", 0.6, "dense"]),
      visibleEvidenceIds: ids("ev1"),
      visibleBeliefIds: ids("b1"),
    });
    const twoLegs = propagatePropositionsToEvidence(fixture.db, {
      scopeId: SCOPE_A,
      beliefHits: hits(["b1", 0.6, "dense"], ["b1", 0.5, "fts"]),
      visibleEvidenceIds: ids("ev1"),
      visibleBeliefIds: ids("b1"),
    });
    expect(liftFor(twoLegs, "ev1").score).toBeGreaterThan(liftFor(oneLeg, "ev1").score);
    expect(Number.isFinite(liftFor(twoLegs, "ev1").score)).toBe(true);
  });

  test("drops non-finite, non-positive and unknown-leg hits", () => {
    const fixture = setup();
    addEvidence(fixture, { id: "ev1", content: "Aurora Gateway facts." });
    addBelief(fixture, { id: "b1" });
    addDerivation(fixture, "b1", "ev1");

    const noisy = [
      { beliefId: "b1", score: Number.NaN, leg: "dense" as const },
      { beliefId: "b1", score: Number.POSITIVE_INFINITY, leg: "fts" as const },
      { beliefId: "b1", score: -0.5, leg: "ppr" as const },
      { beliefId: "b1", score: 0, leg: "dense" as const },
      { beliefId: "b1", score: 0.7, leg: "bogus" as unknown as PropositionHit["leg"] },
    ];
    const lifts = propagatePropositionsToEvidence(fixture.db, {
      scopeId: SCOPE_A,
      beliefHits: noisy,
      visibleEvidenceIds: ids("ev1"),
      visibleBeliefIds: ids("b1"),
    });
    expect(lifts).toEqual([]);

    const valid = propagatePropositionsToEvidence(fixture.db, {
      scopeId: SCOPE_A,
      beliefHits: [
        ...noisy,
        { beliefId: "b1", score: 0.7, leg: "dense" as const },
      ],
      visibleEvidenceIds: ids("ev1"),
      visibleBeliefIds: ids("b1"),
    });
    expect(liftFor(valid, "ev1").score).toBeCloseTo(0.7, 12);
  });

  test("strict visibility: retracted, cross-scope and invisible evidence is never lifted", () => {
    const fixture = setup();
    // ev-hidden exists and has a valid derivation, but the caller excludes it
    // (e.g. it was retracted) — it must not surface.
    addEvidence(fixture, {
      id: "ev-hidden",
      content: "Aurora Gateway retracted claim.",
      status: "retracted",
    });
    addBelief(fixture, { id: "b-hidden-ev" });
    addDerivation(fixture, "b-hidden-ev", "ev-hidden");

    // Cross-scope evidence + belief: both are visible by id, but the rows live
    // in another scope and the derivation scope guard must drop them.
    addEvidence(fixture, {
      id: "ev-cross",
      content: "Aurora Gateway cross scope.",
      scopeId: SCOPE_B,
    });
    addBelief(fixture, { id: "b-cross", scopeId: SCOPE_B });
    addDerivation(fixture, "b-cross", "ev-cross", SCOPE_B);

    // In-scope evidence whose only parent belief is deliberately invisible.
    addEvidence(fixture, { id: "ev-hidden-belief", content: "Aurora Gateway hidden belief." });
    addBelief(fixture, { id: "b-invisible" });
    addDerivation(fixture, "b-invisible", "ev-hidden-belief");

    const lifts = propagatePropositionsToEvidence(fixture.db, {
      scopeId: SCOPE_A,
      beliefHits: hits(
        ["b-hidden-ev", 0.99, "dense"],
        ["b-cross", 0.98, "dense"],
        ["b-invisible", 0.97, "dense"],
      ),
      // ev-hidden is retracted, so the caller's visible set omits it even
      // though the derivations row still exists.
      visibleEvidenceIds: ids("ev-cross", "ev-hidden-belief"),
      visibleBeliefIds: ids("b-hidden-ev", "b-cross"),
    });

    // b-hidden-ev is visible but its evidence is not → no lift.
    // b-cross is visible but scope B → no lift.
    // b-invisible is not visible → no lift.
    expect(lifts).toEqual([]);
  });

  test("a belief row in another scope cannot lift same-scope evidence", () => {
    const fixture = setup();
    addEvidence(fixture, { id: "ev1", content: "Aurora Gateway facts." });
    // Derivation in scope A pointing at a belief whose row lives in scope B.
    addBelief(fixture, { id: "b-foreign", scopeId: SCOPE_B });
    addDerivation(fixture, "b-foreign", "ev1", SCOPE_A);

    const lifts = propagatePropositionsToEvidence(fixture.db, {
      scopeId: SCOPE_A,
      beliefHits: hits(["b-foreign", 0.9, "dense"]),
      visibleEvidenceIds: ids("ev1"),
      visibleBeliefIds: ids("b-foreign"),
    });
    expect(lifts).toEqual([]);
  });

  test("returns the strongest visible evidence first and orders ties by id", () => {
    const fixture = setup();
    addEvidence(fixture, { id: "ev-b", content: "Aurora Gateway b." });
    addEvidence(fixture, { id: "ev-a", content: "Aurora Gateway a." });
    addEvidence(fixture, { id: "ev-strong", content: "Aurora Gateway strong." });
    addBelief(fixture, { id: "b-a" });
    addBelief(fixture, { id: "b-b" });
    addBelief(fixture, { id: "b-strong" });
    addDerivation(fixture, "b-a", "ev-a");
    addDerivation(fixture, "b-b", "ev-b");
    addDerivation(fixture, "b-strong", "ev-strong");

    const lifts = propagatePropositionsToEvidence(fixture.db, {
      scopeId: SCOPE_A,
      beliefHits: hits(["b-a", 0.4, "dense"], ["b-b", 0.4, "dense"], ["b-strong", 0.9, "dense"]),
      visibleEvidenceIds: ids("ev-a", "ev-b", "ev-strong"),
      visibleBeliefIds: ids("b-a", "b-b", "b-strong"),
    });

    expect(lifts.map((lift) => lift.evidenceId)).toEqual(["ev-strong", "ev-a", "ev-b"]);
    expect(lifts[0]!.score).toBeGreaterThan(lifts[1]!.score);
  });

  test("topBeliefsLimit caps how many propositions are inspected", () => {
    const fixture = setup();
    addEvidence(fixture, { id: "ev1", content: "Aurora Gateway facts." });
    for (const beliefId of ["b1", "b2", "b3"]) {
      addBelief(fixture, { id: beliefId });
      addDerivation(fixture, beliefId, "ev1");
    }

    const lifts = propagatePropositionsToEvidence(fixture.db, {
      scopeId: SCOPE_A,
      beliefHits: hits(["b1", 0.9, "dense"], ["b2", 0.5, "dense"], ["b3", 0.4, "dense"]),
      visibleEvidenceIds: ids("ev1"),
      visibleBeliefIds: ids("b1", "b2", "b3"),
      topBeliefsLimit: 1,
    });

    const lift = liftFor(lifts, "ev1");
    expect(lift.matchedBeliefIds).toEqual(["b1"]);
    expect(lift.score).toBeCloseTo(0.9, 12);

    const zero = propagatePropositionsToEvidence(fixture.db, {
      scopeId: SCOPE_A,
      beliefHits: hits(["b1", 0.9, "dense"]),
      visibleEvidenceIds: ids("ev1"),
      visibleBeliefIds: ids("b1"),
      topBeliefsLimit: 0,
    });
    expect(zero).toEqual([]);
  });

  test("collects unique verbatim quotes in belief-score order, capped at six", () => {
    const fixture = setup();
    const content = [
      "The Aurora Gateway stores every settlement in Frankfurt.",
      "Frankfurt operators replay the ledger during drills.",
      "The settlement ledger is append-only.",
    ].join(" ");
    addEvidence(fixture, { id: "ev1", content });
    addBelief(fixture, {
      id: "b-best",
      quotes: [
        "The Aurora Gateway stores every settlement in Frankfurt.",
        "Frankfurt operators replay the ledger during drills.",
        "The settlement ledger is append-only.",
      ],
    });
    addBelief(fixture, {
      id: "b-second",
      // Duplicate of b-best's first quote must not repeat; new quote appended.
      quotes: [
        "The Aurora Gateway stores every settlement in Frankfurt.",
        "operators replay the ledger",
      ],
    });
    addBelief(fixture, { id: "b-third", quotes: ["append-only"] });
    addDerivation(fixture, "b-best", "ev1");
    addDerivation(fixture, "b-second", "ev1");
    addDerivation(fixture, "b-third", "ev1");

    const lifts = propagatePropositionsToEvidence(fixture.db, {
      scopeId: SCOPE_A,
      beliefHits: hits(
        ["b-best", 0.9, "dense"],
        ["b-second", 0.6, "fts"],
        ["b-third", 0.3, "ppr"],
      ),
      visibleEvidenceIds: ids("ev1"),
      visibleBeliefIds: ids("b-best", "b-second", "b-third"),
    });

    const lift = liftFor(lifts, "ev1");
    expect(lift.matchedQuotes).toEqual([
      "The Aurora Gateway stores every settlement in Frankfurt.",
      "Frankfurt operators replay the ledger during drills.",
      "The settlement ledger is append-only.",
      "operators replay the ledger",
      "append-only",
    ]);

    // Six-quote cap: seven unique quotes across two beliefs keep only six.
    addBelief(fixture, {
      id: "b-noisy",
      quotes: ["q1", "q2", "q3", "q4", "q5", "q6", "q7"],
    });
    addEvidence(fixture, { id: "ev2", content: "q1 q2 q3 q4 q5 q6 q7" });
    addDerivation(fixture, "b-noisy", "ev2");
    const capped = propagatePropositionsToEvidence(fixture.db, {
      scopeId: SCOPE_A,
      beliefHits: hits(["b-noisy", 0.8, "dense"]),
      visibleEvidenceIds: ids("ev2"),
      visibleBeliefIds: ids("b-noisy"),
    });
    expect(liftFor(capped, "ev2").matchedQuotes).toHaveLength(6);
  });

  test("tolerates malformed metadata_json without dropping the lift", () => {
    const fixture = setup();
    addEvidence(fixture, { id: "ev1", content: "Aurora Gateway facts." });
    addBelief(fixture, { id: "b-broken", malformedMetadata: "{not json" });
    addBelief(fixture, {
      id: "b-shape",
      metadata: { quotes: "not-an-array" },
    });
    addBelief(fixture, {
      id: "b-mixed",
      metadata: { quotes: ["Aurora Gateway facts.", "", "   ", 42] },
    });
    for (const beliefId of ["b-broken", "b-shape", "b-mixed"]) {
      addDerivation(fixture, beliefId, "ev1");
    }

    const lifts = propagatePropositionsToEvidence(fixture.db, {
      scopeId: SCOPE_A,
      beliefHits: hits(
        ["b-broken", 0.9, "dense"],
        ["b-shape", 0.5, "dense"],
        ["b-mixed", 0.4, "dense"],
      ),
      visibleEvidenceIds: ids("ev1"),
      visibleBeliefIds: ids("b-broken", "b-shape", "b-mixed"),
    });

    const lift = liftFor(lifts, "ev1");
    expect(lift.matchedBeliefCount).toBe(3);
    expect(lift.matchedQuotes).toEqual(["Aurora Gateway facts."]);
  });

  test("community beliefs are excluded by default but can be opted in", () => {
    const fixture = setup();
    addEvidence(fixture, { id: "ev-community", content: "Aurora Gateway cluster summary." });
    addBelief(fixture, {
      id: "b-community",
      kind: "community",
      quotes: ["Aurora Gateway cluster summary."],
    });
    addDerivation(fixture, "b-community", "ev-community");

    addEvidence(fixture, { id: "ev-fact", content: "Aurora Gateway factual claim." });
    addBelief(fixture, {
      id: "b-fact",
      kind: "fact",
      quotes: ["Aurora Gateway factual claim."],
    });
    addDerivation(fixture, "b-fact", "ev-fact");

    const baseOptions = {
      scopeId: SCOPE_A,
      beliefHits: hits(["b-community", 0.99, "dense"], ["b-fact", 0.6, "dense"]),
      visibleEvidenceIds: ids("ev-community", "ev-fact"),
      visibleBeliefIds: ids("b-community", "b-fact"),
    } as const;

    const byDefault = propagatePropositionsToEvidence(fixture.db, baseOptions);
    expect(byDefault.map((lift) => lift.evidenceId)).toEqual(["ev-fact"]);
    expect(byDefault[0]!.matchedQuotes).toEqual(["Aurora Gateway factual claim."]);

    const optedIn = propagatePropositionsToEvidence(fixture.db, {
      ...baseOptions,
      includeCommunityBeliefs: true,
    });
    expect(optedIn.map((lift) => lift.evidenceId)).toEqual(["ev-community", "ev-fact"]);
    expect(liftFor(optedIn, "ev-community").matchedQuotes).toEqual([
      "Aurora Gateway cluster summary.",
    ]);
  });

  test("empty inputs and empty visibility sets short-circuit to no lift", () => {
    const fixture = setup();
    addEvidence(fixture, { id: "ev1", content: "Aurora Gateway facts." });
    addBelief(fixture, { id: "b1" });
    addDerivation(fixture, "b1", "ev1");

    expect(
      propagatePropositionsToEvidence(fixture.db, {
        scopeId: SCOPE_A,
        beliefHits: [],
        visibleEvidenceIds: ids("ev1"),
        visibleBeliefIds: ids("b1"),
      }),
    ).toEqual([]);

    expect(
      propagatePropositionsToEvidence(fixture.db, {
        scopeId: SCOPE_A,
        beliefHits: hits(["b1", 0.9, "dense"]),
        visibleEvidenceIds: new Set<string>(),
        visibleBeliefIds: ids("b1"),
      }),
    ).toEqual([]);

    expect(
      propagatePropositionsToEvidence(fixture.db, {
        scopeId: SCOPE_A,
        beliefHits: hits(["b1", 0.9, "dense"]),
        visibleEvidenceIds: ids("ev1"),
        visibleBeliefIds: new Set<string>(),
      }),
    ).toEqual([]);

    // No derivations at all → nothing to lift.
    expect(
      propagatePropositionsToEvidence(fixture.db, {
        scopeId: SCOPE_A,
        beliefHits: hits(["b-missing", 0.9, "dense"]),
        visibleEvidenceIds: ids("ev1"),
        visibleBeliefIds: ids("b-missing"),
      }),
    ).toEqual([]);
  });

  test("chunks large belief sets across SQL placeholder batches", () => {
    const fixture = setup();
    const beliefIds: string[] = [];
    for (let index = 0; index < 205; index += 1) {
      const beliefId = `b-${String(index).padStart(3, "0")}`;
      beliefIds.push(beliefId);
      addBelief(fixture, { id: beliefId });
    }
    addEvidence(fixture, { id: "ev-hub", content: "Aurora Gateway hub." });
    // Every 5th belief points at the hub; the rest point elsewhere.
    let otherEvidence = 0;
    for (let index = 0; index < beliefIds.length; index += 1) {
      const beliefId = beliefIds[index] as string;
      if (index % 5 === 0) {
        addDerivation(fixture, beliefId, "ev-hub");
      } else {
        const evidenceId = `ev-other-${otherEvidence}`;
        otherEvidence += 1;
        addEvidence(fixture, { id: evidenceId, content: "Aurora Gateway other." });
        addDerivation(fixture, beliefId, evidenceId);
      }
    }

    const lifts = propagatePropositionsToEvidence(fixture.db, {
      scopeId: SCOPE_A,
      beliefHits: beliefIds.map((beliefId) => ({
        beliefId,
        score: 0.5,
        leg: "dense" as const,
      })),
      visibleEvidenceIds: new Set([...fixture.gateway.all<{ id: string }>("SELECT id FROM evidence").map((row) => row.id)]),
      visibleBeliefIds: new Set(beliefIds),
      topBeliefsLimit: 205,
    });

    const hub = liftFor(lifts, "ev-hub");
    // Ties break on beliefId, so the first two secondary contributions are
    // b-000 and b-005.
    expect(hub.matchedBeliefCount).toBe(41);
    expect(hub.score).toBeCloseTo(0.5 + 0.25 * (0.5 + 0.5), 12);
    expect(hub.matchedBeliefIds[0]).toBe("b-000");
    expect(hub.matchedBeliefIds[1]).toBe("b-005");
  });
});

describe("extractQuoteOffsets", () => {
  const CONTENT =
    "The Aurora Gateway stores every settlement in Frankfurt. Frankfurt operators replay the ledger during drills.";

  test("finds exact verbatim spans sorted by start offset", () => {
    const spans = extractQuoteOffsets(CONTENT, [
      "Frankfurt operators replay the ledger",
      "The Aurora Gateway stores every settlement in Frankfurt.",
    ]);
    expect(spans).toHaveLength(2);
    expect(spans[0]).toEqual({
      start: 0,
      end: "The Aurora Gateway stores every settlement in Frankfurt.".length,
      quote: "The Aurora Gateway stores every settlement in Frankfurt.",
    });
    const second = spans[1]!;
    expect(second.start).toBe(CONTENT.indexOf("Frankfurt operators replay the ledger"));
    expect(CONTENT.slice(second.start, second.end)).toBe("Frankfurt operators replay the ledger");
    expect(spans[0]!.start).toBeLessThan(second.start);
  });

  test("falls back to case-insensitive matching when exact case differs", () => {
    const spans = extractQuoteOffsets(CONTENT, ["aurora gateway stores"]);
    expect(spans).toHaveLength(1);
    const span = spans[0]!;
    expect(span.start).toBe(CONTENT.indexOf("Aurora Gateway stores"));
    expect(CONTENT.slice(span.start, span.end)).toBe("Aurora Gateway stores");
  });

  test("keeps exact match when the same quote appears in mixed case elsewhere", () => {
    const content = "aurora appears lowercase. AURORA APPEARS UPPERCASE.";
    const spans = extractQuoteOffsets(content, ["AURORA APPEARS UPPERCASE."]);
    expect(spans).toEqual([
      { start: content.indexOf("AURORA APPEARS UPPERCASE."), end: content.length, quote: "AURORA APPEARS UPPERCASE." },
    ]);
  });

  test("deduplicates overlapping spans and keeps the earlier offset", () => {
    const spans = extractQuoteOffsets("abcdef", ["bcde", "abcd", "cdef"]);
    // abcd [0,4) wins; bcde starts inside it and cdef overlaps it.
    expect(spans).toEqual([{ start: 0, end: 4, quote: "abcd" }]);
  });

  test("adjacent spans are not treated as overlapping", () => {
    expect(extractQuoteOffsets("abcdef", ["abcd", "ef"])).toEqual([
      { start: 0, end: 4, quote: "abcd" },
      { start: 4, end: 6, quote: "ef" },
    ]);
  });

  test("skips blank, duplicate and absent quotes", () => {
    expect(extractQuoteOffsets(CONTENT, ["", "   ", "not in the content", "Frankfurt"]))
      .toEqual([{ start: CONTENT.indexOf("Frankfurt"), end: CONTENT.indexOf("Frankfurt") + 9, quote: "Frankfurt" }]);

    expect(extractQuoteOffsets(CONTENT, ["Aurora", "Aurora"])).toEqual([
      { start: CONTENT.indexOf("Aurora"), end: CONTENT.indexOf("Aurora") + 6, quote: "Aurora" },
    ]);

    expect(extractQuoteOffsets("", ["Aurora"])).toEqual([]);
  });
});
