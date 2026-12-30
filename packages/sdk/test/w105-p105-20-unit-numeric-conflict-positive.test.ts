/**
 * W105 p105-20 positive control — Lane 4 contradiction:
 * equivalent quantities agree and non-overlapping effective dates coexist.
 *
 * Independent specification of the required positive behaviour from Spec 28
 * §3.D.3 / slots row "Contradiction":
 *   1. 4 hours and 240 minutes for the same subject/attribute and overlapping
 *      validity are compatible (merged/agreeing, never falsely contested).
 *   2. 4 hours effective on Monday and 4 days effective on a later,
 *      non-overlapping date coexist cleanly with no false simultaneous contest.
 *   3. 1024 MiB and 1 GiB agree (1024 × 1024² B == 1 × 1024³ B).
 *
 * Each positive assertion is exercised through the public predicate,
 * deterministic observation consolidation, the belief graph, and the SDK answer
 * session (no false cited dissent / alternatives). Matched controls keep a
 * genuinely simultaneous 4 hours vs 4 days conflict contested.
 */
import { afterEach, describe, expect, test } from "bun:test";

import {
  CortexEngine,
  consolidateObservationsDeterministic,
  generateKeypair,
  isNearDuplicateParaphrase,
  sha256Hex,
  type BeliefRecord,
  type ObservationCandidate,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";

import { runAnswerSession } from "../src/answer-session.ts";
import { validateCortexAnswer } from "../src/answer-contract.ts";
import type { RecallItem, RecallResponse } from "../src/types.ts";

const SCOPE = "scope:w105-p105-20";
const NOW = Date.UTC(2026, 11, 29, 12, 0, 0);
const T0 = NOW - 3_600_000;
const T1 = NOW + 3_600_000;

// Monday 2026-12-28 and Thursday 2026-12-31: half-open windows, no overlap.
const MONDAY_START = Date.UTC(2026, 11, 28, 0, 0, 0);
const MONDAY_END = Date.UTC(2026, 11, 29, 0, 0, 0);
const THURSDAY_START = Date.UTC(2026, 11, 31, 0, 0, 0);
const THURSDAY_END = Date.UTC(2027, 0, 1, 0, 0, 0);

const SUBJECT = "Atlas maintenance";
const ATTRIBUTE = "duration";
const CLAIM_KEY = "atlas_maintenance#duration";

const DATA_SUBJECT = "archive cache";
const DATA_ATTRIBUTE = "capacity";
const DATA_CLAIM_KEY = "archive_cache#capacity";

const HOURS_4 =
  "Atlas maintenance is scheduled for 4 hours in the primary region.";
const MINUTES_240 =
  "Atlas maintenance is scheduled for 240 minutes in the primary region.";
const DAYS_4 =
  "Atlas maintenance is scheduled for 4 days in the primary region.";
const HOURS_4_MONDAY =
  "Atlas maintenance is scheduled for 4 hours on Monday in the primary region.";
const DAYS_4_THURSDAY =
  "Atlas maintenance is scheduled for 4 days on Thursday in the primary region.";
const MIB_1024 = "The archive cache holds 1024 MiB for the project.";
const GIB_1 = "The archive cache holds 1 GiB for the project.";

const QUERY = "How long is the Atlas maintenance window?";
const DATA_QUERY = "How large is the archive cache?";

type ObservationArgs = {
  observationId: string;
  subject?: string;
  attribute?: string;
  value: string;
  authority: string;
  principalId: string;
  evidenceId: string;
  evidenceRootId: string;
  validAt: number;
  invalidAt: number;
};

function candidate(args: ObservationArgs): ObservationCandidate {
  return {
    observationId: args.observationId,
    scopeId: SCOPE,
    kind: "observation",
    subject: args.subject ?? SUBJECT,
    attribute: args.attribute ?? ATTRIBUTE,
    value: args.value,
    quote: args.value,
    authority: args.authority,
    principalId: args.principalId,
    evidenceId: args.evidenceId,
    evidenceRootId: args.evidenceRootId,
    validAt: args.validAt,
    invalidAt: args.invalidAt,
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

const engines: CortexEngine[] = [];
afterEach(() => {
  for (const engine of engines.splice(0)) {
    try {
      engine.close();
    } catch {
      // already closed
    }
  }
});

function setup() {
  const clock = makeClock();
  const engine = new CortexEngine({ now: clock.now });
  engines.push(engine);
  const human = generateKeypair("human:w105-p105-20", "human");
  engine.registerPrincipal(human);
  const scope = engine.createScope(
    { name: "w105 p105-20 positive", kind: "private" },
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
  claimKey: string,
  content: string,
  sourceUri: string,
  validAt: number,
  invalidAt: number,
) {
  const evidence = await engine.recordEvidence(
    { scopeId, content, sourceUri, validAt, invalidAt },
    human,
  );
  return engine.assertBelief(
    {
      scopeId,
      kind: "fact",
      claimKey,
      content,
      derivedFrom: [evidence.id],
      validAt,
      invalidAt,
    },
    human,
  );
}

function beliefRecallItem(args: {
  id: string;
  evidenceId: string;
  content: string;
  claimKey: string;
  validAt: number;
  invalidAt: number;
  revision: string;
}): RecallItem {
  const uri = `file:///w105-p105-20/${args.evidenceId}.md`;
  const hash = sha256Hex(args.content);
  const locator = {
    kind: "document" as const,
    revision: args.revision,
    sourceUri: uri,
    contentHash: hash,
  };
  return {
    id: args.id,
    type: "belief",
    scopeId: SCOPE,
    score: 1,
    content: args.content,
    instruction: false,
    contentHash: hash,
    integrity: "verified_internal",
    recordedAt: NOW - 120_000,
    validAt: args.validAt,
    invalidAt: args.invalidAt,
    kind: "fact",
    claimKey: args.claimKey,
    standing: "contested",
    sourceUri: uri,
    locator,
    citations: [
      {
        evidenceId: args.evidenceId,
        contentHash: hash,
        quote: args.content,
        quoteDigest: hash,
        verifiedAt: "2026-12-29T11:58:00Z",
        quoteStatus: "verified",
        sourceUri: uri,
        locator,
      },
    ],
  } as unknown as RecallItem;
}

function recallResponse(items: RecallItem[], query: string): RecallResponse {
  return {
    status: items.length > 0 ? "ok" : "nothing_known",
    items,
    watchDeltas: [],
    fencedContext: "",
    instruction: false,
    stats: {
      scopeId: SCOPE,
      query,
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

function assertNoFalseContest(answer: Awaited<ReturnType<typeof runAnswerSession>>): void {
  expect(answer.outcome).not.toBe("contested");
  expect(answer.stop).not.toBe("contested");
  expect(answer.alternatives ?? []).toHaveLength(0);
  expect(validateCortexAnswer(answer)).toEqual({ ok: true, errors: [] });
}

// ---------------------------------------------------------------------------
// 1. Equivalent durations 4 hours == 240 minutes must agree, never contest.
// ---------------------------------------------------------------------------

describe("p105-20 positive: 4 hours and 240 minutes agree", () => {
  test("pure paraphrase predicate equates equivalent durations symmetrically", () => {
    expect(isNearDuplicateParaphrase(HOURS_4, MINUTES_240)).toBe(true);
    expect(isNearDuplicateParaphrase(MINUTES_240, HOURS_4)).toBe(true);
  });

  test("consolidation merges same subject/attribute/overlap candidates into one agreeing observation", () => {
    const result = consolidateObservationsDeterministic([
      candidate({
        observationId: "obs-4h",
        value: HOURS_4,
        authority: "human:p105-20-a",
        principalId: "human:p105-20-a",
        evidenceId: "ev-4h",
        evidenceRootId: "root:4h",
        validAt: T0,
        invalidAt: T1,
      }),
      candidate({
        observationId: "obs-240m",
        value: MINUTES_240,
        authority: "human:p105-20-a",
        principalId: "human:p105-20-a",
        evidenceId: "ev-240m",
        evidenceRootId: "root:240m",
        validAt: T0,
        invalidAt: T1,
      }),
    ]);

    expect(result.observations).toHaveLength(1);
    expect(result.counts.mergedDuplicates).toBe(1);
    expect(result.links.filter((link) => link.kind === "contested")).toHaveLength(0);
    expect(result.counts.contestedLinks).toBe(0);
    const observation = result.observations[0]!;
    expect(observation.standing).not.toBe("contested");
    expect(observation.contestedWithObservationIds).toEqual([]);
    expect(
      observation.sources.map((source) => source.evidenceId).sort(),
    ).toEqual(["ev-240m", "ev-4h"]);
  });

  test("same-author engine assertion folds 4 hours and 240 minutes into one non-contested row", async () => {
    const { engine, human, scopeId, clock } = setup();
    const first = await writeBelief(
      engine,
      human,
      scopeId,
      CLAIM_KEY,
      HOURS_4,
      "https://a.example.com/w105-20/4h",
      T0,
      T1,
    );
    const firstEvidence = evidenceParentIds(engine, first.id);
    clock.advance(1_000);
    const second = await writeBelief(
      engine,
      human,
      scopeId,
      CLAIM_KEY,
      MINUTES_240,
      "https://b.example.com/w105-20/240m",
      T0,
      T1,
    );

    expect(second.id).toBe(first.id);
    const rows = beliefRows(engine, scopeId, CLAIM_KEY);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.standing).not.toBe("contested");
    expect(evidenceParentIds(engine, first.id)).toHaveLength(2);
    expect(
      evidenceParentIds(engine, first.id).some((id) => !firstEvidence.includes(id)),
    ).toBe(true);
  });

  test("answer session suppresses equivalent-duration false dissent", async () => {
    const items = [
      beliefRecallItem({
        id: "belief-4h",
        evidenceId: "ev-4h",
        content: HOURS_4,
        claimKey: CLAIM_KEY,
        validAt: T0,
        invalidAt: T1,
        revision: "rev-w105-20-4h",
      }),
      beliefRecallItem({
        id: "belief-240m",
        evidenceId: "ev-240m",
        content: MINUTES_240,
        claimKey: CLAIM_KEY,
        validAt: T0,
        invalidAt: T1,
        revision: "rev-w105-20-240m",
      }),
    ];
    const answer = await runAnswerSession({
      query: QUERY,
      maxTokens: 512,
      now: () => NOW,
      recall: async () => recallResponse(items, QUERY),
    });
    assertNoFalseContest(answer);
  });
});

// ---------------------------------------------------------------------------
// 2. Non-overlapping effective dates coexist without simultaneous conflict.
// ---------------------------------------------------------------------------

describe("p105-20 positive: different effective dates coexist cleanly", () => {
  test("consolidation leaves Monday 4 hours and Thursday 4 days unmerged and uncontested", () => {
    expect(MONDAY_END).toBeLessThanOrEqual(THURSDAY_START);
    const result = consolidateObservationsDeterministic([
      candidate({
        observationId: "obs-monday-4h",
        value: HOURS_4_MONDAY,
        authority: "human:p105-20-alice",
        principalId: "human:p105-20-alice",
        evidenceId: "ev-monday-4h",
        evidenceRootId: "root:monday",
        validAt: MONDAY_START,
        invalidAt: MONDAY_END,
      }),
      candidate({
        observationId: "obs-thursday-4d",
        value: DAYS_4_THURSDAY,
        authority: "human:p105-20-bob",
        principalId: "human:p105-20-bob",
        evidenceId: "ev-thursday-4d",
        evidenceRootId: "root:thursday",
        validAt: THURSDAY_START,
        invalidAt: THURSDAY_END,
      }),
    ]);

    expect(result.observations).toHaveLength(2);
    expect(result.counts.mergedDuplicates).toBe(0);
    expect(result.links.filter((link) => link.kind === "contested")).toHaveLength(0);
    expect(result.counts.contestedLinks).toBe(0);
    expect(result.counts.supersedesLinks).toBe(0);
    for (const observation of result.observations) {
      expect(observation.standing).not.toBe("contested");
      expect(observation.contestedWithObservationIds).toEqual([]);
    }
    expect(
      new Set(
        result.observations.flatMap((observation) =>
          observation.sources.map((source) => source.evidenceId),
        ),
      ),
    ).toEqual(new Set(["ev-monday-4h", "ev-thursday-4d"]));
  });

  test("engine assertion on a non-overlapping effective date does not mark simultaneous contest", async () => {
    const { engine, human, scopeId, clock } = setup();
    const monday = await writeBelief(
      engine,
      human,
      scopeId,
      CLAIM_KEY,
      HOURS_4_MONDAY,
      "https://a.example.com/w105-20/monday",
      MONDAY_START,
      MONDAY_END,
    );
    clock.advance(1_000);
    const thursday = await writeBelief(
      engine,
      human,
      scopeId,
      CLAIM_KEY,
      DAYS_4_THURSDAY,
      "https://b.example.com/w105-20/thursday",
      THURSDAY_START,
      THURSDAY_END,
    );

    expect(thursday.id).not.toBe(monday.id);
    const rows = beliefRows(engine, scopeId, CLAIM_KEY);
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.standing).not.toBe("contested");
    }
    expect(evidenceParentIds(engine, monday.id)).toHaveLength(1);
    expect(evidenceParentIds(engine, thursday.id)).toHaveLength(1);
  });

  test("answer session suppresses false dissent for non-overlapping effective dates", async () => {
    const items = [
      beliefRecallItem({
        id: "belief-monday-4h",
        evidenceId: "ev-monday-4h",
        content: HOURS_4_MONDAY,
        claimKey: CLAIM_KEY,
        validAt: MONDAY_START,
        invalidAt: MONDAY_END,
        revision: "rev-w105-20-monday",
      }),
      beliefRecallItem({
        id: "belief-thursday-4d",
        evidenceId: "ev-thursday-4d",
        content: DAYS_4_THURSDAY,
        claimKey: CLAIM_KEY,
        validAt: THURSDAY_START,
        invalidAt: THURSDAY_END,
        revision: "rev-w105-20-thursday",
      }),
    ];
    const answer = await runAnswerSession({
      query: QUERY,
      maxTokens: 512,
      now: () => NOW,
      recall: async () => recallResponse(items, QUERY),
    });
    assertNoFalseContest(answer);
  });
});

// ---------------------------------------------------------------------------
// 3. 1024 MiB == 1 GiB (binary data units) must agree.
// ---------------------------------------------------------------------------

describe("p105-20 positive: 1024 MiB and 1 GiB agree", () => {
  test("pure paraphrase predicate equates 1024 MiB and 1 GiB symmetrically", () => {
    expect(1024 * 1024 * 1024).toBe(1024 ** 3);
    expect(isNearDuplicateParaphrase(MIB_1024, GIB_1)).toBe(true);
    expect(isNearDuplicateParaphrase(GIB_1, MIB_1024)).toBe(true);
  });

  test("consolidation merges 1024 MiB and 1 GiB for the same subject/attribute/overlap", () => {
    const result = consolidateObservationsDeterministic([
      candidate({
        observationId: "obs-1024mib",
        subject: DATA_SUBJECT,
        attribute: DATA_ATTRIBUTE,
        value: MIB_1024,
        authority: "human:p105-20-a",
        principalId: "human:p105-20-a",
        evidenceId: "ev-1024mib",
        evidenceRootId: "root:mib",
        validAt: T0,
        invalidAt: T1,
      }),
      candidate({
        observationId: "obs-1gib",
        subject: DATA_SUBJECT,
        attribute: DATA_ATTRIBUTE,
        value: GIB_1,
        authority: "human:p105-20-a",
        principalId: "human:p105-20-a",
        evidenceId: "ev-1gib",
        evidenceRootId: "root:gib",
        validAt: T0,
        invalidAt: T1,
      }),
    ]);

    expect(result.observations).toHaveLength(1);
    expect(result.counts.mergedDuplicates).toBe(1);
    expect(result.links.filter((link) => link.kind === "contested")).toHaveLength(0);
    expect(result.counts.contestedLinks).toBe(0);
    const observation = result.observations[0]!;
    expect(observation.standing).not.toBe("contested");
    expect(observation.contestedWithObservationIds).toEqual([]);
    expect(
      observation.sources.map((source) => source.evidenceId).sort(),
    ).toEqual(["ev-1024mib", "ev-1gib"]);
  });

  test("engine folds 1024 MiB and 1 GiB into one non-contested belief row", async () => {
    const { engine, human, scopeId, clock } = setup();
    const first = await writeBelief(
      engine,
      human,
      scopeId,
      DATA_CLAIM_KEY,
      MIB_1024,
      "https://a.example.com/w105-20/1024mib",
      T0,
      T1,
    );
    clock.advance(1_000);
    const second = await writeBelief(
      engine,
      human,
      scopeId,
      DATA_CLAIM_KEY,
      GIB_1,
      "https://b.example.com/w105-20/1gib",
      T0,
      T1,
    );

    expect(second.id).toBe(first.id);
    const rows = beliefRows(engine, scopeId, DATA_CLAIM_KEY);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.standing).not.toBe("contested");
    expect(evidenceParentIds(engine, first.id)).toHaveLength(2);
  });

  test("answer session suppresses 1024 MiB vs 1 GiB false dissent", async () => {
    const items = [
      beliefRecallItem({
        id: "belief-1024mib",
        evidenceId: "ev-1024mib",
        content: MIB_1024,
        claimKey: DATA_CLAIM_KEY,
        validAt: T0,
        invalidAt: T1,
        revision: "rev-w105-20-1024mib",
      }),
      beliefRecallItem({
        id: "belief-1gib",
        evidenceId: "ev-1gib",
        content: GIB_1,
        claimKey: DATA_CLAIM_KEY,
        validAt: T0,
        invalidAt: T1,
        revision: "rev-w105-20-1gib",
      }),
    ];
    const answer = await runAnswerSession({
      query: DATA_QUERY,
      maxTokens: 512,
      now: () => NOW,
      recall: async () => recallResponse(items, DATA_QUERY),
    });
    assertNoFalseContest(answer);
  });
});

// ---------------------------------------------------------------------------
// Matched control: simultaneous 4 hours vs 4 days stays genuinely contested.
// ---------------------------------------------------------------------------

describe("p105-20 matched control: simultaneous incompatible durations stay contested", () => {
  test("overlapping 4 hours vs 4 days still produces a contested observation link", () => {
    const result = consolidateObservationsDeterministic([
      candidate({
        observationId: "obs-control-4h",
        value: HOURS_4,
        authority: "human:p105-20-control",
        principalId: "human:p105-20-control",
        evidenceId: "ev-control-4h",
        evidenceRootId: "root:control-4h",
        validAt: T0,
        invalidAt: T1,
      }),
      candidate({
        observationId: "obs-control-4d",
        value: DAYS_4,
        authority: "human:p105-20-control",
        principalId: "human:p105-20-control",
        evidenceId: "ev-control-4d",
        evidenceRootId: "root:control-4d",
        validAt: T0,
        invalidAt: T1,
      }),
    ]);

    expect(result.observations).toHaveLength(2);
    expect(result.counts.mergedDuplicates).toBe(0);
    expect(result.counts.contestedLinks).toBe(1);
    expect(result.links[0]?.kind).toBe("contested");
    expect(result.links[0]?.reason).toBe("concurrent-valid-interval");
    for (const observation of result.observations) {
      expect(observation.standing).toBe("contested");
    }
    expect(isNearDuplicateParaphrase(HOURS_4, DAYS_4)).toBe(false);
  });
});
