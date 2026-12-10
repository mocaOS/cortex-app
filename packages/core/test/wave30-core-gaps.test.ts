/**
 * Wave 30 Slice A — three spec-vs-code gaps closed, each with its negative
 * control.
 *
 *  1. `belief_fts` indexed the body only, while
 *     `docs/v2/03-RETRIEVAL-AND-GRAPH-ENGINE.md:122` specifies
 *     `(claim_key 2, body 1)` for the belief lexical leg. The claim key is now
 *     written into the single indexed FTS column (twice, so BM25's saturating
 *     term frequency approximates the 2:1 weight without a schema change) and
 *     a bounded exact `claim_key` arm ranks key matches above BM25.
 *  2. A point-in-time query (`asOfValid`) could never see the belief that was
 *     valid then: superseded rows were filtered out *before* the temporal
 *     window check. A live query must still hide them.
 *  3. Re-asserting the identical `(scope, claimKey, value, author)` minted a
 *     duplicate belief row even though `docs/v2/02-RECORD-AND-DERIVATION-
 *     MODEL.md:180` (B-1) makes a same-author re-assertion idempotent.
 *
 * Every positive assertion is paired with a control that would fail if the
 * mechanism were inert: cross-scope absence, live-query supersession, a second
 * author's corroboration.
 */

import { describe, expect, test } from "bun:test";

import {
  CortexEngine,
  generateKeypair,
  type PrincipalKeypair,
  type ScopeKind,
} from "../src/index.ts";

const NOW = 1_700_000_000_000;

function makeClock(start = NOW) {
  let current = start;
  return {
    now: () => current,
    advance: (ms: number) => {
      current += ms;
    },
  };
}

interface Fixture {
  engine: CortexEngine;
  human: PrincipalKeypair;
  scopeId: string;
  clock: ReturnType<typeof makeClock>;
}

function setup(kind: ScopeKind = "private"): Fixture {
  const clock = makeClock();
  const engine = new CortexEngine({ now: clock.now });
  const human = generateKeypair("human:wave30", "human");
  engine.registerPrincipal(human);
  const scope = engine.createScope({ name: `wave30 ${kind}`, kind }, human);
  return { engine, human, scopeId: scope.id, clock };
}

function evidenceParentCount(engine: CortexEngine, beliefId: string): number {
  const row = engine.db
    .prepare(
      "SELECT COUNT(*) AS n FROM derivations WHERE child_id = ? AND parent_type = 'evidence'",
    )
    .get<{ n: number }>(beliefId);
  return row?.n ?? 0;
}

function beliefFtsText(engine: CortexEngine, beliefId: string): string | null {
  const row = engine.db
    .prepare("SELECT content FROM belief_fts WHERE id = ?")
    .get<{ content: string }>(beliefId);
  return row?.content ?? null;
}

// ---------------------------------------------------------------------------
// 1. claim_key indexing + the exact claim_key recall arm
// ---------------------------------------------------------------------------

