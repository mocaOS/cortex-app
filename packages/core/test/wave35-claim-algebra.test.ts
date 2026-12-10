/**
 * Wave 35 slice 35-3 (W35-J2) — claim-key algebra.
 *
 * The proofs are pure where the lever is pure and store-backed where the lever
 * writes:
 *
 *  1. **The four kinds.** `SUPERSEDES` from an explicit supersession chain,
 *     `CORROBORATES` from an identical `content_hash` in another document,
 *     `CONTRADICTS` from a different hash with overlapping validity windows and
 *     `COMPARES` from one attribute carried by `[2, 8]` documents whose values
 *     hold a concrete quantity. The planner never reads `claim_facets`.
 *  2. **Priority and determinism.** A supersession beats corroboration, which
 *     beats contradiction; the same rows always produce the byte-identical plan
 *     in the same order.
 *  3. **Caps.** 21 pairs per claim key, 12 directed links per evidence id and
 *     `min(20_000, 6 · activeEvidence)` directed links per scope.
 *  4. **Both directions.** `bidirectionalClaimAlgebraLinks` returns `src → dst`
 *     *and* `dst → src`, so PPR reaches the bridge from either endpoint.
 *  5. **I11 poison isolation.** Every bridge carries `weakerOf(src, dst)`
 *     integrity, and the PPR weight of an `untrusted_external` link is `0.1x`.
 *  6. **Atomic forget scrub.** `forget()` deletes both directions of a bridge
 *     that touches a retracted evidence id and keeps the rows that do not.
 */

import { describe, expect, test } from "bun:test";

import {
  bidirectionalClaimAlgebraLinks,
  claimAlgebraLinkBudget,
  CLAIM_ALGEBRA_CONFIDENCE,
  MAX_CLAIM_ALGEBRA_LINKS_PER_EVIDENCE,
  MAX_CLAIM_ALGEBRA_LINKS_TOTAL,
  MAX_CLAIM_ALGEBRA_PAIRS_PER_KEY,
  planClaimKeyBridges,
  type ClaimAlgebraRow,
} from "../src/claim-algebra.ts";
import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  ensureEnrichmentSchema,
  evidenceLinkEdgeWeight,
  generateKeypair,
  sha256Hex,
  type PrincipalKeypair,
} from "../src/index.ts";
import { normalizeClaimSegment } from "../src/facet-coverage.ts";

/** `ev_a*` lives in document A, everything else in document B/C/… */
function documentKeyOf(evidenceId: string): string {
  if (evidenceId.startsWith("ev_a")) return "doc:a";
  if (evidenceId.startsWith("ev_b")) return "doc:b";
  if (evidenceId.startsWith("ev_c")) return "doc:c";
  return `doc:${evidenceId}`;
}

function row(
  beliefId: string,
  evidenceId: string,
  claimKey: string,
  content: string,
  options: Partial<ClaimAlgebraRow> = {},
): ClaimAlgebraRow {
  return {
    beliefId,
    evidenceId,
    claimKey,
    content,
    contentHash: sha256Hex(content),
    ...options,
  };
}

function planOf(rows: ClaimAlgebraRow[], options: Parameters<typeof planClaimKeyBridges>[0] extends infer T
  ? Partial<T>
  : never = {}) {
  return planClaimKeyBridges({
    scopeId: "scope:w35-cla",
    rows,
    documentKeyOf,
    activeEvidenceCount: 10,
    ...options,
  });
}

/* ----------------------------------------------------------- 1. four kinds */

