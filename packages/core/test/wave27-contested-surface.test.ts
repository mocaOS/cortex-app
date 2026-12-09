/**
 * Wave 27J — contested-claim sibling evidence protection.
 *
 * Pins the invariant that an active institutional dispute surfaces both sides:
 * the visible evidence supporting the opposing belief is promoted into the
 * top window, while retracted / forgotten / expired / cross-scope evidence can
 * never leak in, rank 0 is never displaced, and no candidate is lost.
 */

import { describe, expect, test } from "bun:test";

import {
  findContestedSiblingEvidence,
  protectContestedSiblings,
} from "../src/contested-surface.ts";
import { WriteGateway } from "../src/gateway.ts";
import { openDatabase, type DatabaseHandle } from "../src/sqlite.ts";

const SCOPE_ID = "scope:wave27";
const OTHER_SCOPE_ID = "scope:wave27-other";
const NOW = 10_000;

interface Fixture {
  db: DatabaseHandle;
  gateway: WriteGateway;
  scopeId: string;
  evidenceSeq: number;
  beliefSeq: number;
}

interface Candidate {
  id: string;
  type: "evidence" | "belief";
  score: number;
}

function setup(): Fixture {
  const db = openDatabase(":memory:");
  const gateway = new WriteGateway({ db, now: () => NOW });
  gateway.initSchema();
  insertScope(gateway, SCOPE_ID);
  return { db, gateway, scopeId: SCOPE_ID, evidenceSeq: 0, beliefSeq: 0 };
}

function insertScope(gateway: WriteGateway, scopeId: string): void {
  gateway.insertScope({
    id: scopeId,
    name: scopeId,
    kind: "private",
    minDistinctPrincipals: 1,
    minDistinctEvidenceRoots: 1,
    requireHumanApproval: false,
    createdAt: NOW,
    createdBy: "human:wave27",
  });
}

function addEvidence(
  fixture: Fixture,
  id: string,
  options: { scopeId?: string; content?: string } = {},
): void {
  const content = options.content ?? `evidence content for ${id}`;
  fixture.evidenceSeq += 1;
  fixture.gateway.insertEvidence(
    {
      id,
      scopeId: options.scopeId ?? fixture.scopeId,
      content,
      contentHash: `hash:${id}`,
      sourceUri: `doc://${id}`,
      sourceClass: "test",
      recordedBy: "human:wave27",
      assertedBy: "human:wave27",
      retrievedAt: NOW,
      recordedAt: NOW,
      status: "active",
      integrity: "verified_internal",
      embedderId: "test:fts-only",
      dim: 0,
      cryptoShred: false,
      signature: "sig",
      seq: fixture.evidenceSeq,
    },
    content,
  );
}

function addBelief(
  fixture: Fixture,
  input: {
    id: string;
    claimKey: string;
    normalizedContent: string;
    standing: "proposed" | "corroborated" | "accepted" | "contested" | "superseded" | "retracted";
    scopeId?: string;
    metadata?: Record<string, unknown>;
  },
): void {
  fixture.beliefSeq += 1;
  fixture.gateway.insertBelief({
    id: input.id,
    scopeId: input.scopeId ?? fixture.scopeId,
    kind: "fact",
    claimKey: input.claimKey,
    content: input.normalizedContent,
    contentHash: `hash:${input.id}`,
    normalizedContent: input.normalizedContent,
    normalizedClaim: input.claimKey.toLowerCase(),
    integrity: "verified_internal",
    standing: input.standing,
    authorPrincipalId: "human:wave27",
    ownerPrincipalId: "human:wave27",
    recordedAt: NOW,
    payloadHash: `payload:${input.id}`,
    signature: "sig",
    seq: fixture.beliefSeq,
    ...(input.metadata ? { metadata: input.metadata } : {}),
  });
}

function addDerivation(fixture: Fixture, beliefId: string, evidenceId: string): void {
  fixture.gateway.insertDerivation({
    childId: beliefId,
    parentType: "evidence",
    parentId: evidenceId,
    edgeStrength: "strict",
    scopeId: fixture.scopeId,
    createdAt: NOW,
  });
}

/** Ranked candidates with strictly decreasing scores. */
function ranked(ids: readonly string[]): Candidate[] {
  return ids.map((id, index) => ({
    id,
    type: "evidence",
    score: 1 - index * 0.01,
  }));
}