describe("Wave 30 exact claim_key recall", () => {
  test("indexes the claim key beside the body and rebuilds byte-identically", async () => {
    const { engine, human, scopeId } = setup();
    const evidence = await engine.recordEvidence(
      { scopeId, content: "The supplier notice guarantees uptime." },
      human,
    );
    const belief = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "payments.vendor#sla",
        content: "The agreement guarantees 99.9 percent uptime.",
        derivedFrom: [evidence.id],
      },
      human,
    );
    const liveIndexText = beliefFtsText(engine, belief.id);
    expect(liveIndexText).not.toBeNull();
    expect(liveIndexText?.includes("payments.vendor#sla")).toBe(true);
    expect(liveIndexText?.includes("The agreement guarantees 99.9 percent uptime.")).toBe(true);

    await engine.rebuildFromEvidence(scopeId, human);
    // Rebuild equality: the deterministic rebuild must reproduce the live row
    // byte for byte, including the claim-key terms.
    expect(beliefFtsText(engine, belief.id)).toBe(liveIndexText);
  });

  test("finds the belief by its claim key even when the key tokens are absent from the body", async () => {
    const { engine, human, scopeId } = setup();
    const evidence = await engine.recordEvidence(
      { scopeId, content: "The supplier notice guarantees uptime." },
      human,
    );
    const belief = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "payments.vendor#sla",
        content: "The agreement guarantees 99.9 percent uptime.",
        derivedFrom: [evidence.id],
      },
      human,
    );
    // Precondition: the claim-key tokens really are absent from the body, so
    // only the claim-key arm (not BM25 over `content`) can retrieve this row.
    expect(belief.content.toLowerCase().includes("payments")).toBe(false);
    expect(belief.content.toLowerCase().includes("vendor")).toBe(false);
    expect(belief.content.toLowerCase().includes("sla")).toBe(false);

    for (const query of ["payments.vendor#sla", "payments vendor sla"]) {
      const response = await engine.recall({ scopeId, query, k: 5 });
      expect(response.items.some((item) => item.id === belief.id)).toBe(true);
    }

    // Negative control: a query that only shares one claim token still finds
    // it (token match), but an unrelated key does not.
    const unrelated = await engine.recall({ scopeId, query: "invoices warehouse", k: 5 });
    expect(unrelated.items.some((item) => item.id === belief.id)).toBe(false);
  });

  test("the claim_key arm never widens the caller's scope", async () => {
    const { engine, human, scopeId } = setup();
    const otherScope = engine.createScope({ name: "wave30 other tenant", kind: "private" }, human);

    const localEvidence = await engine.recordEvidence(
      { scopeId, content: "The supplier notice guarantees uptime." },
      human,
    );
    const localBelief = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "payments.vendor#sla",
        content: "The agreement guarantees 99.9 percent uptime.",
        derivedFrom: [localEvidence.id],
      },
      human,
    );
    const foreignEvidence = await engine.recordEvidence(
      { scopeId: otherScope.id, content: "The supplier notice guarantees uptime." },
      human,
    );
    const foreignBelief = await engine.assertBelief(
      {
        scopeId: otherScope.id,
        kind: "fact",
        claimKey: "payments.vendor#sla",
        content: "The agreement guarantees 99.9 percent uptime.",
        derivedFrom: [foreignEvidence.id],
      },
      human,
    );

    const response = await engine.recall({ scopeId, query: "payments vendor sla", k: 10 });
    expect(response.items.some((item) => item.id === localBelief.id)).toBe(true);
    expect(response.items.some((item) => item.id === foreignBelief.id)).toBe(false);
    expect(response.items.every((item) => item.scopeId === scopeId)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 2. asOfValid point-in-time recall over superseded beliefs
// ---------------------------------------------------------------------------

describe("Wave 30 asOfValid point-in-time recall", () => {
  test("asOfValid alone returns the belief that was valid then; a live query does not", async () => {
    const { engine, human, scopeId, clock } = setup();
    const marchEvidence = await engine.recordEvidence(
      { scopeId, content: "The vendor SLA was revised in March." },
      human,
    );
    const t1 = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "payments.vendor#sla",
        content: "The vendor SLA is 99.9 percent.",
        derivedFrom: [marchEvidence.id],
        validAt: clock.now(),
      },
      human,
    );
    clock.advance(10_000);
    const juneEvidence = await engine.recordEvidence(
      { scopeId, content: "The vendor SLA was revised in June." },
      human,
    );
    const t2 = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "payments.vendor#sla",
        content: "The vendor SLA is 99.95 percent.",
        derivedFrom: [juneEvidence.id],
        operation: "supersede",
        validAt: clock.now(),
      },
      human,
    );
    expect(engine.getBelief(t1.id)?.standing).toBe("superseded");

    // Point-in-time view of March, WITHOUT includeHistory.
    const historical = await engine.recall({
      scopeId,
      query: "payments vendor sla",
      asOfValid: NOW + 5_000,
      k: 10,
    });
    expect(historical.items.some((item) => item.id === t1.id)).toBe(true);
    expect(historical.items.some((item) => item.id === t2.id)).toBe(false);

    // Live view: only the current value, never the superseded one.
    const live = await engine.recall({ scopeId, query: "payments vendor sla", k: 10 });
    expect(live.items.some((item) => item.id === t2.id)).toBe(true);
    expect(live.items.some((item) => item.id === t1.id)).toBe(false);

    // Control: the superseded row is still reachable when history is asked for.
    const withHistory = await engine.recall({
      scopeId,
      query: "payments vendor sla",
      asOfValid: NOW + 5_000,
      includeHistory: true,
      k: 10,
    });
    expect(withHistory.items.some((item) => item.id === t1.id)).toBe(true);
  });

  test("a retracted belief stays absent from a point-in-time query", async () => {
    const { engine, human, scopeId, clock } = setup();
    const evidence = await engine.recordEvidence(
      { scopeId, content: "The audit cadence memo is retained." },
      human,
    );
    const retracted = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "payments.audit#cadence",
        content: "Audits happen quarterly.",
        derivedFrom: [evidence.id],
        validAt: clock.now(),
      },
      human,
    );
    clock.advance(5_000);
    // Positive control first: while it is live, the same point-in-time query
    // does surface the belief.
    const beforeRetraction = await engine.recall({
      scopeId,
      query: "audits happen quarterly",
      asOfValid: NOW + 2_500,
      k: 10,
    });
    expect(beforeRetraction.items.some((item) => item.id === retracted.id)).toBe(true);
    engine.forget({ beliefId: retracted.id, reason: "audit cadence withdrawn" }, human);

    const historical = await engine.recall({
      scopeId,
      query: "audits happen quarterly",
      asOfValid: NOW + 2_500,
      k: 10,
    });
    expect(historical.items.some((item) => item.id === retracted.id)).toBe(false);
    // History still knows the row; visibility, not retention, is what the
    // temporal window controls.
    expect(engine.getBelief(retracted.id)?.standing).toBe("retracted");
  });

  test("an undated evidence row is not the valid-time view of an earlier instant", async () => {
    const { engine, human, scopeId, clock } = setup();
    clock.advance(10_000);
    const late = await engine.recordEvidence(
      { scopeId, content: "The cobaltquay ledger reconciles monthly." },
      human,
    );
    expect(late.recordedAt).toBe(NOW + 10_000);
    const before = await engine.recall({
      scopeId,
      query: "cobaltquay ledger",
      asOfValid: NOW + 5_000,
      k: 10,
    });
    expect(before.items.some((item) => item.id === late.id)).toBe(false);
    const after = await engine.recall({
      scopeId,
      query: "cobaltquay ledger",
      asOfValid: NOW + 20_000,
      k: 10,
    });
    expect(after.items.some((item) => item.id === late.id)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 3. idempotent belief assertion
// ---------------------------------------------------------------------------

describe("Wave 30 idempotent belief assertion", () => {
  test("a same-author re-assertion adds support without a second memory unit", async () => {
    const { engine, human, scopeId, clock } = setup();
    const firstEvidence = await engine.recordEvidence(
      { scopeId, content: "The vendor SLA is 99.9 percent since Q2.", sourceUri: "https://docs.example.com/a" },
      human,
    );
    clock.advance(1_000);
    const secondEvidence = await engine.recordEvidence(
      { scopeId, content: "The vendor SLA is 99.9 percent per the supplier notice.", sourceUri: "https://wiki.example.org/b" },
      human,
    );
    const first = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "payments.vendor#sla",
        content: "The vendor SLA is 99.9 percent.",
        derivedFrom: [firstEvidence.id],
      },
      human,
    );
    clock.advance(1_000);
    const replay = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "payments.vendor#sla",
        content: "The vendor SLA is 99.9 percent.",
        derivedFrom: [firstEvidence.id, secondEvidence.id],
        quotes: ["The vendor SLA is 99.9 percent since Q2."],
      },
      human,
    );

    expect(replay.id).toBe(first.id);
    const rows = engine
      .listBeliefs(scopeId, true)
      .filter((belief) => belief.claimKey === "payments.vendor#sla");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe(first.id);
    // The new evidence root is attached to the existing row.
    expect(evidenceParentCount(engine, first.id)).toBe(2);
    expect(engine.getBelief(first.id)?.metadata?.quotes).toEqual([
      "The vendor SLA is 99.9 percent since Q2.",
    ]);
  });

  test("a different author of the same value mints its own row and corroborates the team scope", async () => {
    const { engine, human, scopeId } = setup("team");
    const bob = generateKeypair("human:wave30-bob", "human");
    engine.registerPrincipal(bob);
    const aliceEvidence = await engine.recordEvidence(
      { scopeId, content: "The vendor SLA is 99.9 percent since Q2.", sourceUri: "https://docs.example.com/a" },
      human,
    );
    const bobEvidence = await engine.recordEvidence(
      { scopeId, content: "The vendor SLA is 99.9 percent per the supplier notice.", sourceUri: "https://wiki.example.org/b" },
      bob,
    );
    const aliceBelief = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "payments.vendor#sla",
        content: "The vendor SLA is 99.9 percent.",
        derivedFrom: [aliceEvidence.id],
      },
      human,
    );
    const bobBelief = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "payments.vendor#sla",
        content: "The vendor SLA is 99.9 percent.",
        derivedFrom: [bobEvidence.id],
      },
      bob,
    );
    // Two principals, two rows, one belief group — and the group is accepted.
    expect(bobBelief.id).not.toBe(aliceBelief.id);
    expect(bobBelief.standing).toBe("accepted");
    const rows = engine
      .listBeliefs(scopeId, true)
      .filter((belief) => belief.claimKey === "payments.vendor#sla");
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((belief) => belief.authorPrincipalId)).size).toBe(2);
  });

  test("a supersede pair still writes a new row (A→B→A keeps its history)", async () => {
    const { engine, human, scopeId, clock } = setup();
    const evidenceA = await engine.recordEvidence(
      { scopeId, content: "The window states Monday." },
      human,
    );
    const a1 = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "window.cobalt",
        content: "The window states Monday.",
        derivedFrom: [evidenceA.id],
      },
      human,
    );
    clock.advance(1_000);
    const evidenceB = await engine.recordEvidence(
      { scopeId, content: "The window states Tuesday." },
      human,
    );
    const b = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "window.cobalt",
        content: "The window states Tuesday.",
        derivedFrom: [evidenceB.id],
        operation: "supersede",
        validAt: clock.now(),
      },
      human,
    );
    clock.advance(1_000);
    const evidenceA2 = await engine.recordEvidence(
      { scopeId, content: "The window states Monday again." },
      human,
    );
    const a2 = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "window.cobalt",
        content: "The window states Monday.",
        derivedFrom: [evidenceA2.id],
        operation: "supersede",
        validAt: clock.now(),
      },
      human,
    );

    expect(a2.id).not.toBe(a1.id);
    expect(b.id).not.toBe(a1.id);
    const history = engine
      .listBeliefs(scopeId, true)
      .filter((belief) => belief.claimKey === "window.cobalt");
    expect(history).toHaveLength(3);
    const active = history.filter(
      (belief) => belief.standing !== "retracted" && belief.standing !== "superseded",
    );
    expect(active).toHaveLength(1);
    expect(active[0]?.id).toBe(a2.id);
    expect(engine.getBelief(a1.id)?.standing).toBe("superseded");
  });
});