describe("Wave 35 — planClaimKeyBridges: the four kinds", () => {
  test("SUPERSEDES follows the explicit chain and points newer → older", () => {
    const older = row("bel_old", "ev_a1", "moca#founded_year", "2019");
    const newer = row("bel_new", "ev_b1", "moca#founded_year", "2020", {
      supersedesBeliefId: "bel_old",
    });
    const plan = planOf([newer, older]);
    expect(plan.bridges).toHaveLength(1);
    const bridge = plan.bridges[0];
    expect(bridge?.kind).toBe("SUPERSEDES");
    expect(bridge?.confidence).toBe(CLAIM_ALGEBRA_CONFIDENCE.SUPERSEDES);
    expect(bridge?.srcBeliefId).toBe("bel_new");
    expect(bridge?.srcEvidenceId).toBe("ev_b1");
    expect(bridge?.dstEvidenceId).toBe("ev_a1");
    expect(bridge?.claimKey).toBe("moca#founded_year");
    expect(plan.counts.SUPERSEDES).toBe(1);
  });

  test("a supersession edge passed separately is honoured too", () => {
    const first = row("bel_1", "ev_a1", "moca#city", "Berlin");
    const second = row("bel_2", "ev_b1", "moca#city", "Berlin");
    const plan = planClaimKeyBridges({
      scopeId: "scope:w35-cla",
      rows: [first, second],
      supersessionEdges: [{ beliefId: "bel_1", supersedesBeliefId: "bel_2" }],
      documentKeyOf,
    });
    expect(plan.bridges[0]?.kind).toBe("SUPERSEDES");
    expect(plan.bridges[0]?.srcBeliefId).toBe("bel_1");
  });

  test("CORROBORATES needs the same key and the same content hash in two documents", () => {
    const plan = planOf([
      row("bel_a", "ev_a1", "moca#city", "Berlin"),
      row("bel_b", "ev_b1", "moca#city", "Berlin"),
    ]);
    expect(plan.bridges).toHaveLength(1);
    expect(plan.bridges[0]?.kind).toBe("CORROBORATES");
    expect(plan.bridges[0]?.confidence).toBe(CLAIM_ALGEBRA_CONFIDENCE.CORROBORATES);
  });

  test("CONTRADICTS needs a different hash and overlapping validity windows", () => {
    const overlapping = planOf([
      row("bel_a", "ev_a1", "moca#city", "Berlin"),
      row("bel_b", "ev_b1", "moca#city", "Munich"),
    ]);
    expect(overlapping.bridges).toHaveLength(1);
    expect(overlapping.bridges[0]?.kind).toBe("CONTRADICTS");
    expect(overlapping.bridges[0]?.confidence).toBe(CLAIM_ALGEBRA_CONFIDENCE.CONTRADICTS);

    const disjoint = planOf([
      row("bel_a", "ev_a1", "moca#city", "Berlin", { validAt: 1_000, invalidAt: 2_000 }),
      row("bel_b", "ev_b1", "moca#city", "Munich", { validAt: 3_000, invalidAt: 4_000 }),
    ]);
    expect(disjoint.bridges).toHaveLength(0);
  });

  test("COMPARES pairs one attribute across subjects when both values carry a quantity", () => {
    const plan = planOf([
      row("bel_a", "ev_a1", "meridian_vault#capacity", "Meridian Vault stores 240 GB."),
      row("bel_b", "ev_b1", "halcyon_labs#capacity", "Halcyon Labs stores 1.4 TB."),
    ]);
    expect(plan.bridges).toHaveLength(1);
    expect(plan.bridges[0]?.kind).toBe("COMPARES");
    expect(plan.bridges[0]?.confidence).toBe(CLAIM_ALGEBRA_CONFIDENCE.COMPARES);
    expect(plan.bridges[0]?.attribute).toBe("capacity");
    // The pair is canonicalized on evidence id order, so either subject can be
    // the source; both subjects are named by the two rows.
    expect([
      "meridian_vault#capacity",
      "halcyon_labs#capacity",
    ]).toContain(plan.bridges[0]?.claimKey ?? "");
  });

  test("COMPARES rejects a value without a concrete quantity", () => {
    const plan = planOf([
      row("bel_a", "ev_a1", "meridian_vault#capacity", "Meridian Vault stores the most."),
      row("bel_b", "ev_b1", "halcyon_labs#capacity", "Halcyon Labs stores plenty."),
    ]);
    expect(plan.bridges).toHaveLength(0);
  });

  test("COMPARES rejects a hub attribute (df above 8)", () => {
    const rows = Array.from({ length: 9 }, (_, index) =>
      row(
        `bel_${index}`,
        index % 2 === 0 ? `ev_a${index}` : `ev_b${index}`,
        `subject_${index}#capacity`,
        `Subject ${index} stores ${100 + index} GB.`,
      ),
    );
    const plan = planClaimKeyBridges({
      scopeId: "scope:w35-cla",
      rows,
      // Nine distinct documents: the attribute is a hub, not a bridge.
      documentKeyOf: (evidenceId) => `doc:${evidenceId}`,
      activeEvidenceCount: 90,
    });
    expect(plan.bridges.filter((bridge) => bridge.kind === "COMPARES")).toHaveLength(0);

    // An explicit comparableAttributes map is honoured the same way.
    const explicit = planClaimKeyBridges({
      scopeId: "scope:w35-cla",
      rows: [
        row("bel_a", "ev_a1", "meridian_vault#capacity", "Meridian Vault stores 240 GB."),
        row("bel_b", "ev_b1", "halcyon_labs#capacity", "Halcyon Labs stores 1.4 TB."),
      ],
      documentKeyOf,
      comparableAttributes: new Map([["capacity", 12]]),
    });
    expect(explicit.bridges).toHaveLength(0);
  });

  test("same-document pairs never bridge", () => {
    const plan = planOf([
      row("bel_a1", "ev_a1", "moca#city", "Berlin"),
      row("bel_a2", "ev_a2", "moca#city", "Berlin"),
    ]);
    expect(plan.bridges).toHaveLength(0);
    expect(plan.skippedSameDocument).toBe(1);
  });

  test("a claim key without `#` is ignored instead of guessed", () => {
    const plan = planOf([
      row("bel_a", "ev_a1", "study.sample_size", "12"),
      row("bel_b", "ev_b1", "study.sample_size", "12"),
    ]);
    expect(plan.bridges).toHaveLength(0);
    expect(plan.scannedRows).toBe(0);
  });

  test("the plan is deterministic for the same rows in a different order", () => {
    const rows = [
      row("bel_a", "ev_a1", "moca#city", "Berlin"),
      row("bel_b", "ev_b1", "moca#city", "Berlin"),
      row("bel_c", "ev_c1", "moca#city", "Munich"),
    ];
    const first = planOf(rows);
    const second = planOf([...rows].reverse());
    expect(second.bridges).toEqual(first.bridges);
  });
});