/** Standard two-sided dispute: contested belief on the anchor, rival on sib. */
function seedDispute(
  fixture: Fixture,
  options: {
    anchorEvidenceId?: string;
    siblingEvidenceId?: string;
    claimKey?: string;
    anchorBeliefId?: string;
    siblingBeliefId?: string;
  } = {},
): { anchorBeliefId: string; siblingBeliefId: string } {
  const anchorEvidenceId = options.anchorEvidenceId ?? "ev_anchor";
  const siblingEvidenceId = options.siblingEvidenceId ?? "ev_sibling";
  const claimKey = options.claimKey ?? "claim:token-price";
  const anchorBeliefId = options.anchorBeliefId ?? "b_side_a";
  const siblingBeliefId = options.siblingBeliefId ?? "b_side_b";

  addBelief(fixture, {
    id: anchorBeliefId,
    claimKey,
    normalizedContent: "the token price is 100",
    standing: "contested",
  });
  addBelief(fixture, {
    id: siblingBeliefId,
    claimKey,
    normalizedContent: "the token price is 200",
    standing: "proposed",
  });
  addDerivation(fixture, anchorBeliefId, anchorEvidenceId);
  addDerivation(fixture, siblingBeliefId, siblingEvidenceId);
  return { anchorBeliefId, siblingBeliefId };
}

