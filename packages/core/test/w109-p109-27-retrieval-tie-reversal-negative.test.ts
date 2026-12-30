/**
 * Wave 109 p109-27 negative controls — delayed tie reversal at the retrieval
 * consumer boundary.
 *
 * Every retrieval leg/final projection extraction must preserve exact order
 * and deterministic tie order. These tests pin:
 *
 *   N1: fuseCalibratedArms (consumed by engine.ts recallPipeline) ranks equal
 *       scores by id ascending and ignores insertion order. A known-bad fusion
 *       twin that reverses equal-score tie order must be rejected at the
 *       consumer boundary by the full order gate (a score-only oracle is shown
 *       to be non-discriminating).
 *   N2: protectFastHeadOrder (engine.ts fast-head protection) never crosses an
 *       equal-score challenger and never reorders protected items. A known-bad
 *       twin that permits an equal-score crossing reverses the tie order and
 *       must be rejected by the consumer boundary gate.
 *   N3: a public CortexEngine.recall consumer sees one deterministic order for
 *       identical passages independent of insertion order, and the rendered
 *       data fence follows that exact item order.
 *
 * Matched recovery controls run the real seams on the same fixtures and assert
 * the exact canonical order, score preservation, and stricter-vs-equal-score
 * behavior stay green.
 */
import { describe, expect, test } from "bun:test";
import {
  CortexEngine,
  fuseCalibratedArms,
  generateKeypair,
  protectFastHeadOrder,
  type CalibratedArmCandidate,
} from "../src/index.ts";

interface ScoredItem {
  id: string;
  score: number;
}

interface CandidateItem {
  id: string;
}

interface TieOrderVerdict {
  accepted: boolean;
  reason:
    | "ok"
    | "non_monotonic_score"
    | "duplicate_id"
    | "equal_score_tie_reversed"
    | "protected_order_reversed"
    | "equal_score_crossing";
  observed: string[];
  expected: string[];
}

/** Canonical consumer boundary for score-ordered retrieval candidates. */
function consumeScoreOrder(
  items: readonly ScoredItem[],
): TieOrderVerdict {
  const observed = items.map((item) => item.id);
  const seen = new Set<string>();
  for (const item of items) {
    if (seen.has(item.id)) {
      return { accepted: false, reason: "duplicate_id", observed, expected: observed };
    }
    seen.add(item.id);
  }
  for (let index = 1; index < items.length; index += 1) {
    const previous = items[index - 1]!;
    const current = items[index]!;
    if (current.score > previous.score) {
      return {
        accepted: false,
        reason: "non_monotonic_score",
        observed,
        expected: observed,
      };
    }
    if (current.score === previous.score && !(previous.id < current.id)) {
      return {
        accepted: false,
        reason: "equal_score_tie_reversed",
        observed,
        expected: [...observed].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0)),
      };
    }
  }
  return { accepted: true, reason: "ok", observed, expected: observed };
}

/**
 * Known-bad retrieval twin: keeps every score and the descending-score
 * skeleton, but deliberately reverses equal-score tie groups.
 */
function reverseEqualScoreTies(ranked: readonly ScoredItem[]): ScoredItem[] {
  const out = ranked.map((item) => ({ ...item }));
  let start = 0;
  while (start < out.length) {
    let end = start + 1;
    while (end < out.length && out[end]!.score === out[start]!.score) end += 1;
    if (end - start > 1) {
      const reversed = out.slice(start, end).reverse();
      for (let offset = 0; offset < reversed.length; offset += 1) {
        out[start + offset] = reversed[offset]!;
      }
    }
    start = end;
  }
  return out;
}

/** Score-only oracle: only checks descending score, blind to tie order. */
function scoreOnlyOracle(accepted: boolean, items: readonly ScoredItem[]): boolean {
  for (let index = 1; index < items.length; index += 1) {
    if (items[index]!.score > items[index - 1]!.score) return false;
  }
  return accepted;
}