/* -------------------------------------------------------------- 2. the caps */

describe("Wave 35 — claim-algebra caps", () => {
  test("caps the pairs of one claim key at 21", () => {
    const rows = Array.from({ length: 24 }, (_, index) =>
      row(
        `bel_${index}`,
        `ev_${index % 2 === 0 ? "a" : "b"}${index}`,
        "moca#city",
        `city variant ${index}`,
      ),
    );
    const plan = planOf(rows, { maxLinksPerEvidence: 10_000 });
    expect(plan.bridges.length).toBeLessThanOrEqual(MAX_CLAIM_ALGEBRA_PAIRS_PER_KEY);
    expect(plan.cappedBy).toBe("pairs-per-key");
  });

  test("caps the directed links touching one evidence id at 12", () => {
    const rows: ClaimAlgebraRow[] = [];
    for (let index = 0; index < 20; index += 1) {
      rows.push(row(`bel_a_${index}`, "ev_a1", `subject_${index}#value`, `120 GB ${index}`));
      rows.push(row(`bel_b_${index}`, "ev_b1", `subject_${index}#value`, `120 GB ${index}`));
    }
    const plan = planOf(rows);
    const links = bidirectionalClaimAlgebraLinks(plan.bridges);
    const touchingA = links.filter(
      (link) => link.srcEvidenceId === "ev_a1" || link.dstEvidenceId === "ev_a1",
    );
    expect(touchingA.length).toBeLessThanOrEqual(MAX_CLAIM_ALGEBRA_LINKS_PER_EVIDENCE);
    expect(plan.cappedBy).toBe("links-per-evidence");
  });

  test("caps the whole scope at the total budget", () => {
    const plan = planChain({ maxTotalLinks: 2 });
    expect(plan.bridges).toHaveLength(1);
    expect(plan.cappedBy).toBe("total");
  });

  test("the total budget scales with the corpus and stops at the hard ceiling", () => {
    expect(claimAlgebraLinkBudget(0)).toBe(MAX_CLAIM_ALGEBRA_LINKS_TOTAL);
    expect(claimAlgebraLinkBudget(2)).toBe(12);
    expect(claimAlgebraLinkBudget(1_000)).toBe(6_000);
    expect(claimAlgebraLinkBudget(1_000_000)).toBe(MAX_CLAIM_ALGEBRA_LINKS_TOTAL);
  });
});

function planChain(overrides: Record<string, number>) {
  const rows = Array.from({ length: 4 }, (_, index) =>
    row(`bel_${index}`, `ev_${index % 2 === 0 ? "a" : "b"}${index}`, "moca#city", `city ${index}`),
  );
  return planOf(rows, { maxLinksPerEvidence: 100, ...overrides });
}

/* --------------------------------------------------------- 3. both directions */