describe("findContestedSiblingEvidence", () => {
  test("maps a contested anchor to the visible evidence of its opposing belief", () => {
    const fixture = setup();
    try {
      addEvidence(fixture, "ev_anchor");
      addEvidence(fixture, "ev_sibling");
      seedDispute(fixture);

      const visible = new Set(["ev_anchor", "ev_sibling"]);
      const map = findContestedSiblingEvidence(fixture.db, fixture.scopeId, ["ev_anchor"], visible);

      expect(map.get("ev_anchor")).toEqual(["ev_sibling"]);
    } finally {
      fixture.db.close();
    }
  });

  test("returns an empty map when no anchors are supplied", () => {
    const fixture = setup();
    try {
      const map = findContestedSiblingEvidence(fixture.db, fixture.scopeId, [], new Set());
      expect(map.size).toBe(0);
    } finally {
      fixture.db.close();
    }
  });

  test("never surfaces a retracted sibling even if the visible set is stale", () => {
    const fixture = setup();
    try {
      addEvidence(fixture, "ev_anchor");
      addEvidence(fixture, "ev_sibling");
      seedDispute(fixture);
      fixture.gateway.setEvidenceRetracted("ev_sibling", NOW);

      // Deliberately stale: the caller still claims the retracted id is visible.
      const visible = new Set(["ev_anchor", "ev_sibling"]);
      const map = findContestedSiblingEvidence(fixture.db, fixture.scopeId, ["ev_anchor"], visible);

      expect(map.get("ev_anchor")).toBeUndefined();
      expect([...map.values()].flat()).not.toContain("ev_sibling");
    } finally {
      fixture.db.close();
    }
  });

  test("never surfaces evidence missing from the visible set (forgotten)", () => {
    const fixture = setup();
    try {
      addEvidence(fixture, "ev_anchor");
      addEvidence(fixture, "ev_sibling");
      seedDispute(fixture);

      const visible = new Set(["ev_anchor"]);
      const map = findContestedSiblingEvidence(fixture.db, fixture.scopeId, ["ev_anchor"], visible);

      expect(map.get("ev_anchor")).toBeUndefined();
    } finally {
      fixture.db.close();
    }
  });

  test("never surfaces a cross-scope opposing belief's evidence", () => {
    const fixture = setup();
    try {
      insertScope(fixture.gateway, OTHER_SCOPE_ID);
      addEvidence(fixture, "ev_anchor");
      addEvidence(fixture, "ev_cross", { scopeId: OTHER_SCOPE_ID });

      // Contested anchor in the primary scope, with no in-scope opponent.
      addBelief(fixture, {
        id: "b_anchor_local",
        claimKey: "claim:token-price",
        normalizedContent: "the token price is 100",
        standing: "contested",
      });
      addDerivation(fixture, "b_anchor_local", "ev_anchor");

      // Same claim key but a different scope.
      addBelief(fixture, {
        id: "b_cross_scope",
        claimKey: "claim:token-price",
        normalizedContent: "the token price is 200",
        standing: "proposed",
        scopeId: OTHER_SCOPE_ID,
      });
      addDerivation(fixture, "b_cross_scope", "ev_cross");

      // Stale visible set includes the cross-scope evidence: scope guard wins.
      const visible = new Set(["ev_anchor", "ev_cross"]);
      const map = findContestedSiblingEvidence(fixture.db, fixture.scopeId, ["ev_anchor"], visible);

      expect(map.get("ev_anchor")).toBeUndefined();
      expect([...map.values()].flat()).not.toContain("ev_cross");
    } finally {
      fixture.db.close();
    }
  });

  test("surfaces a sibling linked through contradictsBeliefIds across claim keys", () => {
    const fixture = setup();
    try {
      addEvidence(fixture, "ev_anchor");
      addEvidence(fixture, "ev_rival");

      addBelief(fixture, {
        id: "b_alpha",
        claimKey: "claim:alpha",
        normalizedContent: "alpha is the root cause",
        standing: "accepted",
        metadata: { contradictsBeliefIds: ["b_beta"] },
      });
      addBelief(fixture, {
        id: "b_beta",
        claimKey: "claim:beta",
        normalizedContent: "beta is the root cause",
        standing: "accepted",
      });
      addDerivation(fixture, "b_alpha", "ev_anchor");
      addDerivation(fixture, "b_beta", "ev_rival");

      const visible = new Set(["ev_anchor", "ev_rival"]);
      const map = findContestedSiblingEvidence(fixture.db, fixture.scopeId, ["ev_anchor"], visible);

      expect(map.get("ev_anchor")).toEqual(["ev_rival"]);
    } finally {
      fixture.db.close();
    }
  });

  test("also follows reverse contradictsBeliefIds references", () => {
    const fixture = setup();
    try {
      addEvidence(fixture, "ev_anchor");
      addEvidence(fixture, "ev_rival");

      addBelief(fixture, {
        id: "b_alpha",
        claimKey: "claim:alpha",
        normalizedContent: "alpha is the root cause",
        standing: "accepted",
      });
      addBelief(fixture, {
        id: "b_beta",
        claimKey: "claim:beta",
        normalizedContent: "beta is the root cause",
        standing: "accepted",
        metadata: { contradictsBeliefIds: ["b_alpha"] },
      });
      addDerivation(fixture, "b_alpha", "ev_anchor");
      addDerivation(fixture, "b_beta", "ev_rival");

      const visible = new Set(["ev_anchor", "ev_rival"]);
      const map = findContestedSiblingEvidence(fixture.db, fixture.scopeId, ["ev_anchor"], visible);

      expect(map.get("ev_anchor")).toEqual(["ev_rival"]);
    } finally {
      fixture.db.close();
    }
  });

  test("dedupes and sorts sibling ids deterministically", () => {
    const fixture = setup();
    try {
      addEvidence(fixture, "ev_anchor");
      addEvidence(fixture, "ev_sib_b");
      addEvidence(fixture, "ev_sib_a");
      addBelief(fixture, {
        id: "b_a",
        claimKey: "claim:dup",
        normalizedContent: "value one",
        standing: "contested",
        metadata: { contradictsBeliefIds: ["b_b"] },
      });
      // Same claim key already conflicts with b_a; the explicit reference is
      // redundant, so the map must not duplicate the sibling.
      addBelief(fixture, {
        id: "b_b",
        claimKey: "claim:dup",
        normalizedContent: "value two",
        standing: "proposed",
      });
      addDerivation(fixture, "b_a", "ev_anchor");
      addDerivation(fixture, "b_b", "ev_sib_b");
      addDerivation(fixture, "b_b", "ev_sib_a");

      const visible = new Set(["ev_anchor", "ev_sib_a", "ev_sib_b"]);
      const map = findContestedSiblingEvidence(fixture.db, fixture.scopeId, ["ev_anchor"], visible);

      expect(map.get("ev_anchor")).toEqual(["ev_sib_a", "ev_sib_b"]);
    } finally {
      fixture.db.close();
    }
  });
});

