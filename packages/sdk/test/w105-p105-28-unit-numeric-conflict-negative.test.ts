/**
 * W105 p105-28 negative controls — Lane 4 contradiction: units, dimensions and
 * overlapping validity intervals.
 *
 * The spec (docs/v2/28-LIVE-CORRECTNESS.md §2.3 and slots line 4) requires:
 *   - equivalent durations ("4 hours" vs "240 minutes") agree cleanly;
 *   - material unit changes ("4 hours" vs "4 days") remain cited dissent, never
 *     merged as agreement;
 *   - incomparable dimensions ("4 hours" vs "400 EUR" or "4 meters") are a gap,
 *     never falsely equal and never falsely contested.
 *
 * Every negative assertion is paired with the 4h/240m recovery control across
 * the same three layers: pure paraphrase predicate, deterministic observation
 * consolidation and sequential engine assertBelief; the 4h/4d contest is also
 * carried through runAnswerSession to prove two distinct cited alternatives.
 */
import { describe, expect, test } from "bun:test";

import {
  CortexEngine,
  consolidateObservationsDeterministic,
  generateKeypair,
  isNearDuplicateParaphrase,
  type BeliefRecord,
  type ObservationCandidate,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";

import { runAnswerSession } from "../src/answer-session.ts";
import { validateCortexAnswer } from "../src/answer-contract.ts";
import type { RecallItem, RecallResponse } from "../src/types.ts";

const SCOPE = "scope:w105-p105-28";
const NOW = Date.UTC(2026, 11, 29, 12, 0, 0);
const T0 = NOW - 3_600_000;
const T1 = NOW + 3_600_000;
const CLAIM_KEY = "atlas_maintenance#duration";
const SUBJECT = "Atlas maintenance";
const ATTRIBUTE = "duration";
const PRINCIPAL = "human:p105-28";
const QUERY = "How long is the Atlas maintenance window?";

const HOURS_4 =
  "Atlas maintenance is scheduled for 4 hours in the primary region.";
const DAYS_4 =
  "Atlas maintenance is scheduled for 4 days in the primary region.";
const MINUTES_240 =
  "Atlas maintenance is scheduled for 240 minutes in the primary region.";
const EUR_400 =
  "Atlas maintenance is scheduled for 400 EUR in the primary region.";
const METERS_4 =
  "Atlas maintenance is scheduled for 4 meters in the primary region.";

function candidate(
  observationId: string,
  value: string,
  evidenceId: string,
  evidenceRootId: string,
): ObservationCandidate {
  return {
    observationId,
    scopeId: SCOPE,
    kind: "observation",
    subject: SUBJECT,
    attribute: ATTRIBUTE,
    value,
    quote: value,
    principalId: PRINCIPAL,
    authority: PRINCIPAL,
    evidenceId,
    evidenceRootId,
    validAt: T0,
    invalidAt: T1,
  };
}

function makeClock(start = NOW) {
  let current = start;
  return {
    now: () => current,
    advance: (ms: number) => {
      current += ms;
    },
  };
}

function setup() {
  const clock = makeClock();
  const engine = new CortexEngine({ now: clock.now });
  const human = generateKeypair("human:w105-p105-28", "human");
  engine.registerPrincipal(human);
  const scope = engine.createScope(
    { name: "w105 p105-28", kind: "private" },
    human,
  );
  return { engine, human, scopeId: scope.id, clock };
}

function beliefRows(
  engine: CortexEngine,
  scopeId: string,
  claimKey: string,
): BeliefRecord[] {
  return engine.listBeliefs(scopeId).filter((belief) => belief.claimKey === claimKey);
}

function evidenceParentIds(engine: CortexEngine, beliefId: string): string[] {
  return engine.db
    .prepare(
      "SELECT parent_id FROM derivations WHERE child_id = ? AND parent_type = 'evidence' ORDER BY parent_id",
    )
    .all<{ parent_id: string }>(beliefId)
    .map((row) => row.parent_id);
}

async function writeBelief(
  engine: CortexEngine,
  human: PrincipalKeypair,
  scopeId: string,
  content: string,
  sourceUri: string,
  validAt = T0,
) {
  const evidence = await engine.recordEvidence(
    { scopeId, content, sourceUri, validAt, invalidAt: T1 },
    human,
  );
  return engine.assertBelief(
    {
      scopeId,
      kind: "fact",
      claimKey: CLAIM_KEY,
      content,
      derivedFrom: [evidence.id],
      validAt,
      invalidAt: T1,
    },
    human,
  );
}

type ContestedSide = {
  evidenceId: string;
  revision: string;
  contentHash: string;
  quote: string;
};

const SIDES: readonly ContestedSide[] = [
  {
    evidenceId: "ev-4h",
    revision: "rev-w105-4h",
    contentHash: "a".repeat(64),
    quote: HOURS_4,
  },
  {
    evidenceId: "ev-4d",
    revision: "rev-w105-4d",
    contentHash: "b".repeat(64),
    quote: DAYS_4,
  },
];

function contestedItem(side: ContestedSide): RecallItem {
  const uri = `file:///maintenance/${side.evidenceId}.md`;
  const locator = {
    kind: "document" as const,
    revision: side.revision,
    sourceUri: uri,
    contentHash: side.contentHash,
  };
  return {
    id: side.evidenceId,
    type: "evidence",
    scopeId: SCOPE,
    score: 1,
    content: side.quote,
    instruction: false,
    contentHash: side.contentHash,
    integrity: "verified_internal",
    recordedAt: NOW - 60_000,
    validAt: T0,
    invalidAt: T1,
    sourceUri: uri,
    standing: "contested",
    locator,
    citations: [
      {
        evidenceId: side.evidenceId,
        contentHash: side.contentHash,
        quote: side.quote,
        quoteDigest: side.contentHash,
        verifiedAt: "2026-12-29T11:59:00Z",
        quoteStatus: "verified",
        sourceUri: uri,
        locator,
      },
    ],
  } as unknown as RecallItem;
}

function recallResponse(items: RecallItem[]): RecallResponse {
  return {
    status: items.length > 0 ? "ok" : "nothing_known",
    items,
    watchDeltas: [],
    fencedContext: "",
    instruction: false,
    stats: {
      scopeId: SCOPE,
      query: QUERY,
      k: 8,
      fts: { candidates: items.length, bestScore: items.length > 0 ? 1 : 0 },
      vector: { candidates: 0, bestScore: 0 },
      ppr: { candidates: 0, bestScore: 0 },
      fusedCandidates: items.length,
      returned: items.length,
      abstained: items.length === 0,
      elapsedMs: 1,
    },
  } as unknown as RecallResponse;
}

// ---------------------------------------------------------------------------
// Counterexample 1: simultaneous 4 hours vs 4 days is contested, never merged.
// ---------------------------------------------------------------------------

describe("p105-28 C1: simultaneous 4 hours vs 4 days must remain contested", () => {
  test("the pure paraphrase predicate vetoes 4 hours vs 4 days symmetrically", () => {
    expect(isNearDuplicateParaphrase(HOURS_4, DAYS_4)).toBe(false);
    expect(isNearDuplicateParaphrase(DAYS_4, HOURS_4)).toBe(false);
  });

  test("consolidation keeps two contested observations with overlapping validity", () => {
    const result = consolidateObservationsDeterministic([
      candidate("obs-4h", HOURS_4, "ev-4h", "root:4h"),
      candidate("obs-4d", DAYS_4, "ev-4d", "root:4d"),
    ]);

    expect(result.observations).toHaveLength(2);
    expect(result.counts.newObservations).toBe(2);
    expect(result.counts.mergedDuplicates).toBe(0);
    expect(result.links).toHaveLength(1);
    expect(result.links[0]?.kind).toBe("contested");
    expect(result.links[0]?.reason).toBe("concurrent-valid-interval");
    expect(result.counts.contestedLinks).toBe(1);
    expect(result.counts.supersedesLinks).toBe(0);
    expect(new Set(result.observations.map((item) => item.id)).size).toBe(2);
    for (const observation of result.observations) {
      expect(observation.standing).toBe("contested");
    }
    expect(
      new Set(
        result.observations.flatMap((item) =>
          item.sources.map((source) => source.evidenceId),
        ),
      ),
    ).toEqual(new Set(["ev-4h", "ev-4d"]));
  });

  test("sequential engine assertBelief mints two contested rows, not one agreement", async () => {
    const { engine, human, scopeId, clock } = setup();
    const first = await writeBelief(
      engine,
      human,
      scopeId,
      HOURS_4,
      "https://a.example.com/4h",
      T0,
    );
    clock.advance(1_000);
    const second = await writeBelief(
      engine,
      human,
      scopeId,
      DAYS_4,
      "https://b.example.org/4d",
      T0,
    );

    expect(second.id).not.toBe(first.id);
    const rows = beliefRows(engine, scopeId, CLAIM_KEY);
    expect(rows).toHaveLength(2);
    expect(engine.getBelief(first.id)?.standing).toBe("contested");
    expect(engine.getBelief(second.id)?.standing).toBe("contested");
    expect(evidenceParentIds(engine, first.id)).toHaveLength(1);
    expect(evidenceParentIds(engine, second.id)).toHaveLength(1);
  });

  test("runAnswerSession yields two distinct cited alternatives for 4 hours vs 4 days", async () => {
    const answer = await runAnswerSession({
      query: QUERY,
      maxTokens: 512,
      now: () => NOW,
      recall: async () => recallResponse(SIDES.map(contestedItem)),
    });

    expect(answer.outcome).toBe("contested");
    expect(answer.stop).toBe("contested");
    expect(answer.outcome).not.toBe("supported");
    expect(validateCortexAnswer(answer)).toEqual({ ok: true, errors: [] });

    const alternatives = answer.alternatives ?? [];
    expect(alternatives).toHaveLength(2);
    const normalized = alternatives.map((alt) =>
      alt.text.trim().replace(/\s+/g, " ").toLowerCase(),
    );
    expect(new Set(normalized).size).toBe(2);
    expect(alternatives.map((alt) => alt.text.trim()).sort()).toEqual(
      [HOURS_4, DAYS_4].sort(),
    );

    const sourceByRef = new Map(answer.sources.map((source) => [source.ref, source]));
    const supportRefs = alternatives.flatMap((alt) => alt.support);
    expect(supportRefs).toHaveLength(2);
    expect(new Set(supportRefs).size).toBe(2);
    const evidenceIds = new Set<string>();
    const quotes = new Set<string>();
    for (const alt of alternatives) {
      expect(alt.support).toHaveLength(1);
      const ref = alt.support[0]!;
      const source = sourceByRef.get(ref);
      expect(source).toBeDefined();
      if (source === undefined) throw new Error(`missing source ${ref}`);
      expect(source.quote).toBe(alt.text.trim());
      expect(source.locator.unit).toBe("utf8_byte");
      expect(source.locator.start).toBe(0);
      expect(source.locator.end).toBe(Buffer.byteLength(source.quote, "utf8"));
      expect(
        Buffer.from(source.quote, "utf8")
          .subarray(source.locator.start, source.locator.end)
          .toString("utf8"),
      ).toBe(source.quote);
      evidenceIds.add(source.evidenceId);
      quotes.add(source.quote);
    }
    expect(evidenceIds).toEqual(new Set(["ev-4h", "ev-4d"]));
    expect(quotes).toEqual(new Set([HOURS_4, DAYS_4]));
  });
});

// ---------------------------------------------------------------------------
// Counterexample 2: incomparable units remain a gap, never equal or contested.
// ---------------------------------------------------------------------------

describe("p105-28 C2: incomparable units remain a gap", () => {
  test("the pure predicate neither equates nor conflates 4 hours with 400 EUR or 4 meters", () => {
    for (const incomparable of [EUR_400, METERS_4]) {
      expect(isNearDuplicateParaphrase(HOURS_4, incomparable)).toBe(false);
      expect(isNearDuplicateParaphrase(incomparable, HOURS_4)).toBe(false);
    }
  });

  test("consolidation leaves 4 hours vs 400 EUR as two unmerged, unlinked observations", () => {
    const result = consolidateObservationsDeterministic([
      candidate("obs-hours", HOURS_4, "ev-4h", "root:hours"),
      candidate("obs-eur", EUR_400, "ev-400eur", "root:eur"),
    ]);

    expect(result.observations).toHaveLength(2);
    expect(result.counts.newObservations).toBe(2);
    expect(result.counts.mergedDuplicates).toBe(0);
    expect(result.links).toHaveLength(0);
    expect(result.counts.contestedLinks).toBe(0);
    expect(result.counts.supersedesLinks).toBe(0);
    for (const observation of result.observations) {
      expect(observation.standing).not.toBe("contested");
      expect(observation.contestedWithObservationIds).toEqual([]);
    }
    expect(
      new Set(
        result.observations.flatMap((item) =>
          item.sources.map((source) => source.evidenceId),
        ),
      ),
    ).toEqual(new Set(["ev-4h", "ev-400eur"]));
  });

  test("consolidation leaves 4 hours vs 4 meters as two unmerged, unlinked observations", () => {
    const result = consolidateObservationsDeterministic([
      candidate("obs-hours", HOURS_4, "ev-4h", "root:hours"),
      candidate("obs-meters", METERS_4, "ev-4m", "root:meters"),
    ]);

    expect(result.observations).toHaveLength(2);
    expect(result.counts.mergedDuplicates).toBe(0);
    expect(result.links).toHaveLength(0);
    expect(result.counts.contestedLinks).toBe(0);
    for (const observation of result.observations) {
      expect(observation.standing).not.toBe("contested");
      expect(observation.contestedWithObservationIds).toEqual([]);
    }
  });
});

// ---------------------------------------------------------------------------
// Counterexample 3 (matched recovery control): 4 hours vs 240 minutes agrees.
// ---------------------------------------------------------------------------

describe("p105-28 C3: matched control 4 hours vs 240 minutes agrees cleanly", () => {
  test("the pure paraphrase predicate equates 4 hours and 240 minutes symmetrically", () => {
    expect(isNearDuplicateParaphrase(HOURS_4, MINUTES_240)).toBe(true);
    expect(isNearDuplicateParaphrase(MINUTES_240, HOURS_4)).toBe(true);
  });

  test("consolidation merges 4 hours and 240 minutes into one non-contested observation", () => {
    const result = consolidateObservationsDeterministic([
      candidate("obs-4h", HOURS_4, "ev-4h", "root:4h"),
      candidate("obs-240m", MINUTES_240, "ev-240m", "root:240m"),
    ]);

    expect(result.observations).toHaveLength(1);
    expect(result.counts.newObservations).toBe(1);
    expect(result.counts.mergedDuplicates).toBe(1);
    expect(result.links).toHaveLength(0);
    expect(result.counts.contestedLinks).toBe(0);
    const observation = result.observations[0]!;
    expect(observation.standing).not.toBe("contested");
    expect(observation.contestedWithObservationIds).toEqual([]);
    expect(observation.sources.map((source) => source.evidenceId).sort()).toEqual([
      "ev-240m",
      "ev-4h",
    ]);
  });

  test("sequential engine assertBelief folds 4 hours and 240 minutes into one row", async () => {
    const { engine, human, scopeId, clock } = setup();
    const first = await writeBelief(
      engine,
      human,
      scopeId,
      HOURS_4,
      "https://a.example.com/4h",
      T0,
    );
    clock.advance(1_000);
    const second = await writeBelief(
      engine,
      human,
      scopeId,
      MINUTES_240,
      "https://b.example.org/240m",
      T0,
    );

    expect(second.id).toBe(first.id);
    const rows = beliefRows(engine, scopeId, CLAIM_KEY);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.standing).not.toBe("contested");
    expect(evidenceParentIds(engine, first.id)).toHaveLength(2);
  });
});