describe("Wave 35 — bidirectionalClaimAlgebraLinks", () => {
  test("expands every bridge to src → dst and dst → src", () => {
    const plan = planOf([
      row("bel_a", "ev_a1", "moca#city", "Berlin"),
      row("bel_b", "ev_b1", "moca#city", "Berlin"),
    ]);
    const links = bidirectionalClaimAlgebraLinks(plan.bridges);
    expect(links).toHaveLength(2);
    expect(links.map((link) => `${link.srcEvidenceId}->${link.dstEvidenceId}`)).toEqual([
      "ev_a1->ev_b1",
      "ev_b1->ev_a1",
    ]);
    expect(new Set(links.map((link) => link.kind))).toEqual(new Set(["CORROBORATES"]));
  });
});

/* ---------------------------------------------- 4. store writes, I11, forget */

interface Fixture {
  engine: CortexEngine;
  human: PrincipalKeypair;
  scopeId: string;
  evidenceIds: string[];
}

async function fixture(): Promise<Fixture> {
  const engine = new CortexEngine();
  const human = generateKeypair("human:w35-cla", "human");
  engine.registerPrincipal(human);
  ensureEnrichmentSchema(engine.db);
  const scopeId = DEFAULT_PRIVATE_SCOPE_ID;
  const evidenceIds: string[] = [];
  for (const [index, content] of [
    "Meridian Vault stores the ledger for the platform team.",
    "Halcyon Labs certifies Meridian Vault each quarter.",
  ].entries()) {
    const evidence = await engine.recordEvidence(
      {
        scopeId,
        content,
        sourceUri: `https://docs.example.com/w35-cla-${index}.md`,
      },
      human,
    );
    evidenceIds.push(evidence.id);
  }
  return { engine, human, scopeId, evidenceIds };
}

function claimAlgebraRowCount(engine: CortexEngine, scopeId: string): number {
  const row = engine.db
    .prepare(
      "SELECT COUNT(*) AS n FROM evidence_links WHERE scope_id = ? AND kind = 'claim_algebra'",
    )
    .get<{ n: number }>(scopeId);
  return Number(row?.n ?? 0);
}