function consumeFastHeadOrder(input: {
  before: readonly CandidateItem[];
  after: readonly CandidateItem[];
  protectedScores: ReadonlyMap<string, number>;
  fullQueryScore: (id: string) => number;
}): TieOrderVerdict {
  const observed = input.after.map((item) => item.id);
  const expected = input.before.map((item) => item.id);
  // Same identities, no duplicates, no drops.
  if (observed.length !== expected.length) {
    return { accepted: false, reason: "protected_order_reversed", observed, expected };
  }
  if (new Set(observed).size !== observed.length) {
    return { accepted: false, reason: "duplicate_id", observed, expected };
  }
  const expectedSet = new Set(expected);
  if (!observed.every((id) => expectedSet.has(id))) {
    return { accepted: false, reason: "protected_order_reversed", observed, expected };
  }
  const indexOf = new Map(input.before.map((item, index) => [item.id, index] as const));
  const afterIndexOf = new Map(observed.map((id, index) => [id, index] as const));
  // Protected items never cross each other.
  const protectedInOrder = expected.filter((id) => input.protectedScores.has(id));
  const protectedAfter = observed.filter((id) => input.protectedScores.has(id));
  if (protectedInOrder.join("|") !== protectedAfter.join("|")) {
    return { accepted: false, reason: "protected_order_reversed", observed, expected };
  }
  // A protected item that moved ahead may only cross strictly lower-scored,
  // non-protected candidates; equal-score order is frozen.
  for (const id of protectedInOrder) {
    const protectedScore = input.protectedScores.get(id)!;
    const beforeIndex = indexOf.get(id)!;
    const afterIndex = afterIndexOf.get(id)!;
    if (afterIndex >= beforeIndex) continue;
    const crossed = expected
      .slice(0, beforeIndex)
      .filter((otherId) => (afterIndexOf.get(otherId) ?? -1) > afterIndex);
    for (const crossedId of crossed) {
      if (input.protectedScores.has(crossedId)) {
        return { accepted: false, reason: "protected_order_reversed", observed, expected };
      }
      const challengerScore = input.fullQueryScore(crossedId);
      if (!Number.isFinite(challengerScore) || challengerScore >= protectedScore) {
        return { accepted: false, reason: "equal_score_crossing", observed, expected };
      }
    }
  }
  return { accepted: true, reason: "ok", observed, expected };
}

/**
 * Known-bad fast-head twin: uses strict `>` instead of `>=`, so a protected
 * item crosses an equal-score challenger and reverses the tie order.
 */
function protectFastHeadOrderBadTwin<T extends { id: string }>(input: {
  order: readonly T[];
  protectedScores: ReadonlyMap<string, number>;
  fullQueryScore: (id: string) => number;
}): T[] {
  const out = [...input.order];
  if (input.protectedScores.size === 0) return out;
  for (let index = 0; index < out.length; index += 1) {
    const candidate = out[index] as T;
    const protectedScore = input.protectedScores.get(candidate.id);
    if (protectedScore === undefined) continue;
    let target = index;
    while (target > 0) {
      const ahead = out[target - 1] as T;
      if (input.protectedScores.has(ahead.id)) break;
      const aheadScore = input.fullQueryScore(ahead.id);
      // Deliberate fault: equal score no longer blocks the crossing.
      if (!Number.isFinite(aheadScore) || aheadScore > protectedScore) break;
      target -= 1;
    }
    if (target === index) continue;
    out.splice(index, 1);
    out.splice(target, 0, candidate);
  }
  return out;
}