describe("protectContestedSiblings", () => {
  test("promotes a sibling buried at rank #12 into top-5 without displacing rank #0", () => {
    const fixture = setup();
    try {
      addEvidence(fixture, "ev_anchor");
      addEvidence(fixture, "ev_sibling");
      const fillerIds: string[] = [];
      for (let i = 0; i < 11; i += 1) {
        const id = `ev_fill_${i}`;
        fillerIds.push(id);
        addEvidence(fixture, id);
      }
      seedDispute(fixture);

      const visible = new Set(["ev_anchor", "ev_sibling", ...fillerIds]);
      const map = findContestedSiblingEvidence(fixture.db, fixture.scopeId, ["ev_anchor"], visible);
      expect(map.get("ev_anchor")).toEqual(["ev_sibling"]);

      const orderedIds = ["ev_anchor", ...fillerIds, "ev_sibling"];
      const candidates = ranked(orderedIds);
      expect(candidates[0]?.id).toBe("ev_anchor");
      expect(candidates[12]?.id).toBe("ev_sibling");

      const protectedList = protectContestedSiblings(candidates, map);
      const protectedIds = protectedList.map((candidate) => candidate.id);

      expect(protectedIds[0]).toBe("ev_anchor");
      const siblingIndex = protectedIds.indexOf("ev_sibling");
      expect(siblingIndex).toBeGreaterThan(0);
      expect(siblingIndex).toBeLessThan(5);
      expect(protectedIds).toHaveLength(candidates.length);
      expect(new Set(protectedIds).size).toBe(protectedIds.length);
      for (const id of orderedIds) {
        expect(protectedIds).toContain(id);
      }
    } finally {
      fixture.db.close();
    }
  });

  test("leaves the order untouched when the sibling is already in the top window", () => {
    const fixture = setup();
    try {
      addEvidence(fixture, "ev_anchor");
      addEvidence(fixture, "ev_sibling");
      for (let i = 0; i < 5; i += 1) addEvidence(fixture, `ev_fill_${i}`);
      seedDispute(fixture);

      const visible = new Set([
        "ev_anchor",
        "ev_sibling",
        ...Array.from({ length: 5 }, (_, i) => `ev_fill_${i}`),
      ]);
      const map = findContestedSiblingEvidence(fixture.db, fixture.scopeId, ["ev_anchor"], visible);
      expect(map.get("ev_anchor")).toEqual(["ev_sibling"]);

      const orderedIds = ["ev_anchor", "ev_fill_0", "ev_sibling", "ev_fill_1", "ev_fill_2", "ev_fill_3"];
      const candidates = ranked(orderedIds);

      const protectedList = protectContestedSiblings(candidates, map);

      expect(protectedList.map((candidate) => candidate.id)).toEqual(orderedIds);
    } finally {
      fixture.db.close();
    }
  });

  test("surfaces a sibling linked only through contradictsBeliefIds", () => {
    const fixture = setup();
    try {
      addEvidence(fixture, "ev_anchor");
      addEvidence(fixture, "ev_rival");
      const fillerIds: string[] = [];
      for (let i = 0; i < 9; i += 1) {
        const id = `ev_fill_${i}`;
        fillerIds.push(id);
        addEvidence(fixture, id);
      }

      addBelief(fixture, {
        id: "b_alpha",
        claimKey: "claim:alpha",
        normalizedContent: "alpha is the root cause",
        standing: "accepted",
        metadata: { contradictsBeliefIds: ["b_beta"] },
      });
      addBelief(fixture, {
        id: "b_beta",
        claimKey: "claim:beta",
        normalizedContent: "beta is the root cause",
        standing: "accepted",
      });
      addDerivation(fixture, "b_alpha", "ev_anchor");
      addDerivation(fixture, "b_beta", "ev_rival");

      const visible = new Set(["ev_anchor", "ev_rival", ...fillerIds]);
      const map = findContestedSiblingEvidence(fixture.db, fixture.scopeId, ["ev_anchor"], visible);
      expect(map.get("ev_anchor")).toEqual(["ev_rival"]);

      const orderedIds = ["ev_anchor", ...fillerIds, "ev_rival"];
      const protectedList = protectContestedSiblings(ranked(orderedIds), map);
      const protectedIds = protectedList.map((candidate) => candidate.id);

      expect(protectedIds[0]).toBe("ev_anchor");
      const rivalIndex = protectedIds.indexOf("ev_rival");
      expect(rivalIndex).toBeGreaterThan(0);
      expect(rivalIndex).toBeLessThan(5);
      expect(protectedIds).toHaveLength(orderedIds.length);
    } finally {
      fixture.db.close();
    }
  });

  test("returns a fresh copy when there is nothing to protect", () => {
    const candidates = ranked(["ev_a", "ev_b"]);
    const copy = protectContestedSiblings(candidates, new Map());
    expect(copy).toEqual(candidates);
    expect(copy).not.toBe(candidates);
  });

  test("does not treat belief candidates as anchors", () => {
    const candidates: Candidate[] = [
      { id: "b_anchor", type: "belief", score: 1 },
      { id: "ev_fill", type: "evidence", score: 0.9 },
      { id: "ev_a", type: "evidence", score: 0.8 },
      { id: "ev_b", type: "evidence", score: 0.7 },
      { id: "ev_c", type: "evidence", score: 0.6 },
      { id: "ev_sibling", type: "evidence", score: 0.5 },
    ];
    const siblingMap = new Map<string, string[]>([["b_anchor", ["ev_sibling"]]]);

    const protectedList = protectContestedSiblings(candidates, siblingMap);

    expect(protectedList.map((candidate) => candidate.id)).toEqual(
      candidates.map((candidate) => candidate.id),
    );
  });

  test("respects the maxProtected cap", () => {
    const fixture = setup();
    try {
      addEvidence(fixture, "ev_anchor_a");
      addEvidence(fixture, "ev_anchor_b");
      addEvidence(fixture, "ev_sib_a");
      addEvidence(fixture, "ev_sib_b");
      const fillerIds: string[] = [];
      for (let i = 0; i < 6; i += 1) {
        const id = `ev_fill_${i}`;
        fillerIds.push(id);
        addEvidence(fixture, id);
      }

      seedDispute(fixture, {
        anchorEvidenceId: "ev_anchor_a",
        siblingEvidenceId: "ev_sib_a",
        anchorBeliefId: "b_pair_a1",
        siblingBeliefId: "b_pair_a2",
        claimKey: "claim:pair-a",
      });
      seedDispute(fixture, {
        anchorEvidenceId: "ev_anchor_b",
        siblingEvidenceId: "ev_sib_b",
        anchorBeliefId: "b_pair_b1",
        siblingBeliefId: "b_pair_b2",
        claimKey: "claim:pair-b",
      });

      const visible = new Set([
        "ev_anchor_a",
        "ev_anchor_b",
        "ev_sib_a",
        "ev_sib_b",
        ...fillerIds,
      ]);
      const map = findContestedSiblingEvidence(
        fixture.db,
        fixture.scopeId,
        ["ev_anchor_a", "ev_anchor_b"],
        visible,
      );
      expect(map.get("ev_anchor_a")).toEqual(["ev_sib_a"]);
      expect(map.get("ev_anchor_b")).toEqual(["ev_sib_b"]);

      const orderedIds = ["ev_anchor_a", "ev_anchor_b", ...fillerIds, "ev_sib_a", "ev_sib_b"];
      const protectedList = protectContestedSiblings(ranked(orderedIds), map, { maxProtected: 1 });
      const protectedIds = protectedList.map((candidate) => candidate.id);

      const promotedSiblings = ["ev_sib_a", "ev_sib_b"].filter((id) => {
        const index = protectedIds.indexOf(id);
        return index >= 0 && index < 5;
      });
      expect(promotedSiblings).toHaveLength(1);
      expect(promotedSiblings[0]).toBe("ev_sib_a");
      expect(protectedIds).toHaveLength(orderedIds.length);
    } finally {
      fixture.db.close();
    }
  });

  test("synthesises a missing visible sibling with createCandidate", () => {
    const fixture = setup();
    try {
      addEvidence(fixture, "ev_anchor");
      addEvidence(fixture, "ev_sibling");
      for (let i = 0; i < 6; i += 1) addEvidence(fixture, `ev_fill_${i}`);
      seedDispute(fixture);

      const visible = new Set([
        "ev_anchor",
        "ev_sibling",
        ...Array.from({ length: 6 }, (_, i) => `ev_fill_${i}`),
      ]);
      const map = findContestedSiblingEvidence(fixture.db, fixture.scopeId, ["ev_anchor"], visible);
      expect(map.get("ev_anchor")).toEqual(["ev_sibling"]);

      // The sibling is visible but not yet among the ordered candidates.
      const orderedIds = ["ev_anchor", ...Array.from({ length: 6 }, (_, i) => `ev_fill_${i}`)];
      const candidates = ranked(orderedIds);
      const anchorScore = candidates[0]?.score ?? 1;

      const protectedList = protectContestedSiblings(candidates, map, {
        createCandidate: (evidenceId, score) => ({ id: evidenceId, type: "evidence", score }),
      });
      const protectedIds = protectedList.map((candidate) => candidate.id);

      expect(protectedIds[0]).toBe("ev_anchor");
      expect(protectedIds[1]).toBe("ev_sibling");
      expect(protectedList).toHaveLength(candidates.length + 1);
      expect(new Set(protectedIds).size).toBe(protectedIds.length);

      const created = protectedList.find((candidate) => candidate.id === "ev_sibling");
      expect(created?.score).toBeCloseTo(anchorScore * 0.96, 10);
    } finally {
      fixture.db.close();
    }
  });
});