describe("Wave 35 — claim-algebra links land in the store", () => {
  test("both directions are written with the kind, predicate and integrity", async () => {
    const { engine, human, scopeId, evidenceIds } = await fixture();
    const [first, second] = evidenceIds;
    if (first === undefined || second === undefined) throw new Error("fixture");
    const store = engine.enrichmentStore;
    const plan = planOf([
      row("bel_a", first, "meridian_vault#ledger", "Meridian Vault stores the ledger.", {
        integrity: "verified_internal",
      }),
      row("bel_b", second, "meridian_vault#ledger", "Meridian Vault stores the ledger.", {
        integrity: "untrusted_external",
      }),
    ]);
    for (const link of bidirectionalClaimAlgebraLinks(plan.bridges)) {
      store.upsertEvidenceLink({
        scopeId,
        srcEvidenceId: link.srcEvidenceId,
        dstEvidenceId: link.dstEvidenceId,
        kind: "claim_algebra",
        predicate: link.predicate,
        confidence: link.confidence,
        integrity: link.integrity,
      });
    }
    expect(claimAlgebraRowCount(engine, scopeId)).toBe(2);

    const fromFirst = store.listEvidenceLinksFrom(scopeId, [first], {
      kind: "claim_algebra",
    });
    const fromSecond = store.listEvidenceLinksFrom(scopeId, [second], {
      kind: "claim_algebra",
    });
    expect(fromFirst).toHaveLength(1);
    expect(fromFirst[0]?.dstEvidenceId).toBe(second);
    expect(fromSecond).toHaveLength(1);
    expect(fromSecond[0]?.dstEvidenceId).toBe(first);
    // I11: the weaker endpoint integrity is what the stored row carries.
    expect(fromFirst[0]?.integrity).toBe("untrusted_external");
    expect(fromSecond[0]?.integrity).toBe("untrusted_external");

    // And the PPR layer prices that poisoned bridge at a tenth of its base.
    expect(evidenceLinkEdgeWeight("claim_algebra", 1, "verified_internal")).toBeCloseTo(1.4, 10);
    expect(evidenceLinkEdgeWeight("claim_algebra", 1, "untrusted_external")).toBeCloseTo(
      0.14,
      10,
    );

    engine.close();
  }, 30_000);

  test("a claim-algebra link keeps the same edge weight hierarchy as Wave 28", () => {
    // typed relation (3.0 at weight 1) > claim algebra (1.4) > join key (0.9)
    // > endpoint alignment (1.2) > co_occurs (0.6 * 1.0 = 0.6…).
    const claimAlgebra = evidenceLinkEdgeWeight("claim_algebra", 1, "verified_internal");
    const joinKey = evidenceLinkEdgeWeight("join_key", 1, "verified_internal");
    const endpoint = evidenceLinkEdgeWeight("endpoint_alignment", 1, "verified_internal");
    const grounded = evidenceLinkEdgeWeight("relation_grounded", 1, "verified_internal");
    expect(grounded).toBeGreaterThan(claimAlgebra);
    expect(claimAlgebra).toBeGreaterThan(endpoint);
    expect(claimAlgebra).toBeGreaterThan(joinKey);
    expect(joinKey).toBeGreaterThan(0.6);
    // Non-finite confidence still falls back to the half weight.
    expect(evidenceLinkEdgeWeight("claim_algebra", Number.NaN, "verified_internal")).toBeCloseTo(
      1.4 * 0.75,
      10,
    );
  });

  test("forget() scrubs both directions atomically and keeps unrelated links", async () => {
    const { engine, human, scopeId, evidenceIds } = await fixture();
    const [first, second] = evidenceIds;
    if (first === undefined || second === undefined) throw new Error("fixture");
    const store = engine.enrichmentStore;
    const plan = planOf([
      row("bel_a", first, "meridian_vault#ledger", "Meridian Vault stores the ledger."),
      row("bel_b", second, "meridian_vault#ledger", "Meridian Vault stores the ledger."),
    ]);
    for (const link of bidirectionalClaimAlgebraLinks(plan.bridges)) {
      store.upsertEvidenceLink({
        scopeId,
        srcEvidenceId: link.srcEvidenceId,
        dstEvidenceId: link.dstEvidenceId,
        kind: "claim_algebra",
        predicate: link.predicate,
        confidence: link.confidence,
        integrity: link.integrity,
      });
    }
    // A link between two *other* evidence rows survives the forget.
    const third = await engine.recordEvidence(
      { scopeId, content: "Unrelated document about a third subject.", sourceUri: "https://docs.example.com/third.md" },
      human,
    );
    const fourth = await engine.recordEvidence(
      { scopeId, content: "Another unrelated document about a fourth subject.", sourceUri: "https://docs.example.com/fourth.md" },
      human,
    );
    store.upsertEvidenceLink({
      scopeId,
      srcEvidenceId: third.id,
      dstEvidenceId: fourth.id,
      kind: "claim_algebra",
      predicate: "CORROBORATES",
      confidence: 0.9,
      integrity: "verified_internal",
    });
    expect(claimAlgebraRowCount(engine, scopeId)).toBe(3);

    engine.forget(
      { scopeId, evidenceId: first, reason: "Wave 35 claim-algebra scrub probe" },
      human,
    );

    const remaining = engine.db
      .prepare(
        `SELECT src_evidence_id, dst_evidence_id FROM evidence_links
          WHERE scope_id = ? AND kind = 'claim_algebra' ORDER BY src_evidence_id ASC`,
      )
      .all<{ src_evidence_id: string; dst_evidence_id: string }>(scopeId);
    expect(remaining).toEqual([{ src_evidence_id: third.id, dst_evidence_id: fourth.id }]);
    const mentions = engine.db
      .prepare(
        `SELECT COUNT(*) AS n FROM evidence_links
          WHERE scope_id = ? AND (src_evidence_id = ? OR dst_evidence_id = ?)`,
      )
      .get<{ n: number }>(scopeId, first, first);
    expect(Number(mentions?.n ?? 0)).toBe(0);

    engine.close();
  }, 30_000);
});

/* --------------------------------------------------------- 5. subject entity */

describe("Wave 35 — COMPARES subject resolution", () => {
  test("a resolved subject entity id is carried on the bridge", () => {
    const plan = planOf([
      row("bel_a", "ev_a1", "meridian_vault#capacity", "Meridian Vault stores 240 GB.", {
        subjectEntityId: normalizeClaimSegment("meridian_vault"),
      }),
      row("bel_b", "ev_b1", "halcyon_labs#capacity", "Halcyon Labs stores 1.4 TB.", {
        subjectEntityId: normalizeClaimSegment("halcyon_labs"),
      }),
    ]);
    expect(plan.bridges[0]?.entityId).toBe("meridian_vault");
  });
});