// ---------------------------------------------------------------------------
// 4. B-1 identity across spellings, and the intra-batch replay
// ---------------------------------------------------------------------------

describe("Wave 30 normalized claim-key identity", () => {
  test("a re-assertion under a differently spelled claim key resolves to the same belief", async () => {
    const { engine, human, scopeId } = setup();
    const evidence = await engine.recordEvidence(
      { scopeId, content: "The supplier notice guarantees uptime." },
      human,
    );
    const first = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "payments.vendor#sla",
        content: "The vendor SLA is 99.9 percent.",
        derivedFrom: [evidence.id],
      },
      human,
    );
    const secondEvidence = await engine.recordEvidence(
      { scopeId, content: "The supplier notice repeats the guarantee." },
      human,
    );
    const replay = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "payments vendor sla",
        content: "The vendor SLA is 99.9 percent.",
        derivedFrom: [secondEvidence.id],
      },
      human,
    );
    // B-1: `claimKeyNorm` is the identity axis, so both spellings are one unit.
    expect(replay.id).toBe(first.id);
    const rows = engine
      .listBeliefs(scopeId, true)
      .filter((belief) => belief.normalizedClaim === "payments vendor sla");
    expect(rows).toHaveLength(1);
    expect(evidenceParentCount(engine, first.id)).toBe(2);
  });

  test("a replay never demotes an approved belief to contested", async () => {
    const { engine, human, scopeId } = setup("org");
    const curator = generateKeypair("human:wave30-curator", "human");
    const bob = generateKeypair("human:wave30-bob", "human");
    engine.registerPrincipal(curator);
    engine.registerPrincipal(bob);
    const aliceEvidence = await engine.recordEvidence(
      { scopeId, content: "The vendor SLA is 99.9 percent.", sourceUri: "https://docs.example.com/a" },
      human,
    );
    const alice = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "payments.vendor#sla",
        content: "The vendor SLA is 99.9 percent.",
        derivedFrom: [aliceEvidence.id],
      },
      human,
    );
    expect(alice.standing).toBe("proposed");
    const bobEvidence = await engine.recordEvidence(
      { scopeId, content: "The vendor SLA is 99.95 percent.", sourceUri: "https://wiki.example.org/b" },
      bob,
    );
    await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "payments.vendor#sla",
        content: "The vendor SLA is 99.95 percent.",
        derivedFrom: [bobEvidence.id],
      },
      bob,
    );
    expect(engine.getBelief(alice.id)?.standing).toBe("contested");
    engine.approveBelief(alice.id, alice.payloadHash, curator);
    expect(engine.getBelief(alice.id)?.standing).toBe("accepted");

    const replayEvidence = await engine.recordEvidence(
      { scopeId, content: "The vendor SLA is 99.9 percent per the supplier.", sourceUri: "https://docs.example.com/c" },
      human,
    );
    const replay = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "payments.vendor#sla",
        content: "The vendor SLA is 99.9 percent.",
        derivedFrom: [replayEvidence.id],
      },
      human,
    );
    expect(replay.id).toBe(alice.id);
    // The live conflict is still marked, but the approved row keeps its
    // authority: a replay only ever upgrades standing.
    expect(engine.getBelief(alice.id)?.standing).toBe("accepted");
    expect(evidenceParentCount(engine, alice.id)).toBe(2);
  });
});