describe("p109-27 retrieval tie-reversal negative controls", () => {
  test("N1 known-bad fusion twin reversing equal-score ties is rejected at the consumer boundary", () => {
    const forwardInput: CalibratedArmCandidate[] = [
      { id: "b", denseScore: 0.7, lexicalScore: 0.2, graphScore: 0.1 },
      { id: "a", denseScore: 0.7, lexicalScore: 0.2, graphScore: 0.1 },
      { id: "c", denseScore: 0.7, lexicalScore: 0.2, graphScore: 0.1 },
    ];
    const real = fuseCalibratedArms({ candidates: forwardInput, embedder: undefined });
    const realOrdered = real.ranked.map((row) => ({ id: row.id, score: row.score }));
    expect(realOrdered.map((item) => item.id)).toEqual(["a", "b", "c"]);
    expect(realOrdered[0]!.score).toBeCloseTo(realOrdered[1]!.score, 12);
    expect(realOrdered[1]!.score).toBeCloseTo(realOrdered[2]!.score, 12);

    const realVerdict = consumeScoreOrder(realOrdered);
    expect(realVerdict.accepted).toBe(true);
    expect(realVerdict.reason).toBe("ok");

    const badTwin = reverseEqualScoreTies(realOrdered);
    expect(badTwin.map((item) => item.id)).toEqual(["c", "b", "a"]);
    const badVerdict = consumeScoreOrder(badTwin);
    expect(badVerdict.accepted).toBe(false);
    expect(badVerdict.reason).toBe("equal_score_tie_reversed");

    // A score-only oracle cannot distinguish the reversed tie from the real
    // seam; the full consumer-boundary order gate is what rejects it.
    expect(scoreOnlyOracle(true, realOrdered)).toBe(true);
    expect(scoreOnlyOracle(true, badTwin)).toBe(true);
  });

  test("N2 known-bad fast-head twin crossing an equal-score challenger is rejected", () => {
    const before = [{ id: "equal-challenger" }, { id: "protected-head" }, { id: "tail" }];
    const protectedScores = new Map<string, number>([["protected-head", 0.6]]);
    const scoreById = new Map<string, number>([
      ["equal-challenger", 0.6],
      ["protected-head", 0.6],
      ["tail", 0.4],
    ]);
    const fullQueryScore = (id: string): number => scoreById.get(id) ?? Number.NaN;

    const realAfter = protectFastHeadOrder({
      order: before,
      protectedScores,
      fullQueryScore,
    });
    expect(realAfter.map((item) => item.id)).toEqual([
      "equal-challenger",
      "protected-head",
      "tail",
    ]);
    const realVerdict = consumeFastHeadOrder({
      before,
      after: realAfter,
      protectedScores,
      fullQueryScore,
    });
    expect(realVerdict.accepted).toBe(true);

    const badAfter = protectFastHeadOrderBadTwin({
      order: before,
      protectedScores,
      fullQueryScore,
    });
    expect(badAfter.map((item) => item.id)).toEqual([
      "protected-head",
      "equal-challenger",
      "tail",
    ]);
    const badVerdict = consumeFastHeadOrder({
      before,
      after: badAfter,
      protectedScores,
      fullQueryScore,
    });
    expect(badVerdict.accepted).toBe(false);
    expect(badVerdict.reason).toBe("equal_score_crossing");
    expect(badAfter.map((item) => item.id)).not.toEqual(realAfter.map((item) => item.id));
  });

  test("N3 public CortexEngine.recall consumer observes one deterministic tie order and fence order", async () => {
    const engine = new CortexEngine({ dbPath: ":memory:", now: () => 1_800_000_000_000 });
    try {
      const human = generateKeypair("human:p109-27", "human");
      engine.registerPrincipal(human);
      const scopeId = "scope:p109-27";
      engine.createScope({ id: scopeId, name: "p109-27 recall tie", kind: "private" }, human);
      const content = "zephyr policy route schedule nightly depot blue";
      for (const id of ["ev-b", "ev-a"]) {
        await engine.recordEvidence(
          { scopeId, evidenceId: id, content, sourceUri: `doc://${id}` },
          human,
        );
      }
      const response = await engine.recall({
        scopeId,
        query: content,
        k: 4,
        evidenceOnly: true,
      });
      const ordered = response.items.map((item) => ({ id: item.id, score: item.score }));
      expect(ordered.map((item) => item.id)).toEqual(["ev-a", "ev-b"]);
      expect(consumeScoreOrder(
        // Equal-content recall scores need not be numerically equal (rank RRF),
        // so the consumer boundary checks deterministic id ascending on any
        // equal-score group and the exact expected canonical order below.
        ordered,
      ).accepted).toBe(true);

      // The rendered fence follows the exact item order (consumer boundary).
      const first = response.fencedContext.indexOf("[evidence ev-a");
      const second = response.fencedContext.indexOf("[evidence ev-b");
      expect(first).toBeGreaterThanOrEqual(0);
      expect(second).toBeGreaterThan(first);

      // A known-bad twin of the consumer order that reverses equal-score ties
      // (here proven on an equal-score recall projection) is rejected.
      const equalScoreProjection: ScoredItem[] = [
        { id: "ev-a", score: 0.5 },
        { id: "ev-b", score: 0.5 },
      ];
      const projectedBadTwin = reverseEqualScoreTies(equalScoreProjection);
      expect(projectedBadTwin.map((item) => item.id)).toEqual(["ev-b", "ev-a"]);
      expect(consumeScoreOrder(projectedBadTwin).accepted).toBe(false);
    } finally {
      engine.close();
    }
  });

  test("matched recovery control C1: real fusion preserves id-ascending order under reversed insertion and score tolerance", () => {
    const input: CalibratedArmCandidate[] = [
      { id: "c", denseScore: 0.7, lexicalScore: 0.2 },
      { id: "a", denseScore: 0.7, lexicalScore: 0.2 },
      { id: "b", denseScore: 0.7, lexicalScore: 0.2 },
    ];
    const forward = fuseCalibratedArms({ candidates: input, embedder: undefined });
    const reversed = fuseCalibratedArms({
      candidates: [...input].reverse(),
      embedder: undefined,
    });
    for (const result of [forward, reversed]) {
      const ordered = result.ranked.map((row) => ({ id: row.id, score: row.score }));
      expect(ordered.map((item) => item.id)).toEqual(["a", "b", "c"]);
      expect(result.ranked.map((row) => row.rank)).toEqual([0, 1, 2]);
      expect(consumeScoreOrder(ordered).accepted).toBe(true);
      expect(ordered[0]!.score).toBeCloseTo(ordered[1]!.score ?? 0, 12);
      expect(ordered[1]!.score).toBeCloseTo(ordered[2]!.score ?? 0, 12);
    }
    expect(forward.ranked.map((row) => row.id)).toEqual(
      reversed.ranked.map((row) => row.id),
    );
  });

  test("matched recovery control C2: real fast-head protection yields only to strictly lower scores and keeps protected order", () => {
    const before = [
      { id: "strong-promotion" },
      { id: "equal-challenger" },
      { id: "protected-first" },
      { id: "protected-second" },
      { id: "lower-challenger" },
    ];
    const protectedScores = new Map<string, number>([
      ["protected-first", 0.6],
      ["protected-second", 0.6],
    ]);
    const scoreById = new Map<string, number>([
      ["strong-promotion", 0.9],
      ["equal-challenger", 0.6],
      ["protected-first", 0.6],
      ["protected-second", 0.6],
      ["lower-challenger", 0.2],
    ]);
    const fullQueryScore = (id: string): number => scoreById.get(id) ?? Number.NaN;
    const after = protectFastHeadOrder({
      order: before,
      protectedScores,
      fullQueryScore,
    });
    // Crossing lower = yes; crossing equal = no; protected relative order = same.
    expect(after.map((item) => item.id)).toEqual([
      "strong-promotion",
      "equal-challenger",
      "protected-first",
      "protected-second",
      "lower-challenger",
    ]);
    const verdict = consumeFastHeadOrder({
      before,
      after,
      protectedScores,
      fullQueryScore,
    });
    expect(verdict.accepted).toBe(true);

    const lowerMoveBefore = [
      { id: "lower-challenger" },
      { id: "protected-first" },
      { id: "protected-second" },
    ];
    const lowerMoveAfter = protectFastHeadOrder({
      order: lowerMoveBefore,
      protectedScores,
      fullQueryScore,
    });
    expect(lowerMoveAfter.map((item) => item.id)).toEqual([
      "protected-first",
      "protected-second",
      "lower-challenger",
    ]);
    expect(
      consumeFastHeadOrder({
        before: lowerMoveBefore,
        after: lowerMoveAfter,
        protectedScores,
        fullQueryScore,
      }).accepted,
    ).toBe(true);
  });
});