describe("Wave 30 temporal guard for undated beliefs", () => {
  test("a belief recorded at T+10s is not the valid-time view of T+5s", async () => {
    const { engine, human, scopeId, clock } = setup();
    const evidence = await engine.recordEvidence(
      { scopeId, content: "The titaniumquay window opens Monday." },
      human,
    );
    clock.advance(10_000);
    const belief = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "window.titanium",
        content: "The titaniumquay window opens Monday.",
        derivedFrom: [evidence.id],
      },
      human,
    );
    // No explicit `validAt`: the row is about the moment it was recorded.
    expect(belief.validAt).toBeUndefined();

    const early = await engine.recall({
      scopeId,
      query: "titaniumquay window",
      asOfValid: NOW + 5_000,
      k: 10,
    });
    expect(early.items.some((item) => item.id === belief.id)).toBe(false);
    // Positive control: once the as-of instant is past the record time the
    // belief is the valid-time view again.
    const late = await engine.recall({
      scopeId,
      query: "titaniumquay window",
      asOfValid: NOW + 20_000,
      k: 10,
    });
    expect(late.items.some((item) => item.id === belief.id)).toBe(true);
  });
});

describe("Wave 30 assertBeliefBatch intra-batch idempotency", () => {
  test("identical items with identical derivations commit one row, zero failures", async () => {
    const { engine, human, scopeId } = setup();
    const evidence = await engine.recordEvidence(
      { scopeId, content: "The vendor SLA is 99.9 percent." },
      human,
    );
    const input = {
      scopeId,
      kind: "fact" as const,
      claimKey: "payments.vendor#sla",
      content: "The vendor SLA is 99.9 percent.",
      derivedFrom: [evidence.id],
    };
    // Identical items prepare the same belief id; the second must merge rather
    // than throw `UNIQUE constraint failed: beliefs.id`.
    const batch = await engine.assertBeliefBatch([input, { ...input }], human);
    expect(batch.failed).toEqual([]);
    expect(batch.beliefs).toHaveLength(2);
    expect(batch.beliefs[0]?.id).toBe(batch.beliefs[1]?.id);
    const rows = engine
      .listBeliefs(scopeId, true)
      .filter((belief) => belief.claimKey === "payments.vendor#sla");
    expect(rows).toHaveLength(1);
    expect(evidenceParentCount(engine, rows[0]?.id ?? "")).toBe(1);
  });

  test("two roots of the same value in one batch merge onto one row", async () => {
    const { engine, human, scopeId } = setup();
    const firstEvidence = await engine.recordEvidence(
      { scopeId, content: "The vendor SLA is 99.9 percent.", sourceUri: "https://docs.example.com/a" },
      human,
    );
    const secondEvidence = await engine.recordEvidence(
      { scopeId, content: "The vendor SLA is 99.9 percent per notice.", sourceUri: "https://wiki.example.org/b" },
      human,
    );
    const batch = await engine.assertBeliefBatch(
      [
        {
          scopeId,
          kind: "fact",
          claimKey: "payments.vendor#sla",
          content: "The vendor SLA is 99.9 percent.",
          derivedFrom: [firstEvidence.id],
        },
        {
          scopeId,
          kind: "fact",
          claimKey: "payments.vendor#sla",
          content: "The vendor SLA is 99.9 percent.",
          derivedFrom: [secondEvidence.id],
        },
      ],
      human,
    );
    expect(batch.failed).toEqual([]);
    expect(batch.beliefs).toHaveLength(2);
    expect(batch.beliefs[0]?.id).toBe(batch.beliefs[1]?.id);
    const rows = engine
      .listBeliefs(scopeId, true)
      .filter((belief) => belief.claimKey === "payments.vendor#sla");
    expect(rows).toHaveLength(1);
    // Both independent roots are attached to the single row.
    expect(evidenceParentCount(engine, rows[0]?.id ?? "")).toBe(2);
  });
});
